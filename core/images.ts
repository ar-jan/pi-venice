/** Native Venice image generation and editing: catalog metadata, request validation, pricing, and binary transport. */
import type {
	AssistantImages,
	ImageApi,
	ImageContent,
	ImageModel,
	ImagesContext,
	ImagesOptions,
	ProviderImages,
	Usage,
} from "@earendil-works/pi-ai";
import { host } from "./host.ts";
import { type Keyring, runWithKeyRotation } from "./key-rotation.ts";
import { emptyUsage } from "./usage.ts";
import { cleanText, isPlainObject, parseVeniceError, singleLine } from "./wire.ts";

export const GENERATE_API = "venice-image-generate";
export const EDIT_API = "venice-image-edit";

export const MAX_INPUT_IMAGE_BYTES = 25 * 1024 * 1024;
export const MAX_STYLE_REFERENCE_BYTES = 8 * 1024 * 1024;
export const MAX_PIXEL_GRID_SIDE = 1280;

const MULTI_EDIT_MAX_BYTES = 32 * 1024 * 1024;
const MULTI_EDIT_TOO_LARGE = "Multi-edit requests must be under 32 MiB, including base64 data";

export function checkMultiEditSize(bytes: number): void {
	if (bytes >= MULTI_EDIT_MAX_BYTES) throw new Error(MULTI_EDIT_TOO_LARGE);
}

interface Price {
	usd?: number;
}

