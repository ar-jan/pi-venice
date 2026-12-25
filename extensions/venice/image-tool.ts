/**
 * `venice_image` and `venice_image_models`: direct tools over the Venice image models in images.ts.
 *
 * Codemode's `models.generateImages()` reaches the same models but only accepts an aspect ratio and
 * a size, and reads input files through `read`, which may downscale them. These tools add Venice's
 * other request options, full-size inputs and a chosen output path. Requests still go through Pi's
 * model registry, so credentials, gateways, key rotation, validation and cost estimates are shared.
 *
 * Both are registered inactive (`defaultActive: false`); users opt in through `defaultTools`.
 */
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { type ImageContent, type ImagesOptions, StringEnum } from "@earendil-works/pi-ai";
import {
	detectSupportedImageMimeTypeFromFile,
	type ModelRegistry,
	type ToolDefinition,
	type ToolNamespace,
} from "@earendil-works/pi-coding-agent";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { renderAugmentCall } from "./augment.ts";
import type { VeniceImageModel, VeniceImageOptions } from "./images.ts";
import { VENICE_PROVIDER_ID } from "./wire.ts";

export const VENICE_IMAGE_TOOL_NAME = "venice_image";
export const VENICE_IMAGE_MODELS_TOOL_NAME = "venice_image_models";

/** Venice's own default generator: private, fast and the cheapest. */
export const DEFAULT_IMAGE_MODEL = "z-image-turbo";

const MAX_INPUT_BYTES = 25 * 1024 * 1024;
const MAX_STYLE_REFERENCE_BYTES = 8 * 1024 * 1024;
/** Show full constraints instead of one line per model once a lookup is this narrow. */
const DETAILED_MODELS = 5;

const EXTENSIONS = { webp: ".webp", png: ".png", jpeg: ".jpg" } as const;
type Format = keyof typeof EXTENSIONS;

const VENICE_IMAGES_NAMESPACE: ToolNamespace = {
	name: "venice_images",
	description: "Venice AI image generation and editing (each venice_image call is billed)",
};

/** `StringEnum` loses the literal types when inferred through `Type.Object`. */
function choice<const T extends string>(values: readonly T[], options?: { description: string }) {
	return Type.Unsafe<T>(StringEnum(values, options));
}

export const veniceImageParamsSchema = Type.Object({
	prompt: Type.String({ minLength: 1, description: "What to generate, or how to change the input images" }),
	model: Type.Optional(
		Type.String({ description: `Model ID from ${VENICE_IMAGE_MODELS_TOOL_NAME}. Default: ${DEFAULT_IMAGE_MODEL}; required with images` }),
	),
	images: Type.Optional(
		Type.Array(Type.String(), { description: "Files to edit with an edit model. The first is the base, the rest are references" }),
	),
	output_path: Type.Optional(
		Type.String({ description: "New .webp, .png or .jpg file; never overwritten. Variants get -1, -2, ... Default: a temp file" }),
	),
	format: Type.Optional(choice(["webp", "png", "jpeg"], { description: "Default: from output_path, else webp" })),
	aspect_ratio: Type.Optional(Type.String({ description: 'For example "16:9"' })),
	resolution: Type.Optional(Type.String({ description: 'Tier such as "1K", "2K" or "4K", if the model has tiers' })),
	quality: Type.Optional(
		choice(["low", "medium", "high"], { description: "Models with this option default to an expensive level; lower is much cheaper" }),
	),
	transparent_background: Type.Optional(Type.Boolean({ description: "png or webp only, on supporting models" })),
	enhance_prompt: Type.Optional(Type.Boolean({ description: "Let Venice rewrite the prompt first (extra charge)" })),
	disable_prompt_optimization_thinking: Type.Optional(Type.Boolean({ description: "Faster, on models that think first" })),
	safe_mode: Type.Optional(Type.Boolean({ description: "Blur adult content. Default: the API key's setting" })),
	width: Type.Optional(Type.Integer({ minimum: 1, maximum: 4096, description: "Generation only. Prefer aspect_ratio" })),
	height: Type.Optional(Type.Integer({ minimum: 1, maximum: 4096, description: "Generation only" })),
	variants: Type.Optional(Type.Integer({ minimum: 1, maximum: 4, description: "Generation only. Images to make, each charged" })),
	negative_prompt: Type.Optional(Type.String({ maxLength: 7500, description: "Generation only. What to avoid" })),
	seed: Type.Optional(Type.Integer({ minimum: -999_999_999, maximum: 999_999_999, description: "Generation only" })),
	steps: Type.Optional(Type.Integer({ minimum: 1, description: "Generation only, on supporting models" })),
	cfg_scale: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, maximum: 20, description: "Generation only. Prompt adherence; some models ignore it" }),
	),
	style_preset: Type.Optional(Type.String({ description: 'Generation only. Venice style such as "Watercolor" or "Film Noir"' })),
	lora_strength: Type.Optional(Type.Integer({ minimum: 0, maximum: 100, description: "Generation only, on models with LoRAs" })),
	style_references: Type.Optional(
		Type.Array(
			Type.Object({
				path: Type.String(),
				strength: Type.Optional(Type.Number({ minimum: 0.1, maximum: 1 })),
			}),
			{ description: "Generation only. Files whose style to follow, on supporting models" },
		),
	),
	enable_web_search: Type.Optional(Type.Boolean({ description: "Generation only, on supporting models (extra charge)" })),
	hide_watermark: Type.Optional(Type.Boolean({ description: "Generation only" })),
	embed_exif_metadata: Type.Optional(Type.Boolean({ description: "Generation only. Store the prompt in the file" })),
});

