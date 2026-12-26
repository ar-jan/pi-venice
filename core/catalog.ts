/** Discover Venice chat, decision and image models and map their catalog entries to Pi models. */
import type {
	AnyModel,
	ClassifierModel,
	ProviderHeaders,
	Model,
	RefreshModelsContext,
	SystemOneCompat,
} from "@earendil-works/pi-ai";
import { host } from "./host.ts";
import { EDIT_API, GENERATE_API, imageFields, type VeniceImageModel, type VeniceImageSpec } from "./images.ts";
import { VENICE_MAX_IMAGES_PER_REQUEST } from "./request.ts";
import { thinkingConfig } from "./thinking.ts";
import { VENICE_BASE_URL as BASE_URL, VENICE_PROVIDER_ID as PROVIDER_ID } from "./wire.ts";

const MODELS_TIMEOUT_MS = 15_000;
/** Leave room for publication before Pi's interactive 15-second deadline. */
export const OPTIONAL_MODELS_TIMEOUT_MS = 5_000;

// =============================================================================
// Venice catalog
// =============================================================================

interface VenicePrice {
	usd?: number;
}

interface VeniceModel {
	id: string;
	type?: string;
	model_spec?: VeniceImageSpec & {
		name?: string;
		privacy?: string;
		offline?: boolean;
		availableContextTokens?: number;
		maxCompletionTokens?: number;
		maxStateTokens?: number;
		maxTotalTokens?: number;
		deprecation?: { date?: string; removesAt?: string } | null;
		capabilities?: {
			supportsFunctionCalling?: boolean;
			supportsReasoning?: boolean;
			supportsReasoningEffort?: boolean;
			reasoningEffortOptions?: string[];
			supportsVision?: boolean;
			supportsMultipleImages?: boolean;
			supportsE2EE?: boolean;
			supportsTeeAttestation?: boolean;
			maxImages?: number;
		};
		pricing?: {
			input?: VenicePrice;
			output?: VenicePrice;
			cache_input?: VenicePrice;
			cache_write?: VenicePrice;
			extended?: {
				context_token_threshold?: number;
				input?: VenicePrice;
				output?: VenicePrice;
				cache_input?: VenicePrice;
				cache_write?: VenicePrice;
			};
		};
	};
}

export type VeniceCapabilities = NonNullable<NonNullable<VeniceModel["model_spec"]>["capabilities"]>;

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 16_384;
const DEFAULT_DECISION_CONTEXT_WINDOW = 32_768;

// Catalogs sometimes publish an output cap equal to (or above) the context window when the real cap
// is unknown. Taken at face value it asks for the whole window as output and leaves nothing for
// input. Venice's live catalog is well formed (no model reaches even half its window), so this only
// fires on bad data; keep at least three quarters of the window for input.
const MAX_PLAUSIBLE_OUTPUT_TOKENS = 32_000;

function modelLimits(spec: VeniceModel["model_spec"]): { contextWindow: number; maxTokens: number } {
	const contextWindow = spec?.availableContextTokens ?? DEFAULT_CONTEXT_WINDOW;
	const maxTokens = spec?.maxCompletionTokens ?? DEFAULT_MAX_TOKENS;
	if (contextWindow <= 0 || maxTokens < contextWindow) return { contextWindow, maxTokens };
	return {
		contextWindow,
		maxTokens: Math.min(MAX_PLAUSIBLE_OUTPUT_TOKENS, Math.max(1, Math.floor(contextWindow / 4))),
	};
}

// Models the catalog lists with tool calling whose backend rejects every request that carries tools,
// verified against the live API. e2ee-qwen3-vl-30b-a3b-p answers HTTP 400 "\"auto\" tool choice
// requires --enable-auto-tool-choice and --tool-call-parser to be set" (and the equivalent for
// "required" and a named tool); only tool_choice "none" works. Pi sends its tools with every agent
// request, so such a model would fail every turn. Re-verify when Venice changes these models.
const BROKEN_TOOL_CALLING_MODELS = new Set(["e2ee-qwen3-vl-30b-a3b-p"]);

function usd(price: VenicePrice | undefined): number {
	return typeof price?.usd === "number" ? price.usd : 0;
}

type DeprecationStatus = { removed: true } | { removed: false; tag?: string };

