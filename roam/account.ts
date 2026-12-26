/**
 * One Venice provider on the server: its key in Secrets, its saved model list, and the refresh loop.
 * Internal to this plugin's server facet; callers are authorized by VeniceProvider's ticks.
 */
import {
	arr,
	bool,
	invalid,
	type Context,
	type Ctx,
	EpochMs,
	epochNow,
	type FacetHost,
	type JsonValue,
	method,
	NO_TIME,
	nul,
	obj,
	type PiRoamPrincipal,
	PluginError,
	reportError,
	type Schema,
	str,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { ModelCatalog, type ModelInfo, ModelsRefreshedAt, RequestAuth } from "@earendil-works/pi-roam/v1/providers";
import {
	type AnyModel,
	calculateCost,
	createAssistantMessageEventStream,
	getIdentityHeaders,
	isModelType,
	mergeHeaders,
} from "@earendil-works/pi-roam/v1/server";
import {
	CheckSchedule,
	ModelRows,
	modelDefinition,
	modelInfo,
	modelRows,
	usableModels,
} from "@earendil-works/pi-roam/v1/server/providers";
import { Secrets, valueUnavailable, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { fetchVeniceModels } from "../core/catalog.ts";
import { setHost } from "../core/host.ts";
import { baseUrlOf, endpointOf } from "./base-url.ts";
import { messages, VeniceProvider, VeniceProviderId } from "./contract.ts";
import { venicePlugin } from "./plugin.ts";
import { withoutKey } from "./redact.ts";

// No environment: a fallback key there would be the server owner's, not this provider's.
setHost({ calculateCost, createAssistantMessageEventStream, getIdentityHeaders, isModelType, mergeHeaders, env: {} });

/** As often as Pi Roam checks its built-in providers' live catalogs. */
const REFRESH_MS = 4 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;

/** The Secrets token of the key and the gateway address it was entered for (`""`: Venice's own). */
export const Login = venicePlugin.thingValue(VeniceProvider, "login", {
	version: 1,
	schema: obj({ token: str(), baseUrl: str() }),
	empty: { token: "", baseUrl: "" },
});

type SavedModels = { models: JsonValue[]; at: EpochMs };

/** pi-ai's model definitions as JSON, checked with `usableModels` before they are saved. */
export const SavedCatalog = venicePlugin.thingValue(VeniceProvider, "catalog", {
	version: 1,
	schema: obj({ models: arr(unknown()), at: EpochMs }) as unknown as Schema<SavedModels>,
	empty: { models: [], at: NO_TIME } as SavedModels,
});

export const Account = venicePlugin.local("account", {
	version: 1,
	params: { provider: VeniceProviderId },
	members: {
		/** There is a key for the address now, and it was readable when last used. */
		signedIn: bool(),
		rows: ModelRows,
		listed: ModelCatalog,
		refreshedAt: ModelsRefreshedAt,
		definitions: method(obj({}), arr(unknown())),
		baseUrl: str(),
		setBaseUrl: method(obj({ baseUrl: str() }), str()),
		/** Fails unless `baseUrl` matches the current address; checked before consuming a sign-in attempt. */
		checkAddress: method(obj({ baseUrl: str() }), nul()),
		/** Activates the saved key `token` for `baseUrl`; rejects and deletes the secret if `baseUrl` no longer matches. */
		select: method(obj({ token: str(), baseUrl: str() }), nul()),
		authorize: method(obj({}), RequestAuth),
		refresh: method(obj({}), nul()),
	},
});

/** The saved definitions as models: `SavedCatalog` holds only what `usableModels` accepted. */
export function modelsOf(definitions: readonly unknown[]): readonly AnyModel[] {
	return definitions as readonly AnyModel[];
}

function needsKey(): PluginError {
	return new PluginError(venicePlugin.id("needs-key"), "venice: no readable API key", {
		message: messages.message("needsKey"),
	});
}

function addressChanged(): PluginError {
	return new PluginError(venicePlugin.id("address-changed"), "venice: the key was entered for another address", {
		message: messages.message("addressChanged"),
	});
}

export function serveAccount(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		Account,
		({ provider }, self) => {
			const login = Login.at(self, provider);
			const saved = SavedCatalog.at(self, provider);
			const secrets = self.get(Secrets, {});
			/** The token whose key the vault lost. A new sign-in has another token. */
			const lost = self.writable("");
			const failure = self.writable<string | null>(null);
			const schedule = new CheckSchedule();
			/** Bumped whenever the key or gateway changes, so an overtaken refresh or clear never clobbers a newer catalog. */
			let generation = 0;
			let savedGen = 0;

			const selected = () => {
				const current = login.value.value;
				return current.token === "" ? undefined : current;
			};
			const forget = async (token: string, ctx: Ctx<PiRoamPrincipal>): Promise<void> => {
				if (token !== "") await secrets.remove({ thing: provider, token }, ctx).catch(() => {});
			};

			const readKey = async (token: string, context: Context): Promise<string> => {
				try {
					const key = await withSecret(secrets, { thing: provider, token }, storedKey, context);
					if (lost.value === token) lost.set("");
					return key;
				} catch (error) {
					if (!valueUnavailable(error)) throw error;
					lost.set(token);
					throw needsKey();
				}
			};

			const refreshOnce = async (ctx: Ctx<PiRoamPrincipal>): Promise<void> => {
				const used = selected();
				if (used === undefined) {
					plan();
					throw needsKey();
				}
				// Abort updating state/schedule if the key or gateway changed while this refresh was in flight.
				const gen = generation;
				const replaced = () => gen !== generation || selected()?.token !== used.token;
				const baseUrl = endpointOf(used.baseUrl);
				let partial = false;
				let key: string | undefined;
				try {
					key = await readKey(used.token, ctx);
					const models = await fetchVeniceModels(
						{
							baseUrl,
							credential: { type: "api_key", key },
							signal: ctx.abortSignal ?? new AbortController().signal,
							stored: { models: modelsOf(saved.value.value.models) },
						},
						{
							includeDecisions: true,
							onFallback: () => {
								partial = true;
							},
						},
					);
					if (replaced()) return;
					// Saved with the address they were listed from; requests also take it from the auth.
					const addressed = models.map((model) => ({ ...model, baseUrl }));
					const definitions = usableModels(addressed.map(modelDefinition), "Venice") as unknown as JsonValue[];
					await saved.update((now) => {
						if (replaced()) return now;
						savedGen = gen;
						return { models: definitions, at: epochNow() };
					}, ctx);
					if (replaced()) return;
					failure.set(null);
					schedule.dueIn(partial ? RETRY_MS : REFRESH_MS);
				} catch (error) {
					ctx.abortSignal?.throwIfAborted();
					if (replaced()) return;
					const clean = withoutKey(error instanceof Error ? error.message : String(error), key);
					failure.set(clean);
					schedule.dueIn(RETRY_MS);
					throw error instanceof PluginError ? error : new Error(clean);
				}
			};
			// Serialize manual and scheduled refreshes.
			let last: Promise<unknown> = Promise.resolve();
			const refresh = (ctx: Ctx<PiRoamPrincipal>): Promise<void> => {
				const next = last.then(() => refreshOnce(ctx));
				last = next.catch(() => {});
				return next;
			};

			const plan = () => {
				if (selected() === undefined) return schedule.dueAt(Number.POSITIVE_INFINITY);
				const { at } = saved.value.value;
				schedule.dueAt(at === NO_TIME ? 0 : at + REFRESH_MS);
			};
			let token: string | undefined;
			self.on(login.value, ({ value }) => {
				const changed = token !== undefined && token !== value.token;
				if (changed) failure.set(null);
				token = value.token;
				// Refresh immediately on a new key (different accounts may expose different models); pause when signed out.
				if (changed && value.token !== "") schedule.dueAt(0);
				else plan();
			});
			self.open(
				async (ctx) => {
					// Prune orphaned secrets left by interrupted sign-ins or failed removals.
					const current = selected();
					await secrets.keepOnly({ thing: provider, tokens: current === undefined ? [] : [current.token] }, ctx);
				},
				() => {},
			);
			self.onLive(async (ctx) => {
				token ??= login.value.value.token;
				plan();
				await schedule.run(async () => {
					await refresh(ctx).catch((error: unknown) => {
						if (ctx.abortSignal?.aborted !== true) reportError("venice: a model list refresh failed", error, ctx);
					});
				}, ctx);
			});

			return {
				signedIn: self.derive([login.value, lost], ([{ token: now }, gone]) => now !== "" && now !== gone),
				rows: modelRows(
					self,
					self.derive([saved.value], ([{ models }]): ModelInfo[] =>
						modelsOf(models).flatMap((model) => (isModelType(model, "chat") ? [modelInfo(model)] : [])),
					),
				),
				// A failed refresh keeps the saved list; only an empty one can't be shown.
				listed: self.derive([saved.value, failure], ([{ models }, why]): ModelCatalog =>
					why !== null && models.length === 0
						? { kind: "failed", message: messages.message("catalogFailed"), details: why }
						: { kind: "listed" },
				),
				refreshedAt: self.derive([saved.value], ([{ at }]): ModelsRefreshedAt =>
					at === NO_TIME ? { kind: "never" } : { kind: "refreshed", at },
				),
				definitions: async () => saved.value.value.models,
				baseUrl: self.derive([login.value], ([{ baseUrl }]) => baseUrl),
				setBaseUrl: async ({ baseUrl: asked }, ctx) => {
					let next: string;
					try {
						next = baseUrlOf(asked);
					} catch (error) {
						throw invalid("args", `venice: ${error instanceof Error ? error.message : String(error)}`, {
							message: messages.message("baseUrlInvalid"),
						});
					}
					let dropped = "";
					let changed = false;
					let gen = generation;
					// Dropping the key and changing the address happen in one transaction.
					await login.update((now) => {
						dropped = "";
						changed = false;
						if (now.baseUrl === next) return now;
						changed = true;
						dropped = now.token;
						gen = ++generation;
						return { token: "", baseUrl: next };
					}, ctx);
					if (!changed) return next;
					await saved.update((now) => {
						if (savedGen > gen) return now;
						savedGen = gen;
						return { models: [], at: NO_TIME };
					}, ctx);
					await forget(dropped, ctx);
					if (gen === generation) {
						failure.set(null);
						plan();
					}
					return next;
				},
				checkAddress: async ({ baseUrl }) => {
					if (baseUrl !== login.value.value.baseUrl) throw addressChanged();
					return null;
				},
				select: async ({ token, baseUrl }, ctx) => {
					let previous = "";
					let matched = false;
					await login.update((now) => {
						previous = "";
						matched = false;
						if (now.baseUrl !== baseUrl) return now;
						matched = true;
						previous = now.token;
						generation++;
						return { token, baseUrl };
					}, ctx);
					if (!matched) {
						await forget(token, ctx);
						throw addressChanged();
					}
					await forget(previous, ctx);
					return null;
				},
				authorize: async (_args, ctx) => {
					// Key and address are taken together, before the wait for the vault.
					const used = selected();
					if (used === undefined) throw needsKey();
					return {
						auth: { apiKey: await readKey(used.token, ctx), baseUrl: endpointOf(used.baseUrl) },
						source: "Venice API key",
					};
				},
				refresh: async (_args, ctx) => {
					try {
						await refresh(ctx);
					} catch (error) {
						if (error instanceof PluginError) throw error;
						throw new PluginError(venicePlugin.id("refresh-failed"), `venice: ${String(error)}`, {
							message: messages.message("catalogFailed"),
						});
					}
					return null;
				},
			};
		},
		// Untraced because `authorize` returns the raw API key.
		{ untraced: true },
	);
}

function storedKey(bytes: Uint8Array): string {
	const { key } = JSON.parse(new TextDecoder().decode(bytes)) as { key: string };
	return key;
}
