/**
 * Venice AI provider for Pi.
 *
 * This directory holds what depends on Pi: registration, login, commands and tools. Talking to Venice
 * is in core/, which does not import Pi at runtime (see core/host.ts).
 *
 * - Auth: `/login venice` (saved to Pi's active credential store) or the VENICE_API_KEY environment variable.
 *   Fallback keys use numbered variables (VENICE_API_KEY_2, ...); see core/key-rotation.ts.
 * - Models: fetched from Venice's live catalog (`GET /models?type=text`), limited to models that
 *   support tool calling, and cached in models-store.json for offline use. E2EE-capable models are
 *   included and run in TEE-only mode: requests reach Venice as plaintext (see toPiModel).
 * - Decision models (`GET /models?type=decision`, e.g. `jev-latest`, `clef-api`) are registered as
 *   Pi `classifier` models using Pi's built-in TypeSafe System One client (`POST /systemone`),
 *   available through codemode `models.classify` and `ctx.modelRegistry.classify`. They do not appear
 *   in `/model`, and Venice accepts PNG/JPEG images only (no WebP) for them.
 * - Generation and edit models are available through models.generateImages() and
 *   ctx.modelRegistry.generateImages(). See core/images.ts for Venice's native binary endpoints.
 * - Every model name is marked "(private)" or "(anonymized)" after Venice's privacy tier, plus
 *   "TEE" for models that run in an attested enclave and "deprecated YYYY-MM-DD" when scheduled for
 *   removal.
 * - Requests disable Venice's own system prompt, carry a per-session `prompt_cache_key`, turn
 *   thinking off with `venice_parameters.disable_thinking` on the models verified to honor it, and
 *   place Claude cache breakpoints on the system prompt and the last turn (see core/request.ts).
 * - Usage: cache writes are moved onto `cacheWrite`, and the total cost is what Venice billed
 *   (see core/usage.ts).
 * - `/venice-refresh-models` refetches the catalog on demand and applies it to the current model
 *   (see refresh.ts).
 * - Opt-in Venice Augment tools (`venice_scrape`, `venice_search`; see augment.ts, scrape.ts, and
 *   search.ts) are registered inactive (`defaultActive: false`) so users opt in via `defaultTools`
 *   or `--tools`. `venice_image` and `venice_image_models` (see image-tool.ts) are opt-in too.
 */

