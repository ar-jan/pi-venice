/** Native Venice image generation and editing: catalog metadata, request validation, pricing, and binary transport. */
import {
	getIdentityHeaders,
	mergeHeaders,
	type AssistantImages,
	type ImageApi,
	type ImageContent,
	type ImageModel,
	type ImagesContext,
	type ImagesOptions,
	type ProviderImages,
	type Usage,
} from "@earendil-works/pi-ai";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { type Keyring, runWithKeyRotation } from "./keyring.ts";
import { emptyUsage } from "./usage.ts";
import { cleanText, isPlainObject, parseVeniceError, singleLine } from "./wire.ts";

export const GENERATE_API = "venice-image-generate";
export const EDIT_API = "venice-image-edit";

const MULTI_EDIT_MAX_BYTES = 32 * 1024 * 1024;
const MULTI_EDIT_TOO_LARGE = "Multi-edit requests must be under 32 MiB, including base64 data";

interface Price {
	usd?: number;
}

export interface VeniceImageSpec {
	constraints?: {
		aspectRatios?: string[];
		defaultAspectRatio?: string;
		resolutions?: string[];
		defaultResolution?: string;
		defaultQuality?: string;
		widthHeightDivisor?: number;
		promptCharacterLimit?: number;
		combineImages?: boolean;
		maxInputImages?: number;
		singleImageAspectRatio?: boolean;
	};
	pricing?: {
		generation?: Price;
		inpaint?: Price;
		resolutions?: Record<string, Price>;
		quality?: Record<string, Record<string, Price>>;
		inputImages?: { included: number; additional: Price };
	};
}

/** JSON-only: persisted in models-store.json and discoverable through codemode. */
interface ImageInfo {
	operation: "generate" | "edit";
	aspectRatios?: string[];
	defaultAspectRatio?: string;
	resolutions?: string[];
	defaultResolution?: string;
	defaultQuality?: string;
	widthHeightDivisor?: number;
	maxPromptLength?: number;
	singleImageAspectRatio?: boolean;
	pricing: {
		flat?: number;
		byResolution?: Record<string, number>;
		inputImages?: { included: number; additional: number };
	};
}

export interface VeniceImageModel extends ImageModel<ImageApi> {
	/** Absent for models declared in models.json rather than discovered. */
	venice?: ImageInfo;
}

type Lookup = (id: string) => VeniceImageModel | undefined;

// =============================================================================
// Catalog metadata
// =============================================================================

function positiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function price(value?: Price): number | undefined {
	const usd = value?.usd;
	return typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? usd : undefined;
}

function choices(values?: string[]): string[] | undefined {
	if (!Array.isArray(values)) return undefined;
	const valid = values.filter(nonEmpty);
	return valid.length ? valid : undefined;
}

/** Pi's cost fields are per million tokens, so store per-image USD prices and sizing constraints under `venice`. */
export function imageFields(spec: VeniceImageSpec, edit: boolean) {
	const c = spec.constraints ?? {};
	const p = spec.pricing ?? {};
	const ratios = choices(c.aspectRatios);
	const resolutions = choices(c.resolutions);
	const pricing: ImageInfo["pricing"] = {};
	const flat = price(edit ? p.inpaint : p.generation);
	if (flat !== undefined) pricing.flat = flat;
	for (const tier of resolutions ?? []) {
		// Pi does not request a quality. Prefer the actual default quality over the generic tier
		// price when Venice lists both (they can differ, e.g. on gpt-image-2).
		const quality = nonEmpty(c.defaultQuality) ? p.quality?.[tier]?.[c.defaultQuality] : undefined;
		const usd = price(quality) ?? price(p.resolutions?.[tier]);
		if (usd !== undefined) (pricing.byResolution ??= {})[tier] = usd;
	}
	const extra = price(p.inputImages?.additional);
	if (p.inputImages && extra !== undefined && Number.isSafeInteger(p.inputImages.included) && p.inputImages.included >= 0) {
		pricing.inputImages = { included: p.inputImages.included, additional: extra };
	}

	const venice: ImageInfo = { operation: edit ? "edit" : "generate", pricing };
	if (ratios) venice.aspectRatios = ratios;
	else if (!edit && positiveInteger(c.widthHeightDivisor)) venice.widthHeightDivisor = c.widthHeightDivisor;
	// An empty list means the model sizes by pixels or ratio alone. Omit it for unknown constraints.
	if (resolutions || ratios || venice.widthHeightDivisor) venice.resolutions = resolutions ?? [];
	if (nonEmpty(c.defaultAspectRatio)) venice.defaultAspectRatio = c.defaultAspectRatio;
	if (nonEmpty(c.defaultResolution)) venice.defaultResolution = c.defaultResolution;
	if (nonEmpty(c.defaultQuality)) venice.defaultQuality = c.defaultQuality;
	if (positiveInteger(c.promptCharacterLimit)) venice.maxPromptLength = c.promptCharacterLimit;
	if (edit && typeof c.singleImageAspectRatio === "boolean") venice.singleImageAspectRatio = c.singleImageAspectRatio;

	// Venice's editing guide specifies three inputs when combineImages is supported but no cap is given.
	const maxPerRequest = c.combineImages === false ? 1 : positiveInteger(c.maxInputImages) ? c.maxInputImages : 3;
	return { venice, ...(edit ? { inputLimits: { images: { maxPerRequest } } } : {}) };
}

