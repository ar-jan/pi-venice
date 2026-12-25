/** What the full image tools of both hosts share: choosing a model, its price, and Venice's request options. */
import type { ImagesOptions } from "@earendil-works/pi-ai";
import type { VeniceImageModel, VeniceImageOptions } from "./images.ts";

/** Venice's own default generator: private, fast and the cheapest. */
export const DEFAULT_IMAGE_MODEL = "z-image-turbo";

export const IMAGE_FORMATS = ["webp", "png", "jpeg"] as const;
export type ImageFormat = (typeof IMAGE_FORMATS)[number];

export const FORMAT_EXTENSIONS = { webp: ".webp", png: ".png", jpeg: ".jpg" } as const;

export const MIME_FORMATS: Readonly<Record<string, ImageFormat>> = {
	"image/webp": "webp",
	"image/png": "png",
	"image/jpeg": "jpeg",
};

/** The format a file name asks for, on any machine's paths. */
export function formatOfPath(path: string): ImageFormat | undefined {
	const extension = /[^\\/]\.(\w+)$/.exec(path)?.[1]?.toLowerCase();
	return extension === "jpg" ? "jpeg" : IMAGE_FORMATS.find((format) => format === extension);
}

/** The options as the tools name them: Venice's names, with Pi's `size` called `resolution` as in Venice's docs. */
export interface ImageToolOptions extends Omit<VeniceImageOptions, "format" | "style_references"> {
	aspect_ratio?: string;
	resolution?: string;
}

/** What a model is told of each option. */
export const IMAGE_OPTION_HELP = {
	prompt: "What to generate, or how to change the input images",
	images: "Files to edit with an edit model. The first is the base, the rest are references",
	aspect_ratio: 'For example "16:9"',
	resolution: 'Tier such as "1K", "2K" or "4K", if the model has tiers',
	quality: "Models with this option default to an expensive level; lower is much cheaper",
	transparent_background: "png or webp only, on supporting models",
	enhance_prompt: "Let Venice rewrite the prompt first (extra charge)",
	disable_prompt_optimization_thinking: "Faster, on models that think first",
	safe_mode: "Blur adult content. Default: the API key's setting",
	width: "Generation only. Prefer aspect_ratio",
	height: "Generation only",
	variants: "Generation only. Images to make, each charged",
	negative_prompt: "Generation only. What to avoid",
	seed: "Generation only",
	steps: "Generation only, on supporting models",
	cfg_scale: "Generation only. Prompt adherence; some models ignore it",
	style_preset: 'Generation only. Venice style such as "Watercolor" or "Film Noir"',
	lora_strength: "Generation only, on models with LoRAs",
	style_references: "Generation only. Files whose style to follow, on supporting models",
	enable_web_search: "Generation only, on supporting models (extra charge)",
	hide_watermark: "Generation only",
	embed_exif_metadata: "Generation only. Store the prompt in the file",
	query:
		'Words that must all match the ID, name or features, e.g. "private", "gpt 2.5", "quality", "transparent", "styles", "web"',
} as const;

/** pi-ai's options for a request. images.ts checks them against the model before anything is sent. */
export function imagesOptions(
	{ aspect_ratio: aspectRatio, resolution: size, ...venice }: ImageToolOptions,
	format: ImageFormat,
	styleReferences: NonNullable<VeniceImageOptions["style_references"]>,
): ImagesOptions {
	return {
		metadata: {
			venice: { ...venice, format, ...(styleReferences.length ? { style_references: styleReferences } : {}) },
		},
		...(aspectRatio === undefined ? {} : { aspectRatio }),
		...(size === undefined ? {} : { size }),
	};
}

/** The model asked for, or the default generator; `listing` names the tool that lists them, for the errors. */
export function findImageModel(
	models: readonly VeniceImageModel[],
	requestedModel: string | undefined,
	hasImages: boolean,
	listing: string,
): VeniceImageModel {
	const requested = requestedModel?.trim();
	if (!requested && hasImages) throw new Error(`Editing needs a model; list them with ${listing} and operation "edit"`);
	const id = requested || DEFAULT_IMAGE_MODEL;
	const model = models.find((candidate) => candidate.id === id);
	if (model) return model;
	const needle = id.toLowerCase();
	const similar = models
		.filter((candidate) => {
			const lower = candidate.id.toLowerCase();
			return lower.includes(needle) || needle.includes(lower);
		})
		.slice(0, 8);
	const hint = similar.length
		? `Similar: ${similar.map((candidate) => candidate.id).join(", ")}`
		: `See ${listing}`;
	throw new Error(`Unknown Venice image model ${id}. ${hint}`);
}

export function imageOperation(model: VeniceImageModel): "generate" | "edit" {
	return model.venice?.operation ?? (model.input.includes("image") ? "edit" : "generate");
}

export function featureNames({ venice }: VeniceImageModel): string[] {
	const features = venice?.features;
	if (!features) return [];
	const names: string[] = [];
	if (features.qualities) names.push("quality");
	if (features.transparentBackground) names.push("transparent");
	if (features.styleReferences) names.push("styles");
	if (features.webSearch) names.push("web");
	return names;
}

export function matchImageModels(
	models: readonly VeniceImageModel[],
	{ operation, query = "" }: { operation?: "generate" | "edit"; query?: string },
): VeniceImageModel[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	return models.filter((model) => {
		if (operation && operation !== imageOperation(model)) return false;
		const text = `${model.id} ${model.name} ${featureNames(model).join(" ")}`.toLowerCase();
		return words.every((word) => text.includes(word));
	});
}

export function dollars(usd: number): string {
	return `$${Number(usd.toFixed(4))}`;
}

/** Per image; a range runs from the lowest quality to the default one. */
export function priceSummary({ venice }: VeniceImageModel): string {
	const { flat, byResolution, byQuality } = venice?.pricing ?? {};
	if (!byResolution) return flat === undefined ? "price unknown" : dollars(flat);
	return Object.entries(byResolution)
		.map(([tier, defaultUsd]) => {
			const qualityPrices = Object.values(byQuality?.[tier] ?? {});
			const minUsd = qualityPrices.length ? Math.min(...qualityPrices) : defaultUsd;
			const range = minUsd < defaultUsd ? `${dollars(minUsd)}-${dollars(defaultUsd)}` : dollars(defaultUsd);
			return `${tier} ${range}`;
		})
		.join(", ");
}
