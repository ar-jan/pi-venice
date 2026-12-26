/**
 * Venice's image tools, behind code mode. Pi Roam's `generate_images` takes only an aspect ratio and a size, and lists
 * no prices; these add Venice's other options, input files, an output path, and the catalog's prices. Requests go
 * through the harness's models like any other, so the key stays with the provider.
 */
import {
	agentTool,
	arr,
	bool,
	type Context,
	described,
	int,
	type JsonObject,
	type JsonValue,
	lit,
	num,
	obj,
	oneOf,
	opt,
	PluginError,
	str,
	unknown,
} from "@earendil-works/pi-roam/v1";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import type { ExecutionEnv, ImageContent, ToolOutcome } from "@earendil-works/pi-roam/v1/worker";
import { answered, type CodeModeTool, defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import type { TypedModelAccess } from "@earendil-works/pi-roam/v1/worker/providers";
import {
	DEFAULT_IMAGE_MODEL,
	findImageModel,
	IMAGE_FORMATS,
	IMAGE_OPTION_HELP as HELP,
	imageOperation,
	imagesOptions,
	matchImageModels,
	priceSummary,
} from "../core/image-options.ts";
import { checkImageInputs, checkStyleInputs, type VeniceImageModel } from "../core/images.ts";
import { VeniceTools } from "./contract.ts";
import { planOutput, readImages, saveImages } from "./image-files.ts";
import { venicePlugin } from "./plugin.ts";
import { type HeldProvider, type NearestProvider, noProvider } from "./provider-access.ts";

/** What the tools read of the session. */
export type ImageToolSource = {
	readonly nearest: NearestProvider;
	readonly models: () => TypedModelAccess | undefined;
	readonly session: string;
	/** The uploads folder on the machine of an environment. */
	readonly uploads: (env: ExecutionEnv, context: Context) => Promise<string>;
};

const LISTING = agentTool(VeniceTools.name, "image-models");

async function imageModels(
	{ nearest }: ImageToolSource,
	context: Context,
): Promise<{ readonly held: HeldProvider; readonly models: readonly VeniceImageModel[] }> {
	const held = nearest();
	const list = held?.ref.imageModels;
	if (held === undefined || list === undefined) throw noProvider();
	// Made by core/catalog.ts and kept by the provider, which leaves out only their address.
	const models = (await list({}, context)) as readonly VeniceImageModel[];
	if (models.length === 0) throw new Error("venice: no image models are loaded yet; refresh the provider's models");
	return { held, models };
}

const ImageBlock = obj({ type: lit("image"), data: str(), mimeType: str() });

/** The files a call wrote, for its card: a settled script's call keeps nothing else. */
function writtenImages(_args: object, outcome: ToolOutcome | undefined): JsonObject {
	const answer = outcome?.structuredOutput;
	const images = answer !== null && typeof answer === "object" && !Array.isArray(answer) ? answer.images : undefined;
	return Array.isArray(images) ? { images } : {};
}

function image(source: ImageToolSource) {
	return defineTool({
		name: agentTool(VeniceTools.name, "image"),
		description:
			"Generates or edits an image with Venice AI and saves it on the session's machine. Answers `{ model, output, " +
			"images: [{ path?, mimeType }], notices, estimatedCostUsd?, stopReason, errorMessage? }`: show each block of " +
			"`output` with `image(block)` and never print its `data`. A failure is no throw: check `stopReason`. Billed, " +
			`about $0.01 to $1 an image by model, resolution and quality: choose with \`${LISTING}\` (free) unless the ` +
			"default model will do. Options the model lacks are refused before any charge. Don't repeat a failed or timed " +
			"out call without telling the person: it may have been charged. Can take minutes (`timeout_ms`).",
		parameters: obj({
			prompt: described(str({ min: 1 }), HELP.prompt),
			model: opt(described(str(), `From \`${LISTING}\`. Default: ${DEFAULT_IMAGE_MODEL}; required with \`images\`.`)),
			images: opt(described(arr(str(), { max: 32 }), HELP.images)),
			output_path: opt(
				described(
					str(),
					"A new .webp, .png or .jpg file; never overwritten. Variants get -1, -2, ... Default: the session's uploads folder.",
				),
			),
			format: opt(described(oneOf(...IMAGE_FORMATS), "Default: from `output_path`, else webp")),
			aspect_ratio: opt(described(str(), HELP.aspect_ratio)),
			resolution: opt(described(str(), HELP.resolution)),
			quality: opt(described(oneOf("low", "medium", "high"), HELP.quality)),
			transparent_background: opt(described(bool(), HELP.transparent_background)),
			enhance_prompt: opt(described(bool(), HELP.enhance_prompt)),
			disable_prompt_optimization_thinking: opt(described(bool(), HELP.disable_prompt_optimization_thinking)),
			safe_mode: opt(described(bool(), HELP.safe_mode)),
			width: opt(described(int({ min: 1, max: 4096 }), HELP.width)),
			height: opt(described(int({ min: 1, max: 4096 }), HELP.height)),
			variants: opt(described(int({ min: 1, max: 4 }), HELP.variants)),
			negative_prompt: opt(described(str({ max: 7500 }), HELP.negative_prompt)),
			seed: opt(described(int({ min: -999_999_999, max: 999_999_999 }), HELP.seed)),
			steps: opt(described(int({ min: 1 }), HELP.steps)),
			cfg_scale: opt(described(num({ min: 0, max: 20 }), HELP.cfg_scale)),
			style_preset: opt(described(str(), HELP.style_preset)),
			lora_strength: opt(described(int({ min: 0, max: 100 }), HELP.lora_strength)),
			style_references: opt(
				described(arr(obj({ path: str(), strength: opt(num({ min: 0.1, max: 1 })) }), { max: 16 }), HELP.style_references),
			),
			enable_web_search: opt(described(bool(), HELP.enable_web_search)),
			hide_watermark: opt(described(bool(), HELP.hide_watermark)),
			embed_exif_metadata: opt(described(bool(), HELP.embed_exif_metadata)),
		}),
		structuredOutputSchema: obj({
			model: str(),
			output: arr(ImageBlock),
			images: arr(obj({ path: opt(described(str(), "Absent when it could not be saved.")), mimeType: str() })),
			notices: arr(str()),
			estimatedCostUsd: opt(described(num(), "A catalog estimate, not a receipt.")),
			stopReason: oneOf("stop", "error", "aborted"),
			errorMessage: opt(str()),
		}),
		subject: writtenImages,
		execute: async (args, api, context) => {
			const { prompt, model: asked, images: inputs = [], output_path, format, style_references = [], ...options } = args;
			if (!prompt.trim()) throw new Error("A text prompt is required");
			const { env } = api;
			if (env === undefined) {
				throw new PluginError(
					venicePlugin.id("no-machine"),
					"venice: images are saved on the machine the conversation works on, and it works on none",
				);
			}
			const { held, models } = await imageModels(source, context);
			const selected = findImageModel(models, asked, inputs.length > 0, LISTING);
			const { id } = selected;
			checkImageInputs(selected, inputs.length);
			checkStyleInputs(selected, style_references);
			const destination = await planOutput(env, output_path, format, options.variants ?? 1, context);
			const multi = inputs.length > 1 || options.quality !== undefined;
			const files = await readImages(env, inputs, multi ? "multi-edit" : "edit", context);
			const references = await readImages(env, style_references.map(({ path }) => path), "style", context);
			const styles = references.map(({ mimeType, data }, i) => {
				const { strength } = style_references[i];
				return { image: `data:${mimeType};base64,${data}`, ...(strength === undefined ? {} : { strength }) };
			});
			const access = source.models();
			if (access === undefined) throw new Error("venice: the session's models are still loading; try again");
			const model = await access.model(held.thing, id as ModelId, "image", context);
			const result = await api.models.generateImages(
				model,
				{ input: [...files, { type: "text", text: prompt }] },
				{
					...imagesOptions(options, destination.format, styles),
					...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
				},
			);
			const made = result.output.filter((block): block is ImageContent => block.type === "image");
			const notices = result.output.flatMap((block) => (block.type === "text" ? [block.text] : []));
			const { saved, notices: unsaved } = await saveImages(
				env,
				made,
				destination.paths,
				async () => [await source.uploads(env, context), source.session],
				context,
			);
			const cost = result.usage?.cost.total;
			const value = {
				model: id,
				output: made.map(({ data, mimeType }) => ({ type: "image" as const, data, mimeType })),
				images: saved,
				notices: [...notices, ...unsaved],
				...(cost === undefined ? {} : { estimatedCostUsd: cost }),
				stopReason: result.stopReason,
				...(result.errorMessage === undefined ? {} : { errorMessage: result.errorMessage }),
			};
			// The nested call's line is text: no image data in it.
			const line = JSON.stringify({ ...value, output: made.map(({ mimeType }) => ({ type: "image", mimeType })) });
			return {
				output: [{ type: "text" as const, text: line }],
				structuredOutput: value,
				...(result.usage === undefined ? {} : { usage: result.usage }),
			};
		},
	});
}

function listing(source: ImageToolSource) {
	return defineTool({
		name: LISTING,
		description:
			"Lists Venice's image models with their prices in USD. Free. `price` is per image, by resolution where the model " +
			"has them; a range runs from the lowest quality to the default one. `options` has the catalog's sizes, qualities, " +
			"limits and every price. There are many: give a `query`, or return only the fields you need.",
		parameters: obj({
			operation: opt(oneOf("generate", "edit")),
			query: opt(described(str({ max: 200 }), HELP.query)),
		}),
		structuredOutputSchema: arr(
			obj({
				model: str(),
				name: str(),
				operation: oneOf("generate", "edit"),
				price: str(),
				maxInputImages: opt(int()),
				options: opt(unknown()),
			}),
		),
		replay: "safe",
		execute: async (filter, _api, context) => {
			const { models } = await imageModels(source, context);
			return answered(
				matchImageModels(models, filter).map((model) => {
					const most = model.inputLimits?.images?.maxPerRequest;
					return {
						model: model.id,
						name: model.name,
						operation: imageOperation(model),
						price: priceSummary(model),
						...(most === undefined ? {} : { maxInputImages: most }),
						// JSON: it came here in the model's stored definition.
						...(model.venice === undefined ? {} : { options: model.venice as unknown as JsonValue }),
					};
				}),
			);
		},
	});
}

export function veniceImageTools(source: ImageToolSource): readonly CodeModeTool[] {
	return [image(source), listing(source)] as readonly CodeModeTool[];
}