// =============================================================================
// Request validation and pricing
// =============================================================================

function inputImage({ data, mimeType }: ImageContent): string {
	if (typeof data !== "string" || !data || !/^image\/(png|jpeg|webp|gif)$/.test(mimeType) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
		throw new Error("Expected a base64 PNG, JPEG, WebP or GIF input image");
	}
	if (Buffer.byteLength(data, "base64") >= 25 * 1024 * 1024) throw new Error("Each edit image must be under 25 MB");
	const dimensions = getImageDimensions(data, mimeType);
	if (dimensions) {
		const pixels = dimensions.widthPx * dimensions.heightPx;
		if (pixels < 16_384 || pixels > 33_177_600) {
			throw new Error("Each edit image must contain between 16,384 and 33,177,600 pixels");
		}
	}
	return `data:${mimeType};base64,${data}`;
}

/** Pixel-sized generators accept at most 1280 on either side and require multiples of their divisor. */
function pixels(ratio: string, divisor: number) {
	const [w, h] = ratio.split(":").map(Number);
	const long = Math.floor((w === h ? 1024 : 1280) / divisor) * divisor;
	const short = Math.round((long * (Math.min(w, h) / Math.max(w, h))) / divisor) * divisor;
	if (!short) throw new Error(`Cannot render aspectRatio ${ratio} on this pixel grid`);
	return w > h ? { width: long, height: short } : { width: short, height: long };
}

function shape(model: VeniceImageModel, count: number, { aspectRatio, size }: ImagesOptions) {
	const info = model.venice;
	const fields: { resolution?: string; aspect_ratio?: string; width?: number; height?: number } = {};
	if (size !== undefined) {
		if (info?.resolutions && !info.resolutions.includes(size)) {
			throw new Error(`${model.id} does not support size ${size}; ${info.resolutions.join(", ") || "omit size"}`);
		}
		fields.resolution = size;
	}
	if (aspectRatio === undefined) return fields;
	if (aspectRatio === "auto" && count > 0) return fields; // Infer the ratio from the first edit input.
	if (count === 1 && info?.singleImageAspectRatio === false) {
		throw new Error(`${model.id} does not support aspectRatio for a single image`);
	}
	// An invalid ratio can silently buy a default-shaped image instead of failing.
	if (info?.aspectRatios) {
		if (!info.aspectRatios.includes(aspectRatio)) {
			throw new Error(`${model.id} supports aspectRatio ${info.aspectRatios.join(", ")}, not ${aspectRatio}`);
		}
		return { ...fields, aspect_ratio: aspectRatio };
	}
	if (
		!/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(aspectRatio) ||
		!aspectRatio.split(":").map(Number).every((n) => Number.isFinite(n) && n > 0)
	) {
		throw new Error(`Invalid aspectRatio ${aspectRatio}`);
	}
	// A models.json entry without catalog metadata is not necessarily a pixel-sized generator.
	if (info?.widthHeightDivisor) return { ...fields, ...pixels(aspectRatio, info.widthHeightDivisor) };
	return { ...fields, aspect_ratio: aspectRatio };
}

