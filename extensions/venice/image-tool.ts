/**
 * `venice_image` and `venice_image_models`: direct tools over the Venice image models in core/images.ts.
 *
 * Codemode's `models.generateImages()` reaches the same models but only accepts an aspect ratio and
 * a size, and reads input files through `read`, which may downscale them. These tools add Venice's
 * other request options, full-size inputs and a chosen output path. Requests still go through Pi's
 * model registry, so credentials, gateways, key rotation, validation and cost estimates are shared.
 *
 * Both are registered inactive (`defaultActive: false`); users opt in through `defaultTools`.
 */
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { type AssistantImages, type ImageContent, type ImagesOptions, StringEnum } from "@earendil-works/pi-ai";
import {
	detectSupportedImageMimeTypeFromFile,
	type ModelRegistry,
	type ToolDefinition,
	type ToolNamespace,
} from "@earendil-works/pi-coding-agent";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { renderAugmentCall } from "./augment.ts";
import {
	MAX_INPUT_IMAGE_BYTES,
	MAX_PIXEL_GRID_SIDE,
	MAX_STYLE_REFERENCE_BYTES,
	type VeniceImageModel,
	type VeniceImageOptions,
} from "../../core/images.ts";
import { cleanText, VENICE_PROVIDER_ID } from "../../core/wire.ts";

export const VENICE_IMAGE_TOOL_NAME = "venice_image";
export const VENICE_IMAGE_MODELS_TOOL_NAME = "venice_image_models";

/** Venice's own default generator: private, fast and the cheapest. */
export const DEFAULT_IMAGE_MODEL = "z-image-turbo";

/** Show full constraints instead of one line per model once a lookup is this narrow. */
const DETAILED_MODELS = 5;
const MAX_CALL_PROMPT_LENGTH = 120;

const FORMAT_EXTENSIONS = { webp: ".webp", png: ".png", jpeg: ".jpg" } as const;
type Format = keyof typeof FORMAT_EXTENSIONS;

const EXTENSION_FORMATS: Record<string, Format> = {
	".webp": "webp",
	".png": "png",
	".jpg": "jpeg",
	".jpeg": "jpeg",
};

const MIME_FORMATS: Record<string, Format> = {
	"image/webp": "webp",
	"image/png": "png",
	"image/jpeg": "jpeg",
};

const VENICE_IMAGES_NAMESPACE: ToolNamespace = {
	name: "venice_images",
	description: "Venice AI image generation and editing (each venice_image call is billed)",
};

/** `StringEnum` loses the literal types when inferred through `Type.Object`. */
function choice<const T extends string>(values: readonly T[], options?: { description: string }) {
	return Type.Unsafe<T>(StringEnum(values, options));
}