import {
	clampThinkingLevel,
	createProvider,
	isModelType,
	type Provider,
	type ProviderClassifier,
	type ProviderStreams,
} from "@earendil-works/pi-ai";
// Pi's extension loader maps only a fixed set of pi-ai specifiers onto the host
// package (root, /compat, /oauth, /providers/all). Installed extensions have no
// node_modules, so the per-API modules ("@earendil-works/pi-ai/api/*") cannot be
// resolved here and fail at load time. Keep the compat import until pi exposes a
// stable entry point for API implementations.
import { getClassifierApiProvider, openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import "./host.ts";
import { fetchVeniceModels } from "../../core/catalog.ts";
import { EDIT_API, GENERATE_API, veniceImages, type VeniceImageModel } from "../../core/images.ts";
import {
	candidateKeys,
	Keyring,
	keyFingerprint,
	withClassifierKeyRotation,
	withKeyRotation,
} from "../../core/key-rotation.ts";
import { withVeniceRequestDefaults } from "../../core/request.ts";
import { VENICE_BASE_URL as BASE_URL, VENICE_PROVIDER_ID as PROVIDER_ID } from "../../core/wire.ts";
import { createVeniceImageModelsTool, createVeniceImageTool } from "./image-tool.ts";
import { describeKeys, loadPreferredKeyHash, savePreferredKeyHash, veniceApiKeyAuth } from "./keyring.ts";
import { noteCatalogFallback, registerProviderWithRefreshCommand } from "./refresh.ts";
import { createVeniceScrapeTool } from "./scrape.ts";
import { createVeniceSearchTool } from "./search.ts";

export { OPTIONAL_MODELS_TIMEOUT_MS, toPiClassifierModel, toPiImageModel, toPiModel } from "../../core/catalog.ts";

/**
 * The request pipeline the provider registers: pi's OpenAI-completions adapter with the Venice
 * request defaults inside, and key rotation outside so every retried key gets the same defaults.
 */
export function veniceApi(keyring: Keyring): ProviderStreams {
	return withKeyRotation(withVeniceRequestDefaults(openAICompletionsApi(), clampThinkingLevel), keyring);
}

export interface VeniceProviderOptions {
	keyring?: Keyring;
	getRegistry?: () => ExtensionContext["modelRegistry"] | undefined;
	/** Defaults to Pi's System One client. Pass undefined explicitly to disable decision models. */
	systemOne?: ProviderClassifier | undefined;
}

export function createVeniceProvider(options: VeniceProviderOptions = {}): Provider {
	const keyring = options.keyring ?? new Keyring();
	const getRegistry = options.getRegistry ?? (() => undefined);
	const systemOne = "systemOne" in options ? options.systemOne : getClassifierApiProvider("typesafe-system-one");

	const images = veniceImages(keyring, (id) =>
		base.getAllModels?.().find((model): model is VeniceImageModel => isModelType(model, "image") && model.id === id),
	);
	const base: Provider = createProvider({
		id: PROVIDER_ID,
		name: "Venice AI",
		baseUrl: BASE_URL,
		auth: { apiKey: veniceApiKeyAuth(getRegistry) },
		models: [],
		fetchModels: async (context) => {
			// Pi's refresh context includes the credential and gateway URL but not custom headers.
			const headers = (await getRegistry()?.getProviderAuth(PROVIDER_ID))?.auth.headers;
			return fetchVeniceModels(context, {
				includeDecisions: systemOne !== undefined,
				headers,
				onFallback: noteCatalogFallback,
			});
		},
		images: { [GENERATE_API]: images, [EDIT_API]: images },
		// Name the API so Pi routes models.json chats through Venice even with an empty catalog.
		api: { "openai-completions": veniceApi(keyring) },
		...(systemOne
			? { classifiers: { "typesafe-system-one": withClassifierKeyRotation(systemOne, keyring) } }
			: {}),
	});

	if (systemOne) return base;

	// Without a classifier implementation, strip cached classifiers before `createProvider` restores
	// `models-store.json` so `getModelsOfType`, `findOfType`, and `getAvailableOfType` all exclude
	// them while cached chat models stay usable.
	return {
		...base,
		refreshModels(context) {
			const stored = context.stored
				? { ...context.stored, models: context.stored.models.filter((model) => !isModelType(model, "classifier")) }
				: undefined;
			return base.refreshModels!({ ...context, stored });
		},
	};
}

export default function (pi: ExtensionAPI) {
	const keyring = new Keyring(loadPreferredKeyHash());

	// The registry belongs to the active session, which can change on reload or session replacement.
	let registry: ExtensionContext["modelRegistry"] | undefined;
	pi.on("session_start", (_event, ctx) => {
		registry = ctx.modelRegistry;
	});
	pi.on("session_shutdown", () => {
		registry = undefined;
	});

	registerProviderWithRefreshCommand(pi, createVeniceProvider({ keyring, getRegistry: () => registry }));

	pi.registerTool(createVeniceScrapeTool({ keyring }));
	pi.registerTool(createVeniceSearchTool({ keyring }));
	pi.registerTool(createVeniceImageTool());
	pi.registerTool(createVeniceImageModelsTool());

	pi.registerCommand("venice-key", {
		description: "Select the active Venice API key",
		handler: async (args, ctx) => {
			const auth = await ctx.modelRegistry.getProviderAuth(PROVIDER_ID).catch(() => undefined);
			const keys = candidateKeys(auth?.auth.apiKey, auth?.env);
			if (keys.length === 0) {
				ctx.ui.notify("No Venice API keys configured. Run /login venice or set VENICE_API_KEY.", "warning");
				return;
			}
			const current = keyring.select(keys);
			const choices = describeKeys(keys, auth?.env, auth?.source, current);
			const choose = (index: number) => {
				const choice = choices[index]!;
				keyring.choose(choice.key);
				savePreferredKeyHash(keyFingerprint(choice.key));
				ctx.ui.notify(`Active Venice API key: ${choice.label.replace(/^\S*\s*/, "")}`, "info");
			};

			const requested = args.trim();
			if (requested) {
				const index = Number(requested);
				if (!Number.isInteger(index) || index < 1 || index > keys.length) {
					ctx.ui.notify(`Choose a key number from 1 to ${keys.length}.`, "error");
					return;
				}
				choose(index - 1);
				return;
			}

			if (!ctx.hasUI) {
				ctx.ui.notify(choices.map((choice) => choice.label).join("\n"), "info");
				return;
			}
			const selected = await ctx.ui.select("Active Venice API key", choices.map((choice) => choice.label));
			if (!selected) return;
			const chosen = choices.findIndex((choice) => choice.label === selected);
			if (chosen >= 0) choose(chosen);
		},
	});
}