export interface VeniceImageSpec {
	supportsWebSearch?: boolean;
	constraints?: {
		aspectRatios?: string[];
		defaultAspectRatio?: string;
		resolutions?: string[];
		defaultResolution?: string;
		defaultQuality?: string;
		qualities?: string[];
		supportsTransparentBackground?: boolean;
		steps?: { default?: number; max?: number };
		maxStyleReferences?: number;
		supportsStyleReferenceStrength?: boolean;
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
	/** Optional request features. Absent in catalogs cached before they were recorded. */
	features?: {
		qualities?: string[];
		transparentBackground?: boolean;
		webSearch?: boolean;
		/** Zero means the model ignores `steps`. */
		maxSteps?: number;
		styleReferences?: { max: number; strength: boolean };
	};
	pricing: {
		flat?: number;
		/** Price at the default quality. */
		byResolution?: Record<string, number>;
		/** Resolution tier, then quality. */
		byQuality?: Record<string, Record<string, number>>;
		inputImages?: { included: number; additional: number };
	};
}

export interface VeniceImageModel extends ImageModel<ImageApi> {
	/** Absent for models declared in models.json rather than discovered. */
	venice?: ImageInfo;
}

/**
 * Venice request options beyond Pi's `aspectRatio` and `size`, under their Venice names. Pass them
 * as `metadata: { venice: { ... } }`, the only Pi image option meant for provider-specific fields.
 */
export interface VeniceImageOptions {
	format?: "webp" | "png" | "jpeg";
	quality?: "low" | "medium" | "high";
	transparent_background?: boolean;
	safe_mode?: boolean;
	enhance_prompt?: boolean;
	disable_prompt_optimization_thinking?: boolean;
	// Generation only:
	width?: number;
	height?: number;
	variants?: number;
	negative_prompt?: string;
	seed?: number;
	steps?: number;
	cfg_scale?: number;
	style_preset?: string;
	lora_strength?: number;
	/** `image` is a data URI. */
	style_references?: { image: string; strength?: number }[];
	enable_web_search?: boolean;
	hide_watermark?: boolean;
	embed_exif_metadata?: boolean;
}

type OptionValidator = (value: unknown, name: string) => void;

const isBoolean: OptionValidator = (value, name) => {
	if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`);
};
const isString: OptionValidator = (value, name) => {
	if (typeof value !== "string") throw new Error(`${name} must be a string`);
};
const maxLengthString = (max: number): OptionValidator => (value, name) => {
	if (typeof value !== "string") throw new Error(`${name} must be a string`);
	if (Array.from(value).length > max) throw new Error(`${name} must be at most ${max} characters`);
};
const oneOf = (values: readonly string[]): OptionValidator => (value, name) => {
	if (typeof value !== "string" || !values.includes(value)) {
		throw new Error(`${name} must be one of ${values.join(", ")}`);
	}
};
const integerIn = (min: number, max?: number): OptionValidator => (value, name) => {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
		throw new Error(
			max === undefined ? `${name} must be an integer >= ${min}` : `${name} must be an integer between ${min} and ${max}`,
		);
	}
};
const numberIn = (min: number, max: number, exclusiveMin = false): OptionValidator => (value, name) => {
	const aboveMin = typeof value === "number" && (exclusiveMin ? value > min : value >= min);
	if (typeof value !== "number" || !Number.isFinite(value) || !aboveMin || value > max) {
		throw new Error(
			exclusiveMin
				? `${name} must be a number greater than ${min} and at most ${max}`
				: `${name} must be a number between ${min} and ${max}`,
		);
	}
};
const checkStyleReferences: OptionValidator = (value) => {
	if (!Array.isArray(value)) throw new Error("style_references must be an array");
	for (const entry of value) {
		if (!isPlainObject(entry) || !nonEmpty(entry.image)) {
			throw new Error("Each style reference must include an image string");
		}
		if (entry.strength !== undefined) numberIn(0.1, 1)(entry.strength, "style_references[].strength");
		const payload = entry.image.slice(entry.image.indexOf(",") + 1);
		if (Buffer.byteLength(payload, "base64") >= MAX_STYLE_REFERENCE_BYTES) {
			throw new Error("Each style reference must be under 8 MB");
		}
	}
};

/** Scope and basic value validation for every `metadata.venice` option. */
const VENICE_OPTIONS: Record<keyof VeniceImageOptions, { scope: "shared" | "generate"; check: OptionValidator }> = {
	format: { scope: "shared", check: oneOf(["webp", "png", "jpeg"]) },
	quality: { scope: "shared", check: oneOf(["low", "medium", "high"]) },
	transparent_background: { scope: "shared", check: isBoolean },
	safe_mode: { scope: "shared", check: isBoolean },
	enhance_prompt: { scope: "shared", check: isBoolean },
	disable_prompt_optimization_thinking: { scope: "shared", check: isBoolean },
	width: { scope: "generate", check: integerIn(1, 4096) },
	height: { scope: "generate", check: integerIn(1, 4096) },
	variants: { scope: "generate", check: integerIn(1, 4) },
	negative_prompt: { scope: "generate", check: maxLengthString(7500) },
	seed: { scope: "generate", check: integerIn(-999_999_999, 999_999_999) },
	steps: { scope: "generate", check: integerIn(1) },
	cfg_scale: { scope: "generate", check: numberIn(0, 20, true) },
	style_preset: { scope: "generate", check: isString },
	lora_strength: { scope: "generate", check: integerIn(0, 100) },
	style_references: { scope: "generate", check: checkStyleReferences },
	enable_web_search: { scope: "generate", check: isBoolean },
	hide_watermark: { scope: "generate", check: isBoolean },
	embed_exif_metadata: { scope: "generate", check: isBoolean },
};

export type ImageModelLookup = (
	id: string,
	model: VeniceImageModel,
	signal?: AbortSignal,
) => VeniceImageModel | undefined | Promise<VeniceImageModel | undefined>;

// =============================================================================
// Catalog metadata
// =============================================================================

function positiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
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
		// Requests omit quality by default. Prefer the actual default quality over the generic tier
		// price when Venice lists both (they can differ, e.g. on gpt-image-2).
		const quality = nonEmpty(c.defaultQuality) ? p.quality?.[tier]?.[c.defaultQuality] : undefined;
		const usd = price(quality) ?? price(p.resolutions?.[tier]);
		if (usd !== undefined) (pricing.byResolution ??= {})[tier] = usd;
		const tierQualities: Record<string, number> = {};
		for (const [name, value] of Object.entries(p.quality?.[tier] ?? {})) {
			const amount = price(value);
			if (amount !== undefined) tierQualities[name] = amount;
		}
		if (Object.keys(tierQualities).length) (pricing.byQuality ??= {})[tier] = tierQualities;
	}
	const extra = price(p.inputImages?.additional);
	if (p.inputImages && extra !== undefined && nonNegativeInteger(p.inputImages.included)) {
		pricing.inputImages = { included: p.inputImages.included, additional: extra };
	}

	const features: NonNullable<ImageInfo["features"]> = {};
	const qualities = choices(c.qualities);
	if (qualities) features.qualities = qualities;
	if (c.supportsTransparentBackground === true) features.transparentBackground = true;
	if (spec.supportsWebSearch === true) features.webSearch = true;
	if (nonNegativeInteger(c.steps?.max)) features.maxSteps = c.steps.max;
	if (positiveInteger(c.maxStyleReferences)) {
		features.styleReferences = { max: c.maxStyleReferences, strength: c.supportsStyleReferenceStrength !== false };
	}

	const venice: ImageInfo = { operation: edit ? "edit" : "generate", features, pricing };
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
	if (Buffer.byteLength(data, "base64") >= MAX_INPUT_IMAGE_BYTES) throw new Error("Each edit image must be under 25 MB");
	const dimensions = host().getImageDimensions?.(data, mimeType);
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
	const long = Math.floor((w === h ? 1024 : MAX_PIXEL_GRID_SIDE) / divisor) * divisor;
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

/** Reject what a model would refuse, or worse, silently ignore while still charging for the image. */
function veniceOptions(model: VeniceImageModel, options: ImagesOptions): VeniceImageOptions {
	const raw = options.metadata?.venice;
	if (raw === undefined) return {};
	if (!isPlainObject(raw)) throw new Error("metadata.venice must be an object");
	const edit = model.api === EDIT_API;
	const opts: Record<string, unknown> = {};
	for (const [name, value] of Object.entries(raw)) {
		if (value === undefined) continue;
		if (!Object.hasOwn(VENICE_OPTIONS, name)) throw new Error(`Unknown Venice image option ${name}`);
		const rule = VENICE_OPTIONS[name as keyof VeniceImageOptions];
		if (edit && rule.scope !== "shared") throw new Error(`${name} is not available for edits`);
		rule.check(value, name);
		if (name === "style_references" && (value as unknown[]).length === 0) continue;
		opts[name] = value;
	}
	const validated = opts as VeniceImageOptions;
	if (validated.transparent_background && validated.format === "jpeg") {
		throw new Error("transparent_background requires png or webp");
	}

	const info = model.venice;
	if (!info) return validated; // A models.json entry has no metadata to check against.
	const needsFeatures =
		validated.quality !== undefined ||
		validated.transparent_background ||
		validated.enable_web_search ||
		validated.steps !== undefined ||
		validated.style_references?.length;
	if (!needsFeatures) return validated;
	const features = info.features;
	if (!features) throw new Error("The saved model list predates this option; refresh the Venice models");
	if (validated.quality !== undefined && !features.qualities?.includes(validated.quality)) {
		throw new Error(
			`${model.id} does not support quality ${validated.quality}; ${features.qualities?.join(", ") ?? "omit quality"}`,
		);
	}
	if (validated.transparent_background && !features.transparentBackground) {
		throw new Error(`${model.id} does not support transparent_background`);
	}
	if (validated.enable_web_search && !features.webSearch) {
		throw new Error(`${model.id} does not support enable_web_search`);
	}
	if (validated.steps !== undefined && features.maxSteps !== undefined && validated.steps > features.maxSteps) {
		throw new Error(
			features.maxSteps ? `${model.id} accepts at most ${features.maxSteps} steps` : `${model.id} does not support steps`,
		);
	}
	if (validated.style_references) checkStyleInputs(model, validated.style_references);
	return validated;
}

/** Also checked by file-based tools before reading any input data. */
export function checkStyleInputs(model: VeniceImageModel, references: readonly { strength?: number }[]): void {
	if (!references.length) return;
	if (model.api === EDIT_API) throw new Error("style_references is not available for edits");
	if (!model.venice) return;
	const support = model.venice.features?.styleReferences;
	if (!support) throw new Error(`${model.id} does not support style_references`);
	if (references.length > support.max) throw new Error(`${model.id} accepts at most ${support.max} style_references`);
	if (!support.strength && references.some(({ strength }) => strength !== undefined)) {
		throw new Error(`${model.id} does not support style reference strength`);
	}
}

export function checkImageInputs(model: VeniceImageModel, count: number): void {
	if (model.api === GENERATE_API) {
		if (count) throw new Error(`${model.id} generates from text only; choose an edit model for images`);
		return;
	}
	if (!count) throw new Error(`${model.id} requires an input image`);
	const max = model.inputLimits?.images?.maxPerRequest;
	if (max && count > max) throw new Error(`${model.id} accepts at most ${max} input images`);
}

/** Explicit dimensions: exact on pixel-sized models, a ratio and tier hint on the others. */
function checkDimensions(model: VeniceImageModel, { width, height }: VeniceImageOptions, aspectRatio: string | undefined) {
	const divisor = model.venice?.widthHeightDivisor;
	if (!divisor || (width === undefined && height === undefined)) return;
	if (aspectRatio !== undefined) throw new Error("Use either aspectRatio or width and height, not both");
	for (const side of [width, height]) {
		if (side !== undefined && (side <= 0 || side > MAX_PIXEL_GRID_SIDE || side % divisor !== 0)) {
			throw new Error(`${model.id} needs width and height up to ${MAX_PIXEL_GRID_SIDE} in multiples of ${divisor}`);
		}
	}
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
	const { format = "webp", variants, negative_prompt, ...extra } = veniceOptions(model, options);
	checkImageInputs(model, inputs.length);
	if (model.api === GENERATE_API) {
		if (limit && negative_prompt && Array.from(negative_prompt).length > limit) {
			throw new Error(`${model.id} accepts at most ${limit} negative_prompt characters`);
		}
		checkDimensions(model, extra, options.aspectRatio);
		// Several variants only come as base64 JSON.
		const several = variants !== undefined && variants > 1;
		return {
			path: "image/generate",
			body: {
				model: model.id, prompt, format, return_binary: !several,
				...(several ? { variants } : {}),
				...(negative_prompt ? { negative_prompt } : {}),
				...extra, ...shape(model, 0, options),
			},
		};
	}
	const edit = { prompt, output_format: format, ...extra, ...shape(model, inputs.length, options) };
	// Only multi-edit accepts a quality; it also takes a single image.
	if (inputs.length === 1 && extra.quality === undefined) {
		return { path: "image/edit", body: { model: model.id, image: inputImage(inputs[0]), ...edit } };
	}
	// Don't build a potentially huge body from many inputs only to reject it after JSON encoding.
	checkMultiEditSize(inputs.reduce((bytes, image) => bytes + (typeof image.data === "string" ? image.data.length : 0), 0));
	return { path: "image/multi-edit", body: { modelId: model.id, images: inputs.map(inputImage), ...edit } };
}

/** The tier Venice picks from pixel dimensions, for models priced by resolution. */
function tierForPixels(info: ImageInfo, width = 1024, height = 1024): string | undefined {
	const longEdge = Math.max(width, height);
	const wanted = longEdge > 3072 ? 4 : longEdge > 1536 ? 2 : 1;
	const offered = (info.resolutions ?? [])
		.map((tier) => ({ tier, k: Number.parseFloat(tier) }))
		.filter(({ k }) => k <= wanted)
		.sort((a, b) => b.k - a.k);
	return offered[0]?.tier;
}

/** Estimate only: Venice does not return a billed amount on image responses. */
export function imageUsage(
	model: VeniceImageModel,
	size: string | undefined,
	count: number,
	{ quality, images = 1 }: { quality?: string; images?: number } = {},
): Usage | undefined {
	const info = model.venice;
	if (!info?.pricing) return undefined;
	const { flat, byResolution, byQuality, inputImages } = info.pricing;
	const tier = size ?? info.defaultResolution;
	const base = quality !== undefined && quality !== info.defaultQuality
		? byQuality?.[tier ?? ""]?.[quality]
		: byResolution ? byResolution[tier ?? ""] : flat;
	if (typeof base !== "number") return undefined;
	const usage = emptyUsage();
	usage.cost.input = inputImages ? Math.max(0, count - inputImages.included) * inputImages.additional : 0;
	usage.cost.output = base * images;
	usage.cost.total = usage.cost.input + usage.cost.output;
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

function isValidPng(bytes: Buffer): boolean {
	if (
		bytes.length < 33 ||
		bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47 ||
		bytes[4] !== 0x0d || bytes[5] !== 0x0a || bytes[6] !== 0x1a || bytes[7] !== 0x0a ||
		bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR" ||
		bytes.readUInt32BE(16) === 0 || bytes.readUInt32BE(20) === 0
	) {
		return false;
	}
	let offset = 33;
	let hasImageData = false;
	while (offset + 12 <= bytes.length) {
		const length = bytes.readUInt32BE(offset);
		const next = offset + 12 + length;
		if (length > 0x7fffffff || next > bytes.length) return false;
		const type = bytes.toString("ascii", offset + 4, offset + 8);
		if (type === "IDAT" && length > 0) hasImageData = true;
		if (type === "IEND") return length === 0 && hasImageData;
		offset = next;
	}
	return false;
}

function isValidJpeg(bytes: Buffer): boolean {
	if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
	let offset = 2;
	let hasFrame = false;
	let hasScan = false;
	while (offset < bytes.length) {
		if (bytes[offset] !== 0xff) return false;
		while (offset < bytes.length && bytes[offset] === 0xff) offset++;
		if (offset >= bytes.length) return false;
		const marker = bytes[offset++];
		if (marker === 0x00 || marker === 0xd8) return false;
		if (marker === 0xd9) return hasFrame && hasScan;
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		if (offset + 2 > bytes.length) return false;
		const length = bytes.readUInt16BE(offset);
		if (length < 2 || offset + length > bytes.length) return false;
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			if (length < 8) return false;
			const height = bytes.readUInt16BE(offset + 3);
			const width = bytes.readUInt16BE(offset + 5);
			const components = bytes[offset + 7];
			if (width === 0 || height === 0 || components === 0 || length !== 8 + components * 3) return false;
			hasFrame = true;
		}
		if (marker === 0xda) {
			if (!hasFrame || length < 8) return false;
			const components = bytes[offset + 2];
			if (components === 0 || length !== 6 + components * 2) return false;
			offset += length;
			let hasData = false;
			let ended = false;
			while (offset < bytes.length) {
				const ff = bytes.indexOf(0xff, offset);
				if (ff === -1 || ff + 1 >= bytes.length) return false;
				if (ff > offset) hasData = true;
				if (bytes[ff + 1] === 0x00) {
					hasData = true;
					offset = ff + 2;
					continue;
				}
				let nextOffset = ff + 1;
				while (nextOffset < bytes.length && bytes[nextOffset] === 0xff) nextOffset++;
				if (nextOffset >= bytes.length) return false;
				const next = bytes[nextOffset];
				if (next === 0x00) return false;
				if (next >= 0xd0 && next <= 0xd7) {
					offset = nextOffset + 1;
					continue;
				}
				if (!hasData) return false;
				hasScan = true;
				offset = ff;
				ended = true;
				break;
			}
			if (!ended) return false;
			continue;
		}
		offset += length;
	}
	return false;
}

function isValidWebp(bytes: Buffer): boolean {
	if (bytes.length < 20 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP") {
		return false;
	}
	const riffSize = bytes.readUInt32LE(4);
	const end = 8 + riffSize;
	if (riffSize < 12 || end > bytes.length) return false;
	const first = bytes.toString("ascii", 12, 16);
	if (first !== "VP8 " && first !== "VP8L" && first !== "VP8X") return false;
	let offset = 12;
	let hasImageData = false;
	while (offset < end) {
		if (offset + 8 > end) return false;
		const type = bytes.toString("ascii", offset, offset + 4);
		const size = bytes.readUInt32LE(offset + 4);
		const payloadStart = offset + 8;
		const payloadEnd = payloadStart + size;
		if (payloadEnd > end) return false;
		if (type === "VP8 ") {
			if (
				size <= 10 ||
				(bytes[payloadStart] & 1) !== 0 ||
				bytes[payloadStart + 3] !== 0x9d ||
				bytes[payloadStart + 4] !== 0x01 ||
				bytes[payloadStart + 5] !== 0x2a
			) return false;
			const width = bytes.readUInt16LE(payloadStart + 6) & 0x3fff;
			const height = bytes.readUInt16LE(payloadStart + 8) & 0x3fff;
			if (width === 0 || height === 0) return false;
			hasImageData = true;
		} else if (type === "VP8L") {
			if (size <= 5 || bytes[payloadStart] !== 0x2f) return false;
			hasImageData = true;
		} else if (type === "VP8X") {
			if (size !== 10) return false;
		} else if (type === "ANMF") {
			if (size <= 16) return false;
			hasImageData = true;
		}
		offset = payloadEnd + (size & 1);
	}
	return hasImageData;
}

const IMAGE_TYPES = ["image/webp", "image/png", "image/jpeg"] as const;

function isValidImage(bytes: Buffer, mimeType: (typeof IMAGE_TYPES)[number]): boolean {
	if (mimeType === "image/png") return isValidPng(bytes);
	if (mimeType === "image/jpeg") return isValidJpeg(bytes);
	return isValidWebp(bytes);
}

function requestHeaders(model: VeniceImageModel, options: ImagesOptions): Headers {
	const headers = new Headers({ ...host().getIdentityHeaders(model, options.identity), "content-type": "application/json" });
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

/** Images from a `variants` response. Entries carry no media type, so recognize it from the bytes. */
function variantImages(body: unknown): ImageContent[] {
	const entries = isPlainObject(body) && Array.isArray(body.images) ? body.images : [];
	return entries.flatMap((entry): ImageContent[] => {
		if (typeof entry !== "string") return [];
		const bytes = Buffer.from(entry.slice(entry.indexOf(",") + 1), "base64");
		const mimeType = IMAGE_TYPES.find((type) => isValidImage(bytes, type));
		return mimeType ? [{ type: "image", data: bytes.toString("base64"), mimeType }] : [];
	});
}

function decodeHeader(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

async function resolveServedModel(
	headers: Headers,
	model: VeniceImageModel,
	lookup: ImageModelLookup,
	signal?: AbortSignal,
): Promise<{ served: string; priced: VeniceImageModel | undefined }> {
	// A scheduled model advertises its successor too, but only a retired model is remapped.
	const replacement = header(headers, "x-venice-deprecated-replacement");
	const remapped = header(headers, "x-venice-deprecated") === "true" && !headers.has("sunset") && !headers.has("deprecation");
	const served = header(headers, "x-venice-model-id") ?? (remapped ? replacement : undefined) ?? model.id;
	return { served, priced: served === model.id ? model : await lookup(served, model, signal) };
}

/** Price from the payload actually sent (a provider hook can replace it), without guessing for another model. */
function estimateSentUsage(
	priced: VeniceImageModel | undefined,
	modelId: string,
	sent: Record<string, unknown>,
	images: number,
): AssistantImages["usage"] {
	if (!priced || (sent.model ?? sent.modelId) !== modelId) return undefined;
	const count = Array.isArray(sent.images) ? sent.images.length : sent.image ? 1 : 0;
	const quality = typeof sent.quality === "string" ? sent.quality : undefined;
	let size = typeof sent.resolution === "string" ? sent.resolution : undefined;
	const width = typeof sent.width === "number" && Number.isFinite(sent.width) ? sent.width : undefined;
	const height = typeof sent.height === "number" && Number.isFinite(sent.height) ? sent.height : undefined;
	if (!size && priced.venice && (width !== undefined || height !== undefined)) {
		size = tierForPixels(priced.venice, width, height);
	}
	return imageUsage(priced, size, count, { quality, images });
}

function appendResponseNotices(
	result: AssistantImages,
	headers: Headers,
	sent: Record<string, unknown>,
	modelId: string,
	served: string,
): void {
	const enhanced = header(headers, "x-venice-enhanced-prompt");
	if (enhanced) {
		result.output.push({ type: "text", text: `Enhanced prompt: ${cleanText(decodeHeader(enhanced))}` });
	}
	const hasStyleReferences = Array.isArray(sent.style_references) && sent.style_references.length > 0;
	if (result.usage && (enhanced || sent.enhance_prompt || sent.enable_web_search || hasStyleReferences)) {
		result.output.push({
			type: "text",
			text: "The cost estimate covers the image only, not possible charges for prompt enhancement, web search or style references.",
		});
	}
	const warning = header(headers, "x-venice-model-deprecation-warning");
	if (served !== modelId) {
		result.output.push({ type: "text", text: `Venice served ${singleLine(served)} instead of ${modelId}.` });
	} else if (warning) {
		result.output.push({ type: "text", text: cleanText(warning) });
	}
	if (header(headers, "x-venice-is-blurred") === "true") {
		result.output.push({ type: "text", text: "Venice blurred this image with Safe Mode." });
	}
}

async function readImage(
	response: Response,
	model: VeniceImageModel,
	lookup: ImageModelLookup,
	payload: unknown,
	signal?: AbortSignal,
): Promise<AssistantImages> {
	const result = baseResult(model);
	const headers = response.headers;
	const id = header(headers, "x-inference-request-id") ?? header(headers, "x-request-id");
	if (id) result.responseId = id;

	const { served, priced } = await resolveServedModel(headers, model, lookup, signal);
	const sent = isPlainObject(payload) ? payload : {};
	const singleUsage = estimateSentUsage(priced, model.id, sent, 1);
	if (!response.ok) {
		const detail = await imageErrorDetail(response, result, singleUsage);
		return failResult(result, `HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
	}

