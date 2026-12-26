/** The plugin's kinds on the server: the provider's sign-in, model definitions and request auth; the tools' switches. */
import { type Ctx, defineFacet, invalid, type JsonValue, type PersonId, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { type AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import {
	DEFAULT_PROMPT_CACHE,
	type ModelProviderInfo,
	PromptCache,
	type ProviderId,
} from "@earendil-works/pi-roam/v1/providers";
import { isModelType, thingServer } from "@earendil-works/pi-roam/v1/server";
import { CredentialFlows, saveSignInCredential } from "@earendil-works/pi-roam/v1/server/auth";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { ModelDefinitions, setPromptCache, typedModelInfo } from "@earendil-works/pi-roam/v1/server/providers";
import { Account, Login, modelsOf, SavedCatalog, serveAccount } from "./account.ts";
import { baseUrlOf } from "./base-url.ts";
import {
	VENICE_NAME,
	VENICE_PROVIDER_TYPE,
	VENICE_TOOLS,
	VeniceProvider,
	type VeniceProviderId,
	VeniceTools,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { venicePlugin } from "./plugin.ts";

const FLOW = flowOf(VeniceProvider);

const PromptCacheSettings = venicePlugin.thingValue(VeniceProvider, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

const ToolSwitches = venicePlugin.thingValue(VeniceTools, "switches", switchesValue(VENICE_TOOLS));

function refused(key: "keyInvalid" | "personOnly") {
	return invalid("args", `venice: ${key}`, { message: messages.message(key) });
}

function personOf(by: { readonly kind: string; readonly person?: PersonId }): PersonId {
	if (by.kind !== "person" || by.person === undefined) throw refused("personOnly");
	return by.person;
}

/** What Secrets keeps: the key alone, sendable as a header. */
function keyToStore(credential: unknown): { value: { key: string }; metadata: null } {
	const key = (credential as { key: string }).key.trim();
	if (!/^[\x21-\x7e]+$/.test(key)) throw refused("keyInvalid");
	return { value: { key }, metadata: null };
}

/** `ModelDefinitions` calls this kind's entry for its own things only. */
const own = (provider: ProviderId) => ({ provider: provider as string as VeniceProviderId });

export default defineFacet((host, self) => {
	serveAccount(host);
	serveToolSwitches(host, VeniceTools, VENICE_TOOLS, ToolSwitches);

	self.contribute(CredentialFlows, [
		{
			flow: FLOW,
			methods: [{ method: "api_key", label: messages.message("apiKey") }],
			failures: "own",
			run: async (interaction) => ({
				key: await interaction.prompt({ type: "secret", message: "Venice API key" }),
			}),
		},
	]);

	self.contribute(ModelDefinitions, [
		{
			kind: VeniceProvider.name,
			definition: async (provider, model, ctx) => {
				const models = modelsOf(await (await ctx.get(Account, own(provider))).definitions({}, ctx));
				const found = models.find(({ id }) => id === model);
				if (found === undefined) return undefined;
				if (isModelType(found, "image")) {
					// Carry this provider's thing id so the shared worker code can look up replacement
					// image models from the same provider's saved catalog for cost estimation.
					return { ...found, veniceProvider: provider } as unknown as JsonValue;
				}
				if (!isModelType(found, "chat")) return found as unknown as JsonValue;
				// Roam 1.12 reauthorizes third-party cache warmers without binding them to the original
				// destination. Withhold the TTL at delivery (also for saved catalogs) so no old prompt can
				// be replayed to a different gateway. Normal turns still use Venice's prompt cache.
				const { promptCache: _, ...chat } = found;
				return chat as JsonValue;
			},
			// The saved list has every id once, so an image or decision model never shares one with a chat model.
			typed: async (provider, ctx) =>
				modelsOf(await (await ctx.get(Account, own(provider))).definitions({}, ctx)).flatMap((model) =>
					isModelType(model, "chat") ? [] : [typedModelInfo(model)],
				),
		},
	]);

	thingServer(host, VeniceProvider, {
		// Lets device policy restrict who makes one, as for the built-in providers.
		policy: { restrict: {} },
		values: [Login, SavedCatalog, PromptCacheSettings],
		making: async ({ thing, input, by }, ctx) => {
			let baseUrl: string;
			try {
				baseUrl = baseUrlOf(input.baseUrl);
			} catch (error) {
				throw invalid("args", `venice: ${error instanceof Error ? error.message : String(error)}`, {
					message: messages.message("baseUrlInvalid"),
				});
			}
			const { token } = await saveSignInCredential(
				{ person: personOf(by), attempt: input.attempt, flow: FLOW, thing, binding: "unbound" },
				keyToStore,
				ctx,
			);
			await Login.start(thing, { token, baseUrl }, ctx);
		},
		implement: ({ thing, caller, self: object }) => {
			const account = object.get(Account, { provider: thing });
			const promptCache = PromptCacheSettings.at(object, thing);
			const signInAt = async (
				{ attempt, baseUrl }: { readonly attempt: AttemptId; readonly baseUrl: string },
				ctx: Ctx<PiRoamPrincipal>,
			): Promise<null> => {
				await account.checkAddress({ baseUrl }, ctx);
				const { token } = await saveSignInCredential(
					{ person: personOf(caller), attempt, flow: FLOW, thing, binding: "unbound" },
					keyToStore,
					ctx,
				);
				return account.select({ token, baseUrl }, ctx);
			};
			return {
				info: object.derive([account.signedIn, account.listed], ([signedIn, catalog]): ModelProviderInfo => ({
					providerType: VENICE_PROVIDER_TYPE,
					providerName: VENICE_NAME,
					method: "api_key",
					status: signedIn ? "signedIn" : "signInAgain",
					catalog,
				})),
				models: object.list("models", account.rows).value,
				modelsRefreshedAt: account.refreshedAt,
				baseUrl: () => account.baseUrl,
				setBaseUrl: ({ baseUrl }, ctx) => account.setBaseUrl({ baseUrl: baseUrl ?? "" }, ctx),
				refreshModels: (_args, ctx) => account.refresh({}, ctx),
				promptCache: promptCache.value,
				imageModels: async (_args, ctx) =>
					modelsOf(await account.definitions({}, ctx)).flatMap((model) => {
						if (!isModelType(model, "image")) return [];
						// Agents who may use the provider may not all see its address.
						const { baseUrl: _, ...shown } = model;
						return [shown];
					}),
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
				authorize: (_args, ctx) => account.authorize({}, ctx),
				// Default-endpoint sign-in; only accepts Venice's default URL since the caller didn't confirm a gateway.
				signInAgain: ({ attempt }, ctx) => signInAt({ attempt, baseUrl: "" }, ctx),
				signInAt,
			};
		},
	});
});