/** The three native Venice endpoints have different, strict JSON schemas. */
export function buildImageRequest(model: VeniceImageModel, context: ImagesContext, options: ImagesOptions = {}) {
	if (model.api !== GENERATE_API && model.api !== EDIT_API) {
		throw new Error(`Unknown Venice image API: ${model.api}`);
	}
	const prompt = context.input.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n\n").trim();
	const inputs = context.input.filter((block) => block.type === "image");
	if (!prompt) throw new Error("A text prompt is required");
	const limit = model.venice?.maxPromptLength;
	if (limit && Array.from(prompt).length > limit) throw new Error(`${model.id} accepts at most ${limit} prompt characters`);
	if (model.api === GENERATE_API) {
		if (inputs.length) throw new Error(`${model.id} generates from text only; choose an edit model for images`);
		return {
			path: "image/generate",
			body: { model: model.id, prompt, format: "webp", return_binary: true, ...shape(model, 0, options) },
		};
	}
	if (!inputs.length) throw new Error(`${model.id} requires an input image`);
	const max = model.inputLimits?.images?.maxPerRequest;
	if (max && inputs.length > max) throw new Error(`${model.id} accepts at most ${max} input images`);
	const edit = { prompt, output_format: "webp", ...shape(model, inputs.length, options) };
	if (inputs.length === 1) {
		return { path: "image/edit", body: { model: model.id, image: inputImage(inputs[0]), ...edit } };
	}
	// Don't build a potentially huge body from many inputs only to reject it after JSON encoding.
	if (inputs.reduce((bytes, image) => bytes + (typeof image.data === "string" ? image.data.length : 0), 0) >= MULTI_EDIT_MAX_BYTES) {
		throw new Error(MULTI_EDIT_TOO_LARGE);
	}
	return { path: "image/multi-edit", body: { modelId: model.id, images: inputs.map(inputImage), ...edit } };
}

/** Estimate only: Venice does not return a billed amount on image responses. */
export function imageUsage(model: VeniceImageModel, size: string | undefined, count: number): Usage | undefined {
	const info = model.venice;
	if (!info?.pricing) return undefined;
	const { flat, byResolution, inputImages } = info.pricing;
	const tier = size ?? info.defaultResolution;
	const base = byResolution ? byResolution[tier ?? ""] : flat;
	if (typeof base !== "number") return undefined;
	const usage = emptyUsage();
	usage.cost.input = inputImages ? Math.max(0, count - inputImages.included) * inputImages.additional : 0;
	usage.cost.output = base;
	usage.cost.total = usage.cost.input + base;
	return usage;
}

// =============================================================================
// Binary transport and response handling
// =============================================================================