export const veniceImageOutputSchema = Type.Object({
	model: Type.String(),
	images: Type.Array(
		Type.Object({
			path: Type.Optional(Type.String({ description: "Absent if the file could not be saved" })),
			mime_type: Type.String(),
			width: Type.Optional(Type.Integer()),
			height: Type.Optional(Type.Integer()),
		}),
	),
	notices: Type.Array(Type.String()),
	estimated_cost_usd: Type.Optional(Type.Number({ description: "Catalog estimate, not a billing receipt" })),
});

export type VeniceImageInput = Static<typeof veniceImageParamsSchema>;
type VeniceImageOutput = Static<typeof veniceImageOutputSchema>;

export interface VeniceImageDetails {
	model: string;
	paths?: string[];
	responseId?: string;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function dollars(usd: number): string {
	return `$${Number(usd.toFixed(4))}`;
}

function imageModels(registry: ModelRegistry): VeniceImageModel[] {
	return registry.getModelsOfType("image", VENICE_PROVIDER_ID) as VeniceImageModel[];
}

// =============================================================================
// Files
// =============================================================================

/** Accept the `@file` and `~` forms models copy from prompts, as Pi's file tools do. */
function resolvePath(path: string, cwd: string): string {
	const plain = path.trim().replace(/^@/, "");
	if (!plain) throw new Error("Empty file path");
	return resolve(cwd, plain === "~" || plain.startsWith("~/") ? join(homedir(), plain.slice(1)) : plain);
}

async function loadImage(path: string, cwd: string, maxBytes: number): Promise<ImageContent> {
	const file = resolvePath(path, cwd);
	const info = await stat(file).catch(() => undefined);
	if (!info?.isFile()) throw new Error(`Image not found: ${file}`);
	if (info.size >= maxBytes) throw new Error(`${file} must be under ${maxBytes / 1024 / 1024} MB`);
	const mimeType = await detectSupportedImageMimeTypeFromFile(file);
	if (!mimeType) throw new Error(`${file} is not a PNG, JPEG, WebP or GIF image`);
	return { type: "image", mimeType, data: (await readFile(file)).toString("base64") };
}

function formatOf(path: string): Format | undefined {
	const extension = extname(path).toLowerCase();
	if (extension === ".jpeg") return "jpeg";
	return (Object.keys(EXTENSIONS) as Format[]).find((format) => EXTENSIONS[format] === extension);
}

function numbered(path: string, index: number): string {
	const extension = extname(path);
	return join(dirname(path), `${basename(path, extension)}-${index + 1}${extension}`);
}

/** Settle every output problem that can be foreseen before paying for the image. */
async function planOutput(params: VeniceImageInput, cwd: string): Promise<{ format: Format; paths?: string[] }> {
	if (params.output_path === undefined) return { format: params.format ?? "webp" };
	const path = resolvePath(params.output_path, cwd);
	const format = formatOf(path);
	if (!format) throw new Error("output_path must end in .webp, .png, .jpg or .jpeg");
	if (params.format && params.format !== format) throw new Error(`output_path ends in ${extname(path)} but format is ${params.format}`);
	const count = params.variants ?? 1;
	const paths = count > 1 ? Array.from({ length: count }, (_, index) => numbered(path, index)) : [path];
	for (const candidate of paths) {
		const exists = await access(candidate).then(() => true, () => false);
		if (exists) throw new Error(`${candidate} already exists; choose another output_path`);
	}
	await mkdir(dirname(path), { recursive: true });
	await access(dirname(path), constants.W_OK);
	return { format, paths };
}

/** The image is already paid for: fall back to a temp file, and never throw. */
async function saveImage(
	image: ImageContent,
	path: string | undefined,
	tempRoot: string,
	notices: string[],
): Promise<string | undefined> {
	const bytes = Buffer.from(image.data, "base64");
	if (path) {
		try {
			await writeFile(path, bytes, { flag: "wx" });
			const actual = image.mimeType.replace("image/", "");
			if (formatOf(path) !== actual) notices.push(`${path} contains ${actual} data, which Venice returned instead.`);
			return path;
		} catch (error) {
			notices.push(`Could not save to ${path}: ${errorMessage(error)}`);
		}
	}
	try {
		const dir = await mkdtemp(join(tempRoot, "pi-venice-image-"));
		const file = join(dir, `image${EXTENSIONS[image.mimeType.replace("image/", "") as Format] ?? ""}`);
		await writeFile(file, bytes);
		return file;
	} catch (error) {
		notices.push(`Could not save a temp file: ${errorMessage(error)}`);
		return undefined;
	}
}

// =============================================================================
// venice_image
// =============================================================================

function findModel(registry: ModelRegistry, params: VeniceImageInput): VeniceImageModel {
	if (!params.model && params.images?.length) {
		throw new Error(`Editing needs a model; list them with ${VENICE_IMAGE_MODELS_TOOL_NAME} and operation "edit"`);
	}
	const id = params.model?.trim() || DEFAULT_IMAGE_MODEL;
	const models = imageModels(registry);
	const model = models.find((candidate) => candidate.id === id);
	if (model) return model;
	if (!models.length) throw new Error("No Venice image models are cached; run /venice-refresh-models");
	const similar = models.filter((candidate) => candidate.id.includes(id) || id.includes(candidate.id)).slice(0, 8);
	const hint = similar.length ? `Similar: ${similar.map((candidate) => candidate.id).join(", ")}` : `See ${VENICE_IMAGE_MODELS_TOOL_NAME}`;
	throw new Error(`Unknown Venice image model ${id}. ${hint}`);
}

export function createVeniceImageTool(
	{ tempRoot = tmpdir() }: { tempRoot?: string } = {},
): ToolDefinition<typeof veniceImageParamsSchema, VeniceImageDetails> {
	return {
		name: VENICE_IMAGE_TOOL_NAME,
		label: "Venice Image",
		defaultActive: false,
		namespace: VENICE_IMAGES_NAMESPACE,
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		description:
			"Generate or edit an image with Venice AI, save it to a file and show it. Every call is billed, " +
			"from about $0.01 to $1 per image depending on model, resolution and quality. The prompt and " +
			"input images are sent to Venice. Options a model does not support are rejected before any charge " +
			"where the catalog says so.",
		promptSnippet: "Generate or edit images via Venice AI (billed)",
		promptGuidelines: [
			`Use ${VENICE_IMAGE_MODELS_TOOL_NAME} (free) to choose a model for ${VENICE_IMAGE_TOOL_NAME} when editing, when the user cares about style or quality, or before setting resolution or quality. Do not repeat a failed or timed-out ${VENICE_IMAGE_TOOL_NAME} call without telling the user: it may have been charged.`,
		],
		parameters: veniceImageParamsSchema,
		outputSchema: veniceImageOutputSchema,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const model = findModel(ctx.modelRegistry, params);
			const {
				prompt, model: _model, images: inputs = [], output_path: _path, format: _format,
				aspect_ratio: aspectRatio, resolution: size, style_references: references, ...rest
			} = params;
			// Load inputs first so that a missing file does not leave an empty output directory behind.
			const input = await Promise.all(inputs.map((path) => loadImage(path, ctx.cwd, MAX_INPUT_BYTES)));
			const styles = await Promise.all((references ?? []).map(async ({ path, strength }) => {
				const { mimeType, data } = await loadImage(path, ctx.cwd, MAX_STYLE_REFERENCE_BYTES);
				return { image: `data:${mimeType};base64,${data}`, ...(strength === undefined ? {} : { strength }) };
			}));
			const { format, paths } = await planOutput(params, ctx.cwd);
			const venice: VeniceImageOptions = { ...rest, format, ...(styles.length ? { style_references: styles } : {}) };
			const options: ImagesOptions = {
				signal,
				metadata: { venice },
				...(aspectRatio === undefined ? {} : { aspectRatio }),
				...(size === undefined ? {} : { size }),
			};

			onUpdate?.({
				content: [{ type: "text", text: `${input.length ? "Editing" : "Generating"} with ${model.id}...` }],
				details: { model: model.id },
			});
			const result = await ctx.modelRegistry.generateImages(model, { input: [...input, { type: "text", text: prompt }] }, options);
			const details: VeniceImageDetails = {
				model: model.id,
				...(result.responseId ? { responseId: result.responseId } : {}),
			};
			const usage = result.usage ? { usage: result.usage } : {};
			if (result.stopReason !== "stop") {
				// Return instead of throwing: a rejected request can still be billed.
				return { content: [{ type: "text", text: result.errorMessage ?? "Venice image failed" }], details, isError: true, ...usage };
			}

			const images = result.output.filter((block) => block.type === "image");
			const notices = result.output.flatMap((block) => (block.type === "text" ? [block.text] : []));
			const structuredContent: VeniceImageOutput = { model: model.id, images: [], notices };
			const content: (ImageContent | { type: "text"; text: string })[] = [];
			for (const [index, image] of images.entries()) {
				const path = await saveImage(image, paths?.[index], tempRoot, notices);
				const dimensions = getImageDimensions(image.data, image.mimeType);
				structuredContent.images.push({
					...(path ? { path } : {}),
					mime_type: image.mimeType,
					...(dimensions ? { width: dimensions.widthPx, height: dimensions.heightPx } : {}),
				});
				const shape = dimensions ? `, ${dimensions.widthPx}x${dimensions.heightPx}` : "";
				content.push({ type: "text", text: `${path ? `Saved to ${path}` : "Not saved"} (${image.mimeType}${shape})` }, image);
			}
			const cost = result.usage?.cost.total;
			if (cost !== undefined) structuredContent.estimated_cost_usd = cost;
			content.push({
				type: "text",
				text: [`Model: ${model.id}. Estimated cost: ${cost === undefined ? "unknown" : dollars(cost)}.`, ...notices].join("\n"),
			});
			details.paths = structuredContent.images.flatMap(({ path }) => (path ? [path] : []));
			return { content, structuredContent, details, ...usage };
		},

		renderCall(args, theme, context) {
			const model = args?.model || (args?.images?.length ? "" : DEFAULT_IMAGE_MODEL);
			const extras = [model, args?.resolution, args?.quality, args?.variants && args.variants > 1 ? `x${args.variants}` : ""];
			const target = args?.prompt ? `${args.prompt} (${extras.filter(Boolean).join(", ")})` : undefined;
			return renderAugmentCall(VENICE_IMAGE_TOOL_NAME, target, theme, context);
		},
	};
}