function parseDeprecation(
	deprecation: NonNullable<VeniceModel["model_spec"]>["deprecation"],
	now: number,
): DeprecationStatus {
	const raw =
		(typeof deprecation?.removesAt === "string" && deprecation.removesAt.trim()) ||
		(typeof deprecation?.date === "string" && deprecation.date.trim()) ||
		undefined;
	if (!raw) return { removed: false };
	const parsed = Date.parse(raw);
	if (!Number.isFinite(parsed)) return { removed: false, tag: "deprecated" };
	if (parsed <= now) return { removed: true };
	return { removed: false, tag: `deprecated ${new Date(parsed).toISOString().slice(0, 10)}` };
}

function modelDisplayName(spec: NonNullable<VeniceModel["model_spec"]>, fallbackId: string): string {
	const name = typeof spec.name === "string" ? spec.name.trim() : "";
	return name || fallbackId;
}

function modelTags(spec: NonNullable<VeniceModel["model_spec"]>, deprecationTag: string | undefined): string[] {
	const privacy = spec.privacy === "private" ? "private" : "anonymized";
	const tags: string[] = [privacy];
	if (spec.capabilities?.supportsTeeAttestation) tags.push("TEE");
	if (deprecationTag) tags.push(deprecationTag);
	return tags;
}

const MODEL_COLLATOR = new Intl.Collator("en");

function splitTaggedName(name: string): [base: string, tags: string] {
	const open = name.lastIndexOf(" (");
	if (open < 0 || !name.endsWith(")")) return [name, ""];
	return [name.slice(0, open), name.slice(open + 2, -1)];
}

function compareModels(a: { id: string; name: string }, b: { id: string; name: string }): number {
	const [aBase, aTags] = splitTaggedName(a.name);
	const [bBase, bTags] = splitTaggedName(b.name);
	return (
		MODEL_COLLATOR.compare(aBase, bBase) ||
		MODEL_COLLATOR.compare(aTags, bTags) ||
		MODEL_COLLATOR.compare(a.id, b.id)
	);
}

function modelCost(pricing: NonNullable<VeniceModel["model_spec"]>["pricing"]): Model<"openai-completions">["cost"] {
	const rates = pricing ?? {};
	const extended = rates.extended;
	return {
		input: usd(rates.input),
		output: usd(rates.output),
		cacheRead: usd(rates.cache_input),
		cacheWrite: usd(rates.cache_write),
		...(extended?.context_token_threshold
			? {
					tiers: [
						{
							inputTokensAbove: extended.context_token_threshold,
							input: usd(extended.input ?? rates.input),
							output: usd(extended.output ?? rates.output),
							cacheRead: usd(extended.cache_input ?? rates.cache_input),
							cacheWrite: usd(extended.cache_write ?? rates.cache_write),
						},
					],
				}
			: {}),
	};
}

export function toPiModel(model: VeniceModel): Model<"openai-completions"> | undefined {
	if (!model || typeof model.id !== "string" || !model.id.trim()) return undefined;
	const spec = model.model_spec;
	const caps = spec?.capabilities;
	if (!spec || !caps) return undefined;
	if (model.type !== undefined && model.type !== "text") return undefined;
	if (caps.supportsFunctionCalling !== true || spec.offline) return undefined;
	if (BROKEN_TOOL_CALLING_MODELS.has(model.id)) return undefined;
	// E2EE-capable models stay. Venice runs them in TEE-only mode unless a request carries its E2EE
	// headers (`X-Venice-TEE-*`) with client-encrypted messages, which this provider never sends: the
	// model runs in an attested enclave, but the request reaches Venice as plaintext like any other.
	// Their names are therefore tagged "TEE" below, never "E2EE". The extension does not verify the
	// enclave's attestation itself; the tag reflects Venice's catalog.

	const deprecation = parseDeprecation(spec.deprecation, Date.now());
	if (deprecation.removed) return undefined;

	const tags = modelTags(spec, deprecation.tag);
	const pricing = spec.pricing ?? {};
	const thinking = thinkingConfig(model.id, caps);
	const { contextWindow, maxTokens } = modelLimits(spec);
	const vision = caps.supportsVision === true;
	const maxImages = caps.supportsMultipleImages === false ? 1 : caps.maxImages;

	return {
		id: model.id,
		name: `${modelDisplayName(spec, model.id)} (${tags.join(", ")})`,
		api: "openai-completions",
		provider: PROVIDER_ID,
		baseUrl: BASE_URL,
		input: vision ? ["text", "image"] : ["text"],
		...(vision
			? {
					inputLimits: {
						images: {
							...(maxImages && Number.isSafeInteger(maxImages) && maxImages > 0 ? { maxPerMessage: maxImages } : {}),
							maxPerRequest: VENICE_MAX_IMAGES_PER_REQUEST,
						},
					},
				}
			: {}),
		cost: modelCost(pricing),
		reasoning: thinking.reasoning,
		...(thinking.thinkingLevelMap ? { thinkingLevelMap: thinking.thinkingLevelMap } : {}),
		...(pricing.cache_input ? { promptCache: { short: 300 } } : {}),
		contextWindow,
		maxTokens,
		compat: {
			thinkingFormat: "openai",
			supportsReasoningEffort: thinking.supportsReasoningEffort,
			maxTokensField: "max_completion_tokens",
			supportsStore: false,
			// Venice documents the developer message and honors it across catalog backends (Claude,
			// OpenAI, Gemini, Qwen, DeepSeek, Kimi, Grok, ...).
			supportsDeveloperRole: true,
			supportsUsageInStreaming: true,
			supportsLongCacheRetention: false,
			supportsStrictMode: false,
		},
	};
}