function baseResult(model: VeniceImageModel): AssistantImages {
	return {
		api: model.api,
		provider: model.provider,
		model: model.id,
		output: [],
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function failResult(result: AssistantImages, message: string, stopReason: "error" | "aborted" = "error"): AssistantImages {
	return { ...result, output: [], stopReason, errorMessage: `Venice image: ${message}` };
}

function header(headers: Headers, name: string): string | undefined {
	return headers.get(name)?.trim() || undefined;
}

function isValidImage(bytes: Buffer, mimeType: "image/webp" | "image/png" | "image/jpeg"): boolean {
	if (mimeType === "image/png") {
		return (
			bytes.length >= 24 &&
			bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
			bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a &&
			bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0
		);
	}
	if (mimeType === "image/jpeg") {
		return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
	}
	if (bytes.length < 30 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP") {
		return false;
	}
	const chunk = bytes.toString("ascii", 12, 16);
	return chunk === "VP8 " || chunk === "VP8L" || chunk === "VP8X";
}

function requestHeaders(model: VeniceImageModel, options: ImagesOptions): Headers {
	const headers = new Headers({ ...getIdentityHeaders(model, options.identity), "content-type": "application/json" });
	if (options.apiKey) headers.set("authorization", `Bearer ${options.apiKey}`);
	for (const [name, value] of Object.entries(options.headers ?? {})) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	return headers;
}

async function imageErrorDetail(response: Response, result: AssistantImages, usage: AssistantImages["usage"]): Promise<string> {
	const { detail, body: error } = parseVeniceError(await response.text());
	if (response.status !== 422 || !error) return detail;
	const details = detail ? [detail] : [];
	// Policy rejections after inference can still be billed. Non-policy 422s have no refund flag.
	if (error.credits_refunded === false) {
		details.push("charged");
		if (usage) result.usage = usage;
	} else if (error.credits_refunded === true) details.push("not charged");
	if (typeof error.retryable === "boolean") details.push(`retryable: ${error.retryable}`);
	for (const field of ["suggested_prompt", "recommended_model", "inference_request_id", "venice_request_id"]) {
		const value = singleLine(error[field]);
		if (value) details.push(`${field}: ${value.slice(0, 300)}`);
	}
	const requestId = singleLine(error.inference_request_id);
	if (requestId) result.responseId = requestId;
	return details.join("; ");
}

async function readImage(
	response: Response,
	model: VeniceImageModel,
	lookup: Lookup,
	payload: unknown,
): Promise<AssistantImages> {
	const result = baseResult(model);
	const headers = response.headers;
	const id = header(headers, "x-inference-request-id") ?? header(headers, "x-request-id");
	if (id) result.responseId = id;
	// A scheduled model advertises its successor too, but only a retired model is remapped.
	const replacement = header(headers, "x-venice-deprecated-replacement");
	const remapped = header(headers, "x-venice-deprecated") === "true" && !headers.has("sunset") && !headers.has("deprecation");
	const served = header(headers, "x-venice-model-id") ?? (remapped ? replacement : undefined) ?? model.id;
	const priced = served === model.id ? model : lookup(served);
	// A provider hook can replace the payload. Use the options actually sent; don't invent
	// a price for a different model, quality or paid add-ons outside this adapter's contract.
	let usage: AssistantImages["usage"];
	if (
		priced && isPlainObject(payload) && (payload.model ?? payload.modelId) === model.id &&
		!payload.enhance_prompt && !payload.enable_web_search && !payload.style_references &&
		(!payload.quality || payload.quality === priced.venice?.defaultQuality)
	) {
		const count = Array.isArray(payload.images) ? payload.images.length : payload.image ? 1 : 0;
		const size = typeof payload.resolution === "string" ? payload.resolution : undefined;
		usage = imageUsage(priced, size, count);
	}
	if (!response.ok) {
		const detail = await imageErrorDetail(response, result, usage);
		return failResult(result, `HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
	}
	if (header(headers, "x-venice-is-content-violation") === "true") {
		return failResult(result, "Image blocked by content policy");
	}
	const mimeType = header(headers, "content-type")?.split(";")[0].trim().toLowerCase();
	if (mimeType !== "image/webp" && mimeType !== "image/png" && mimeType !== "image/jpeg") {
		return failResult(result, `Expected binary image data, got ${singleLine(mimeType) || "no content type"}`);
	}
	const bytes = Buffer.from(await response.arrayBuffer());
	if (!isValidImage(bytes, mimeType)) return failResult(result, `Invalid ${mimeType} response`);
	if (usage) result.usage = usage;
	result.output.push({ type: "image", data: bytes.toString("base64"), mimeType });
	const warning = header(headers, "x-venice-model-deprecation-warning");
	if (served !== model.id) {
		result.output.push({ type: "text", text: `Venice served ${singleLine(served)} instead of ${model.id}.` });
	} else if (warning) result.output.push({ type: "text", text: cleanText(warning) });
	if (header(headers, "x-venice-is-blurred") === "true") {
		result.output.push({ type: "text", text: "Venice blurred this image with Safe Mode." });
	}
	return result;
}

/** One binary image per billed request, with shared 402 key rotation. */
export function veniceImages(keyring: Keyring, lookup: Lookup = () => undefined): ProviderImages {
	return {
		async generateImages(model, context, options = {}) {
			try {
				options.signal?.throwIfAborted();
				const { path, body } = buildImageRequest(model, context, options);
				const payload = (await options.onPayload?.(body, model)) ?? body;
				const serialized = JSON.stringify(payload);
				const bytes = Buffer.byteLength(serialized);
				if (path === "image/multi-edit" && bytes >= MULTI_EDIT_MAX_BYTES) {
					throw new Error(MULTI_EDIT_TOO_LARGE);
				}
				if (model.inputLimits?.maxRequestBytes && bytes > model.inputLimits.maxRequestBytes) {
					throw new Error(`${path} exceeds the configured request byte limit`);
				}
				const timeout = AbortSignal.timeout(options.timeoutMs ?? 300_000);
				const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
				const headers = mergeHeaders(model.headers, options.headers);
				const url = `${model.baseUrl.replace(/\/+$/, "")}/${path}`;
				return await runWithKeyRotation<ImageModel<ImageApi>, ImagesOptions, AssistantImages>(
					keyring, { ...options, signal, headers }, async (attempt) => {
						signal.throwIfAborted();
						const response = await (attempt.fetch ?? globalThis.fetch)(url, {
							method: "POST",
							headers: requestHeaders(model, attempt),
							body: serialized,
							signal,
							redirect: "error",
						});
						try {
							await attempt.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) }, model);
							signal.throwIfAborted();
							return await readImage(response, model, lookup, payload);
						} finally {
							if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
						}
					},
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return failResult(baseResult(model), message, options.signal?.aborted ? "aborted" : "error");
			}
		},
	};
}