	const several = sent.return_binary === false;
	const violation = header(headers, "x-venice-is-content-violation") === "true";
	const mimeType = header(headers, "content-type")?.split(";")[0].trim().toLowerCase();
	if (several) {
		if (mimeType !== "application/json") {
			return failResult(result, `Expected JSON image data, got ${singleLine(mimeType) || "no content type"}`);
		}
		let body: unknown;
		try {
			body = await response.json();
		} catch {
			return failResult(result, "Invalid JSON image response");
		}
		const images = variantImages(body);
		if (!images.length) return failResult(result, "Response contained no valid images");
		result.output.push(...images);
		const charged = estimateSentUsage(priced, model.id, sent, images.length);
		if (charged) result.usage = charged;
		const requested = Number(sent.variants);
		if (images.length < requested) {
			result.output.push({ type: "text", text: `Venice returned ${images.length} of ${requested} variants.` });
		}
		if (violation) {
			result.output.push({ type: "text", text: "Venice flagged a content violation; one or more variants may be blacked out." });
		}
	} else {
		if (violation) return failResult(result, "Image blocked by content policy");
		const imageType = IMAGE_TYPES.find((type) => type === mimeType);
		if (!imageType) {
			return failResult(result, `Expected binary image data, got ${singleLine(mimeType) || "no content type"}`);
		}
		const bytes = Buffer.from(await response.arrayBuffer());
		if (!isValidImage(bytes, imageType)) return failResult(result, `Invalid ${imageType} response`);
		if (singleUsage) result.usage = singleUsage;
		result.output.push({ type: "image", data: bytes.toString("base64"), mimeType: imageType });
	}

	appendResponseNotices(result, headers, sent, model.id, served);
	return result;
}

/** One billed request, retried only for 402 key rotation. */
export function veniceImages(keyring: Keyring, lookup: ImageModelLookup = () => undefined): ProviderImages {
	return {
		async generateImages(model, context, options = {}) {
			try {
				options.signal?.throwIfAborted();
				const { path, body } = buildImageRequest(model, context, options);
				const payload = (await options.onPayload?.(body, model)) ?? body;
				const serialized = JSON.stringify(payload);
				const bytes = Buffer.byteLength(serialized);
				if (path === "image/multi-edit") checkMultiEditSize(bytes);
				if (model.inputLimits?.maxRequestBytes && bytes > model.inputLimits.maxRequestBytes) {
					throw new Error(`${path} exceeds the configured request byte limit`);
				}
				const timeout = AbortSignal.timeout(options.timeoutMs ?? 300_000);
				const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
				const headers = host().mergeHeaders(model.headers, options.headers);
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
							return await readImage(response, model, lookup, payload, signal);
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