/**
 * Map a Venice decision catalog entry (`GET /models?type=decision`) to a Pi classifier model.
 *
 * Venice exposes System One at `POST /api/v1/systemone` (alias of `/decisions`). `compat` is
 * always set explicitly so TypeSafe's defaults (`assets` + `TypeSafe-Danger-Zone-Images: true`)
 * never leak onto Venice: Jev uses `assets` and every other decision model (e.g. `clef-api`) uses
 * `images`, both without the opt-in header.
 */
export function toPiClassifierModel(model: VeniceModel): ClassifierModel<"typesafe-system-one"> | undefined {
	if (!model || typeof model.id !== "string" || !model.id.trim()) return undefined;
	const spec = model.model_spec;
	if (!spec) return undefined;
	if (model.type !== undefined && model.type !== "decision") return undefined;
	if (spec.offline) return undefined;

	const deprecation = parseDeprecation(spec.deprecation, Date.now());
	if (deprecation.removed) return undefined;

	const tags = modelTags(spec, deprecation.tag);
	const contextWindow =
		spec.maxTotalTokens && spec.maxTotalTokens > 0
			? spec.maxTotalTokens
			: spec.maxStateTokens && spec.maxStateTokens > 0
				? spec.maxStateTokens
				: spec.availableContextTokens && spec.availableContextTokens > 0
					? spec.availableContextTokens
					: DEFAULT_DECISION_CONTEXT_WINDOW;
	// Live decision entries omit `capabilities` while Venice's swagger documents image input for
	// current decision models (e.g. `jev-latest`, `jev-1-16-0`, `clef-api`); honor an explicit
	// `supportsVision: false`.
	const vision = spec.capabilities?.supportsVision !== false;
	const compat: SystemOneCompat = {
		imageInput: model.id.startsWith("jev") ? "assets" : "images",
		sendImageOptInHeader: false,
	};

	return {
		type: "classifier",
		id: model.id,
		name: `${modelDisplayName(spec, model.id)} (${tags.join(", ")})`,
		api: "typesafe-system-one",
		provider: PROVIDER_ID,
		baseUrl: BASE_URL,
		input: vision ? ["text", "image"] : ["text"],
		// Pi checks the model's limit before upload. Venice caps `images`, not Jev's `assets`.
		...(vision && compat.imageInput === "images" ? { inputLimits: { images: { maxPerRequest: 4 } } } : {}),
		cost: modelCost(spec.pricing),
		contextWindow,
		compat,
	};
}