// =============================================================================
// venice_image_models
// =============================================================================

export const veniceImageModelsParamsSchema = Type.Object({
	operation: Type.Optional(choice(["generate", "edit"])),
	query: Type.Optional(
		Type.String({ description: 'Words that must all match the ID, name or features, e.g. "private", "gpt 2.5", "quality", "transparent", "styles", "web"' }),
	),
});

export const veniceImageModelsOutputSchema = Type.Object({
	models: Type.Array(
		Type.Object({
			id: Type.String(),
			name: Type.String(),
			max_input_images: Type.Optional(Type.Integer()),
			venice: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Operation, sizes, features and USD prices" })),
		}),
	),
});

function featureNames({ venice }: VeniceImageModel): string[] {
	const features = venice?.features;
	return [
		...(features?.qualities ? ["quality"] : []),
		...(features?.transparentBackground ? ["transparent"] : []),
		...(features?.styleReferences ? ["styles"] : []),
		...(features?.webSearch ? ["web"] : []),
	];
}

function priceSummary({ venice }: VeniceImageModel): string {
	const { flat, byResolution, byQuality } = venice?.pricing ?? {};
	if (!byResolution) return flat === undefined ? "price unknown" : dollars(flat);
	return Object.entries(byResolution).map(([tier, usd]) => {
		const all = Object.values(byQuality?.[tier] ?? {});
		const low = Math.min(...all);
		return `${tier} ${all.length && low < usd ? `${dollars(low)}-` : ""}${dollars(usd)}`;
	}).join(", ");
}

