/** Catalog fields used by Venice's native image endpoints. Pi's cost fields are per million
 * tokens, so keep per-image USD prices and the constraints needed to select them separately. */
import type { ImageApi, ImageModel } from "@earendil-works/pi-ai";

export const GENERATE_API = "venice-image-generate";
export const EDIT_API = "venice-image-edit";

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

function positiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function price(value?: Price): number | undefined {
	const usd = value?.usd;
	return typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? usd : undefined;
}

function choices(values?: string[]): string[] | undefined {
	if (!Array.isArray(values)) return undefined;
	const valid = values.filter((v) => typeof v === "string" && v.length > 0);
	return valid.length ? valid : undefined;
}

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
		const quality = c.defaultQuality ? p.quality?.[tier]?.[c.defaultQuality] : undefined;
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
	if (typeof c.defaultAspectRatio === "string") venice.defaultAspectRatio = c.defaultAspectRatio;
	if (typeof c.defaultResolution === "string") venice.defaultResolution = c.defaultResolution;
	if (typeof c.defaultQuality === "string") venice.defaultQuality = c.defaultQuality;
	if (positiveInteger(c.promptCharacterLimit)) venice.maxPromptLength = c.promptCharacterLimit;
	if (edit && typeof c.singleImageAspectRatio === "boolean") venice.singleImageAspectRatio = c.singleImageAspectRatio;

	// Venice's editing guide specifies three inputs when combineImages is supported but no cap is given.
	const maxPerRequest = c.combineImages === false ? 1 : positiveInteger(c.maxInputImages) ? c.maxInputImages : 3;
	return { venice, ...(edit ? { inputLimits: { images: { maxPerRequest } } } : {}) };
}