/** Both operations are Pi image models, but routing and cached fallback use separate API IDs. */
export function toPiImageModel(model: VeniceModel): VeniceImageModel | undefined {
	if (!model || typeof model.id !== "string" || !model.id.trim()) return undefined;
	if (model.type !== "image" && model.type !== "inpaint") return undefined;
	const spec = model.model_spec;
	if (!spec || typeof spec !== "object" || Array.isArray(spec) || spec.offline) return undefined;
	const deprecation = parseDeprecation(spec.deprecation, Date.now());
	if (deprecation.removed) return undefined;

	const edit = model.type === "inpaint";
	const tags = modelTags(spec, deprecation.tag);
	if (edit) tags.push("edit");
	return {
		type: "image",
		id: model.id,
		name: `${modelDisplayName(spec, model.id)} (${tags.join(", ")})`,
		api: edit ? EDIT_API : GENERATE_API,
		provider: PROVIDER_ID,
		baseUrl: BASE_URL,
		input: edit ? ["text", "image"] : ["text"],
		output: ["image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...imageFields(spec, edit),
	};
}

async function fetchModelList(
	url: string,
	headers: Headers,
	signal: AbortSignal,
	timeoutMs: number,
): Promise<VeniceModel[]> {
	const timeout = new AbortController();
	const timer = setTimeout(() => {
		timeout.abort(new DOMException(`The operation timed out after ${timeoutMs}ms`, "TimeoutError"));
	}, timeoutMs);
	timer.unref?.();
	try {
		const response = await fetch(url, {
			headers,
			signal: AbortSignal.any([signal, timeout.signal]),
		});
		if (!response.ok) throw new Error(`Venice model list request failed: ${response.status}`);
		let body: { data?: unknown };
		try {
			body = (await response.json()) as { data?: unknown };
		} catch {
			throw new Error("Invalid Venice model list response");
		}
		if (!Array.isArray(body?.data)) throw new Error("Invalid Venice model list response");
		return body.data as VeniceModel[];
	} finally {
		clearTimeout(timer);
	}
}

/** Lists fetched beside the chat models. One that fails keeps its cached models. */
export type OptionalCatalog = "decision" | "image" | "inpaint";

/** Minimal subset of `RefreshModelsContext` needed by `fetchVeniceModels`. */
export type FetchModelsContext = Pick<RefreshModelsContext, "baseUrl" | "credential" | "signal"> & {
	stored?: { readonly models: readonly AnyModel[] };
};

export interface FetchModelsOptions {
	includeDecisions: boolean;
	/** Extra request headers; null removes a default one. */
	headers?: ProviderHeaders;
	/** Called when an optional list was unavailable and its cached models, if any, were kept. */
	onFallback?(type: OptionalCatalog, hasCache: boolean): void;
}

function belongsTo(model: AnyModel, type: OptionalCatalog): boolean {
	if (model.provider !== PROVIDER_ID) return false;
	if (type === "decision") return host().isModelType(model, "classifier");
	return host().isModelType(model, "image") && model.api === (type === "image" ? GENERATE_API : EDIT_API);
}

export async function fetchVeniceModels(
	{ baseUrl = BASE_URL, credential, signal, stored }: FetchModelsContext,
	{ includeDecisions, headers: customHeaders, onFallback }: FetchModelsOptions,
): Promise<AnyModel[]> {
	signal.throwIfAborted();
	const headers = new Headers({ accept: "application/json" });
	if (credential?.type === "api_key" && credential.key) headers.set("authorization", `Bearer ${credential.key}`);
	for (const [name, value] of Object.entries(customHeaders ?? {})) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	const root = baseUrl.replace(/\/+$/, "");

	const textPromise = fetchModelList(`${root}/models?type=text`, headers, signal, MODELS_TIMEOUT_MS).then((entries) => {
		const models = entries.map(toPiModel).filter((model) => model !== undefined);
		// A successful HTTP response can still be empty or have an unrecognized schema. Throw
		// before Pi replaces a working chat catalog, even if the decision endpoint succeeded.
		if (!models.length && stored?.models.some((model) => model.provider === PROVIDER_ID && host().isModelType(model, "chat"))) {
			throw new Error("Venice returned no usable chat models");
		}
		return models.sort(compareModels);
	});

	// Pi replaces the whole store on publication. Each optional list must preserve only its own
	// entries on failure, without holding up chat refresh or hiding caller cancellation.
	const stop = new AbortController();
	const optionalSignal = AbortSignal.any([signal, stop.signal]);
	async function optional(type: OptionalCatalog): Promise<AnyModel[]> {
		try {
			const entries = await fetchModelList(`${root}/models?type=${type}`, headers, optionalSignal, OPTIONAL_MODELS_TIMEOUT_MS);
			const models = entries.map((entry) => {
				if (type === "decision") return toPiClassifierModel(entry);
				return entry?.type === type ? toPiImageModel(entry) : undefined;
			}).filter((model) => model !== undefined);
			if (!models.length) throw new Error(`No usable ${type} models`);
			return models.sort(compareModels);
		} catch (error) {
			if (optionalSignal.aborted) throw error;
			const cached = stored?.models.filter((model) => belongsTo(model, type)) ?? [];
			onFallback?.(type, cached.length > 0);
			return cached;
		}
	}

	try {
		const lists = await Promise.all([
			textPromise,
			includeDecisions ? optional("decision") : [],
			optional("image"),
			optional("inpaint"),
		]);
		return lists.flat();
	} finally {
		stop.abort();
	}
}
