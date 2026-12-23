/** The three native Venice endpoints have different, strict JSON schemas. */
import type { ImageContent, ImagesContext, ImagesOptions, Usage } from "@earendil-works/pi-ai";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { EDIT_API, GENERATE_API, type VeniceImageModel } from "./image-model.ts";
import { emptyUsage } from "./usage.ts";

export const MULTI_EDIT_MAX_BYTES = 32 * 1024 * 1024;

function inputImage({ data, mimeType }: ImageContent): string {
	if (!data || !/^image\/(png|jpeg|webp|gif)$/.test(mimeType) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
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
	if (aspectRatio === "auto") {
		if (count > 0) return fields; // Infer the ratio from the first edit input.
		// Some generators (flux-2-max) explicitly support auto, even without a reference image.
		if (info?.aspectRatios?.includes("auto")) return { ...fields, aspect_ratio: "auto" };
	}
	if (count === 1 && info?.singleImageAspectRatio === false) {
		throw new Error(`${model.id} does not support aspectRatio for a single image`);
	}
	// An invalid ratio can silently buy a default-shaped image instead of failing.
	if (info?.aspectRatios && !info.aspectRatios.includes(aspectRatio)) {
		throw new Error(`${model.id} supports aspectRatio ${info.aspectRatios.join(", ")}, not ${aspectRatio}`);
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

export function buildImageRequest(model: VeniceImageModel, context: ImagesContext, options: ImagesOptions = {}) {
	const prompt = context.input.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n\n").trim();
	const inputs = context.input.filter((block) => block.type === "image");
	if (!prompt) throw new Error("A text prompt is required");
	const limit = model.venice?.maxPromptLength;
	if (limit && Array.from(prompt).length > limit) throw new Error(`${model.id} accepts at most ${limit} prompt characters`);
	const shapeFields = shape(model, inputs.length, options);
	if (model.api === GENERATE_API) {
		if (inputs.length) throw new Error(`${model.id} generates from text only; choose an edit model for images`);
		return {
			path: "image/generate",
			body: { model: model.id, prompt, format: "webp", return_binary: true, ...shapeFields },
		};
	}
	if (model.api !== EDIT_API) throw new Error(`Unknown Venice image API: ${model.api}`);
	if (!inputs.length) throw new Error(`${model.id} requires an input image`);
	const max = model.inputLimits?.images?.maxPerRequest;
	if (max && inputs.length > max) throw new Error(`${model.id} accepts at most ${max} input images`);
	const edit = { prompt, output_format: "webp", ...shapeFields };
	if (inputs.length === 1) {
		return { path: "image/edit", body: { model: model.id, image: inputImage(inputs[0]), ...edit } };
	}
	// Don't build a potentially huge body from many inputs only to reject it after JSON encoding.
	if (inputs.reduce((bytes, image) => bytes + image.data.length, 0) >= MULTI_EDIT_MAX_BYTES) {
		throw new Error("Multi-edit requests must be under 32 MiB, including base64 data");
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
