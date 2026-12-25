/**
 * One Venice provider on the server: its key in Secrets, its saved model list, and the refresh loop.
 * For this plugin's server code only: it checks no caller, the kind's ticks do.
 */
import {
	arr,
	bool,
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
import { ModelCatalog, type ModelInfo, ModelsRefreshedAt } from "@earendil-works/pi-roam/v1/providers";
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
import { messages, VeniceProvider, VeniceProviderId } from "./contract.ts";
import { venicePlugin } from "./plugin.ts";

// No environment: a fallback key there would be the server owner's, not this provider's.
setHost({ calculateCost, createAssistantMessageEventStream, getIdentityHeaders, isModelType, mergeHeaders, env: {} });

/** As often as Pi Roam checks its built-in providers' live catalogs. */
const REFRESH_MS = 4 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;

/** The Secrets token of the key; empty before the first sign-in is saved. */
export const Login = venicePlugin.thingValue(VeniceProvider, "login", {
	version: 1,
	schema: obj({ token: str() }),
	empty: { token: "" },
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
		/** There is a key, and it was readable when last used. */
		signedIn: bool(),
		rows: ModelRows,
		listed: ModelCatalog,
		refreshedAt: ModelsRefreshedAt,
		definitions: method(obj({}), arr(unknown())),
		key: method(obj({}), str()),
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

			const readKey = async (context: Context): Promise<string> => {
				const { token } = login.value.value;
				if (token === "") throw needsKey();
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
				let partial = false;
				try {
					const models = await fetchVeniceModels(
						{
							credential: { type: "api_key", key: await readKey(ctx) },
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
					const definitions = usableModels(models.map(modelDefinition), "Venice") as unknown as JsonValue[];
					await saved.update(() => ({ models: definitions, at: epochNow() }), ctx);
					failure.set(null);
					schedule.dueIn(partial ? RETRY_MS : REFRESH_MS);
				} catch (error) {
					ctx.abortSignal?.throwIfAborted();
					failure.set(error instanceof Error ? error.message : String(error));
					schedule.dueIn(RETRY_MS);
					throw error;
				}
			};
			// A person's Refresh and the loop's take turns.
			let last: Promise<unknown> = Promise.resolve();
			const refresh = (ctx: Ctx<PiRoamPrincipal>): Promise<void> => {
				const next = last.then(() => refreshOnce(ctx));
				last = next.catch(() => {});
				return next;
			};

			const plan = () => {
				const { token } = login.value.value;
				if (token === "") return schedule.dueAt(Number.POSITIVE_INFINITY);
				const { at } = saved.value.value;
				schedule.dueAt(at === NO_TIME ? 0 : at + REFRESH_MS);
			};
			let token: string | undefined;
			self.on(login.value, ({ value }) => {
				if (token !== undefined && token !== value.token) {
					failure.set(null);
					schedule.dueAt(0);
				}
				token = value.token;
			});
			self.open(
				async (ctx) => {
					// A sign-in cut off between saving its key and selecting it leaves a key nobody uses.
					const { token: current } = login.value.value;
					if (current !== "") await secrets.keepOnly({ thing: provider, tokens: [current] }, ctx);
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
				key: (_args, ctx) => readKey(ctx),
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
		// `key` answers the API key.
		{ untraced: true },
	);
}

function storedKey(bytes: Uint8Array): string {
	const { key } = JSON.parse(new TextDecoder().decode(bytes)) as { key: string };
	return key;
}