function summaryLine(model: VeniceImageModel): string {
	return [model.id, model.name, priceSummary(model), featureNames(model).join(" ")].filter(Boolean).join(" | ");
}

function detailLines(model: VeniceImageModel): string[] {
	const info = model.venice;
	if (!info) return [];
	const { features, pricing } = info;
	const lines: string[] = [];
	if (info.aspectRatios) lines.push(`aspect_ratio: ${info.aspectRatios.join(", ")}`);
	else if (info.widthHeightDivisor) lines.push(`any aspect_ratio, or width/height up to 1280 in multiples of ${info.widthHeightDivisor}`);
	if (info.singleImageAspectRatio === false) lines.push("aspect_ratio only with several images");
	if (info.resolutions?.length) lines.push(`resolution: ${info.resolutions.join(", ")} (default ${info.defaultResolution ?? "unknown"})`);
	if (features?.qualities) {
		lines.push(`quality: ${features.qualities.join(", ")} (default ${info.defaultQuality ?? "unknown"})`);
		for (const [tier, prices] of Object.entries(pricing.byQuality ?? {})) {
			lines.push(`${tier} price: ${Object.entries(prices).map(([quality, usd]) => `${quality} ${dollars(usd)}`).join(", ")}`);
		}
	}
	if (features?.maxSteps) lines.push(`steps: up to ${features.maxSteps}`);
	if (features?.styleReferences) {
		lines.push(`style_references: up to ${features.styleReferences.max}${features.styleReferences.strength ? "" : ", no strength"}`);
	}
	const inputs = model.inputLimits?.images?.maxPerRequest;
	if (inputs) lines.push(`images: up to ${inputs}`);
	if (pricing.inputImages) {
		lines.push(`each input image beyond ${pricing.inputImages.included}: ${dollars(pricing.inputImages.additional)}`);
	}
	if (info.maxPromptLength) lines.push(`prompt: up to ${info.maxPromptLength} characters`);
	return lines.map((line) => `  ${line}`);
}