export const veniceImageParamsSchema = Type.Object({
	// Core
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

	// Shared (generation and edits)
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

	// Generation only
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
	let info;
	try {
		info = await stat(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Image not found: ${file}`);
		throw new Error(`Cannot read image ${file}: ${errorMessage(error)}`);
	}
	if (!info.isFile()) throw new Error(`Not a file: ${file}`);
	if (info.size >= maxBytes) throw new Error(`${file} must be under ${maxBytes / 1024 / 1024} MB`);
	const mimeType = await detectSupportedImageMimeTypeFromFile(file);
	if (!mimeType) throw new Error(`${file} is not a PNG, JPEG, WebP or GIF image`);
	return { type: "image", mimeType, data: (await readFile(file)).toString("base64") };
}

function formatOf(path: string): Format | undefined {
	return EXTENSION_FORMATS[extname(path).toLowerCase()];
}

function numbered(path: string, index: number): string {
	const extension = extname(path);
	return join(dirname(path), `${basename(path, extension)}-${index + 1}${extension}`);
}

/** Verify the nearest existing ancestor is a writable directory, without creating anything. */
async function assertWritableAncestor(dir: string): Promise<void> {
	let current = dir;
	for (;;) {
		try {
			const info = await stat(current);
			if (!info.isDirectory()) throw new Error(`${current} is not a directory`);
			await access(current, constants.W_OK);
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = dirname(current);
			if (parent === current) throw error;
			current = parent;
		}
	}
}

/** Settle every output problem that can be foreseen before paying, without mutating the filesystem. */
async function planOutput(
	outputPath: string | undefined,
	explicitFormat: Format | undefined,
	variants: number | undefined,
	cwd: string,
): Promise<{ format: Format; paths?: string[] }> {
	if (outputPath === undefined) return { format: explicitFormat ?? "webp" };
	const path = resolvePath(outputPath, cwd);
	const format = formatOf(path);
	if (!format) throw new Error("output_path must end in .webp, .png, .jpg or .jpeg");
	if (explicitFormat && explicitFormat !== format) {
		throw new Error(`output_path ends in ${extname(path)} but format is ${explicitFormat}`);
	}
	await assertWritableAncestor(dirname(path));
	const count = variants ?? 1;
	const paths = count > 1 ? Array.from({ length: count }, (_, index) => numbered(path, index)) : [path];
	for (const candidate of paths) {
		try {
			await lstat(candidate);
			throw new Error(`${candidate} already exists; choose another output_path`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return { format, paths };
}

/** The image is already paid for: create parent dirs on demand, fall back to a temp file, and never throw. */
async function saveImage(
	image: ImageContent,
	targetPath: string | undefined,
	getTempDir: () => Promise<string>,
	index: number,
	total: number,
): Promise<{ path?: string; notices: string[] }> {
	const bytes = Buffer.from(image.data, "base64");
	const actual = MIME_FORMATS[image.mimeType];
	const notices: string[] = [];
	if (targetPath) {
		try {
			await mkdir(dirname(targetPath), { recursive: true });
			await writeFile(targetPath, bytes, { flag: "wx" });
			if (formatOf(targetPath) !== (actual ?? image.mimeType)) {
				notices.push(`${targetPath} contains ${actual ?? image.mimeType} data, which Venice returned instead.`);
			}
			return { path: targetPath, notices };
		} catch (error) {
			notices.push(`Could not save to ${targetPath}: ${errorMessage(error)}`);
		}
	}
	try {
		const dir = await getTempDir();
		const suffix = total > 1 ? `-${index + 1}` : "";
		const file = join(dir, `image${suffix}${actual ? FORMAT_EXTENSIONS[actual] : ""}`);
		await writeFile(file, bytes);
		return { path: file, notices };
	} catch (error) {
		notices.push(`Could not save a temp file: ${errorMessage(error)}`);
		return { notices };
	}
}

// =============================================================================
// venice_image
// =============================================================================

function findModel(registry: ModelRegistry, requestedModel: string | undefined, hasImages: boolean): VeniceImageModel {
	const requested = requestedModel?.trim();
	if (!requested && hasImages) {
		throw new Error(`Editing needs a model; list them with ${VENICE_IMAGE_MODELS_TOOL_NAME} and operation "edit"`);
	}
	const id = requested || DEFAULT_IMAGE_MODEL;
	const models = imageModels(registry);
	const model = models.find((candidate) => candidate.id === id);
	if (model) return model;
	if (!models.length) throw new Error("No Venice image models are cached; run /venice-refresh-models");
	const needle = id.toLowerCase();
	const similar = models
		.filter((candidate) => {
			const lower = candidate.id.toLowerCase();
			return lower.includes(needle) || needle.includes(lower);
		})
		.slice(0, 8);
	const hint = similar.length
		? `Similar: ${similar.map((candidate) => candidate.id).join(", ")}`
		: `See ${VENICE_IMAGE_MODELS_TOOL_NAME}`;
	throw new Error(`Unknown Venice image model ${id}. ${hint}`);
}

async function loadStyleReferences(
	references: NonNullable<VeniceImageInput["style_references"]>,
	cwd: string,
): Promise<NonNullable<VeniceImageOptions["style_references"]>> {
	return Promise.all(
		references.map(async ({ path, strength }) => {
			const { mimeType, data } = await loadImage(path, cwd, MAX_STYLE_REFERENCE_BYTES);
			return { image: `data:${mimeType};base64,${data}`, ...(strength === undefined ? {} : { strength }) };
		}),
	);
}

async function formatImageResult(
	model: VeniceImageModel,
	result: AssistantImages,
	paths: string[] | undefined,
	tempRoot: string,
	details: VeniceImageDetails,
) {
	const images = result.output.filter((block) => block.type === "image");
	const notices = result.output.flatMap((block) => (block.type === "text" ? [block.text] : []));
	const structuredImages: VeniceImageOutput["images"] = [];
	const content: (ImageContent | { type: "text"; text: string })[] = [];

	let tempDirPromise: Promise<string> | undefined;
	const getTempDir = () => (tempDirPromise ??= mkdtemp(join(tempRoot, "pi-venice-image-")));

	for (const [index, image] of images.entries()) {
		const saved = await saveImage(image, paths?.[index], getTempDir, index, images.length);
		notices.push(...saved.notices);
		const dimensions = getImageDimensions(image.data, image.mimeType);
		structuredImages.push({
			...(saved.path ? { path: saved.path } : {}),
			mime_type: image.mimeType,
			...(dimensions ? { width: dimensions.widthPx, height: dimensions.heightPx } : {}),
		});
		const location = saved.path ? `Saved to ${saved.path}` : "Not saved";
		const meta = dimensions ? `${image.mimeType}, ${dimensions.widthPx}x${dimensions.heightPx}` : image.mimeType;
		content.push({ type: "text", text: `${location} (${meta})` }, image);
	}

	const cost = result.usage?.cost.total;
	const structuredContent: VeniceImageOutput = {
		model: model.id,
		images: structuredImages,
		notices,
		...(cost !== undefined ? { estimated_cost_usd: cost } : {}),
	};
	content.push({
		type: "text",
		text: [`Model: ${model.id}. Estimated cost: ${cost === undefined ? "unknown" : dollars(cost)}.`, ...notices].join("\n"),
	});
	details.paths = structuredImages.flatMap(({ path }) => (path ? [path] : []));
	return { content, structuredContent, details, ...(result.usage ? { usage: result.usage } : {}) };
}

function truncateCallPrompt(prompt: string): string {
	const cleaned = cleanText(prompt).replace(/\s+/g, " ").trim();
	const chars = Array.from(cleaned);
	if (chars.length <= MAX_CALL_PROMPT_LENGTH) return cleaned;
	return `${chars.slice(0, MAX_CALL_PROMPT_LENGTH - 3).join("")}...`;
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
			const {
				prompt,
				model: requestedModel,
				images: imagePaths = [],
				output_path: outputPath,
				format: requestedFormat,
				aspect_ratio: aspectRatio,
				resolution: size,
				style_references: styleRefs = [],
				...veniceRest
			} = params;
			if (!prompt.trim()) throw new Error("A text prompt is required");

			const model = findModel(ctx.modelRegistry, requestedModel, imagePaths.length > 0);
			const { format, paths } = await planOutput(outputPath, requestedFormat, veniceRest.variants, ctx.cwd);
			const inputImages = await Promise.all(imagePaths.map((path) => loadImage(path, ctx.cwd, MAX_INPUT_IMAGE_BYTES)));
			const styleReferences = await loadStyleReferences(styleRefs, ctx.cwd);

			const venice: VeniceImageOptions = {
				...veniceRest,
				format,
				...(styleReferences.length ? { style_references: styleReferences } : {}),
			};
			const options: ImagesOptions = {
				signal,
				metadata: { venice },
				...(aspectRatio === undefined ? {} : { aspectRatio }),
				...(size === undefined ? {} : { size }),
			};

			onUpdate?.({
				content: [{ type: "text", text: `${inputImages.length ? "Editing" : "Generating"} with ${model.id}...` }],
				details: { model: model.id },
			});
			const result = await ctx.modelRegistry.generateImages(
				model,
				{ input: [...inputImages, { type: "text", text: prompt }] },
				options,
			);
			const details: VeniceImageDetails = {
				model: model.id,
				...(result.responseId ? { responseId: result.responseId } : {}),
			};
			if (result.stopReason !== "stop") {
				// Return instead of throwing: a rejected request can still be billed.
				return {
					content: [{ type: "text", text: result.errorMessage ?? "Venice image failed" }],
					details,
					isError: true,
					...(result.usage ? { usage: result.usage } : {}),
				};
			}
			return formatImageResult(model, result, paths, tempRoot, details);
		},

		renderCall(args, theme, context) {
			if (typeof args?.prompt !== "string" || !args.prompt.trim()) {
				return renderAugmentCall(VENICE_IMAGE_TOOL_NAME, undefined, theme, context);
			}
			const hasImages = Array.isArray(args.images) && args.images.length > 0;
			const model =
				typeof args.model === "string" && args.model.trim()
					? args.model.trim()
					: hasImages
						? ""
						: DEFAULT_IMAGE_MODEL;
			const meta = [
				model,
				typeof args.resolution === "string" ? args.resolution : "",
				typeof args.quality === "string" ? args.quality : "",
				typeof args.variants === "number" && args.variants > 1 ? `x${args.variants}` : "",
			].filter(Boolean);
			const preview = truncateCallPrompt(args.prompt);
			const target = meta.length ? `${preview} (${meta.join(", ")})` : preview;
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
	if (!features) return [];
	const names: string[] = [];
	if (features.qualities) names.push("quality");
	if (features.transparentBackground) names.push("transparent");
	if (features.styleReferences) names.push("styles");
	if (features.webSearch) names.push("web");
	return names;
}

function priceSummary({ venice }: VeniceImageModel): string {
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

function summaryLine(model: VeniceImageModel): string {
	return [model.id, model.name, priceSummary(model), featureNames(model).join(" ")].filter(Boolean).join(" | ");
}

function formatQualityPrices(prices: Record<string, number>): string {
	return Object.entries(prices)
		.map(([quality, usd]) => `${quality} ${dollars(usd)}`)
		.join(", ");
}

function detailLines(model: VeniceImageModel): string[] {
	const info = model.venice;
	if (!info) return [];
	const { features, pricing } = info;
	const lines: string[] = [];
	if (info.aspectRatios) {
		lines.push(`aspect_ratio: ${info.aspectRatios.join(", ")}`);
	} else if (info.widthHeightDivisor) {
		lines.push(`any aspect_ratio, or width/height up to ${MAX_PIXEL_GRID_SIDE} in multiples of ${info.widthHeightDivisor}`);
	}
	if (info.singleImageAspectRatio === false) lines.push("aspect_ratio only with several images");
	if (info.resolutions?.length) {
		lines.push(`resolution: ${info.resolutions.join(", ")} (default ${info.defaultResolution ?? "unknown"})`);
	}
	if (features?.qualities) {
		lines.push(`quality: ${features.qualities.join(", ")} (default ${info.defaultQuality ?? "unknown"})`);
		for (const [tier, prices] of Object.entries(pricing.byQuality ?? {})) {
			lines.push(`${tier} price: ${formatQualityPrices(prices)}`);
		}
	}
	if (features?.maxSteps) lines.push(`steps: up to ${features.maxSteps}`);
	if (features?.styleReferences) {
		const strengthNote = features.styleReferences.strength ? "" : ", no strength";
		lines.push(`style_references: up to ${features.styleReferences.max}${strengthNote}`);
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
			const parts = [args?.operation, args?.query].filter(
				(part): part is string => typeof part === "string" && part.trim().length > 0,
			);
			return renderAugmentCall(VENICE_IMAGE_MODELS_TOOL_NAME, parts.join(" ") || "all", theme, context);
		},
	};
}