export function createVeniceImageModelsTool(): ToolDefinition<typeof veniceImageModelsParamsSchema, { count: number }> {
	return {
		name: VENICE_IMAGE_MODELS_TOOL_NAME,
		label: "Venice Image Models",
		defaultActive: false,
		namespace: VENICE_IMAGES_NAMESPACE,
		annotations: { readOnlyHint: true, openWorldHint: false },
		description:
			`List Venice image models from the local catalog with USD prices per image. Free. A price range runs ` +
			`from the lowest quality to the default. When ${DETAILED_MODELS} or fewer match, also shows ratios, ` +
			`limits and the price of each quality.`,
		promptSnippet: "List Venice image models, prices and options (free)",
		parameters: veniceImageModelsParamsSchema,
		outputSchema: veniceImageModelsOutputSchema,

		async execute(_toolCallId, { operation, query }, _signal, _onUpdate, ctx) {
			const all = imageModels(ctx.modelRegistry);
			if (!all.length) throw new Error("No Venice image models are cached; run /venice-refresh-models");
			const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
			const matches = all.filter((model) => {
				const actual = model.venice?.operation ?? (model.input.includes("image") ? "edit" : "generate");
				if (operation && operation !== actual) return false;
				const text = `${model.id} ${model.name} ${featureNames(model).join(" ")}`.toLowerCase();
				return words.every((word) => text.includes(word));
			});
			const detailed = matches.length <= DETAILED_MODELS;
			const lines = matches.flatMap((model) => [summaryLine(model), ...(detailed ? detailLines(model) : [])]);
			return {
				content: [{ type: "text", text: lines.join("\n") || `None of the ${all.length} Venice image models match.` }],
				structuredContent: {
					models: matches.map((model) => {
						const inputs = model.inputLimits?.images?.maxPerRequest;
						return {
							id: model.id,
							name: model.name,
							...(inputs ? { max_input_images: inputs } : {}),
							...(model.venice ? { venice: { ...model.venice } } : {}),
						};
					}),
				},
				details: { count: matches.length },
			};
		},

		renderCall(args, theme, context) {
			const target = [args?.operation, args?.query].filter(Boolean).join(" ") || "all";
			return renderAugmentCall(VENICE_IMAGE_MODELS_TOOL_NAME, target, theme, context);
		},
	};
}
