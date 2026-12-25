import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toPiImageModel } from "../core/catalog.ts";
import { buildImageRequest, EDIT_API, GENERATE_API, imageUsage, type VeniceImageSpec } from "../core/images.ts";
import "../extensions/venice/host.ts";

const prompt = { type: "text" as const, text: "a fox" };
const text = { input: [prompt] };
function png(width = 128, height = 128) {
	const header = Buffer.alloc(24);
	header.writeUInt32BE(0x89504e47);
	header.writeUInt32BE(width, 16);
	header.writeUInt32BE(height, 20);
	return { type: "image" as const, mimeType: "image/png", data: header.toString("base64") };
}
const single = { input: [png(), prompt] };
const multi = { input: [png(), prompt, png(256)] };
function model(type: "image" | "inpaint", spec: VeniceImageSpec = {}) {
	return toPiImageModel({ id: "painter", type, model_spec: { name: "Painter", privacy: "private", ...spec } })!;
}

describe("Venice image models", () => {
	it("filters invalid, offline, retired and unrelated entries", () => {
		const entry = { type: "image", id: "test", model_spec: {} };
		for (const invalid of [{ id: " " }, { type: "text" }, { type: undefined }, { model_spec: undefined },
			{ model_spec: { offline: true } }, { model_spec: { deprecation: { removesAt: "2020-01-01" } } }]) {
			assert.equal(toPiImageModel({ ...entry, ...invalid }), undefined);
		}
		const result = toPiImageModel({ ...entry, model_spec: { deprecation: { removesAt: "2099-01-01" } } });
		assert.equal(result?.name, "test (anonymized, deprecated 2099-01-01)");
	});

	it("publishes serializable edit capabilities and applies Venice's fallback input limits", () => {
		const editor = model("inpaint");
		assert.equal(editor.api, EDIT_API);
		assert.equal(editor.name, "Painter (private, edit)");
		assert.deepEqual(editor.input, ["text", "image"]);
		assert.deepEqual(editor.output, ["image"]);
		assert.equal(editor.venice?.operation, "edit");
		assert.equal(editor.inputLimits?.images?.maxPerRequest, 3);
		assert.deepEqual(JSON.parse(JSON.stringify(editor)), editor);
		const one = model("inpaint", { constraints: { combineImages: false } });
		assert.throws(() => buildImageRequest(one, multi), /at most 1/);
		assert.equal(model("inpaint", { constraints: { maxInputImages: 14 } }).inputLimits?.images?.maxPerRequest, 14);
	});

	it("estimates default quality before tier pricing and counts inputs even when none are included", () => {
		const editor = model("inpaint", {
			constraints: { resolutions: ["2K", "4K"], defaultResolution: "2K", defaultQuality: "high" },
			pricing: {
				inpaint: { usd: 0.1 }, resolutions: { "2K": { usd: 0.51 }, "4K": { usd: 0.84 } },
				quality: { "2K": { high: { usd: 0.5 } } }, inputImages: { included: 0, additional: { usd: 0.01 } },
			},
		});
		assert.deepEqual(editor.venice?.pricing.byResolution, { "2K": 0.5, "4K": 0.84 });
		const cost = imageUsage(editor, undefined, 2)?.cost;
		assert.equal(cost?.total, 0.52);
		assert.equal(cost?.input, 0.02);
		assert.equal(cost?.totalFromProvider, undefined);
		assert.equal(imageUsage(editor, "4K", 1)?.cost.total, 0.85);
		assert.equal(imageUsage(model("image"), undefined, 0), undefined);
	});
	it("omits empty default constraint strings", () => {
		const generator = model("image", {
			constraints: { defaultAspectRatio: "", defaultResolution: "", defaultQuality: "" },
		});
		assert.equal(generator.venice?.defaultAspectRatio, undefined);
		assert.equal(generator.venice?.defaultResolution, undefined);
		assert.equal(generator.venice?.defaultQuality, undefined);
	});
});

describe("Venice image request", () => {
	it("generates one binary WebP with only supported fields and combines text blocks", () => {
		const generator = model("image", {
			constraints: { aspectRatios: ["19.5:9"], resolutions: ["1K", "1.5K"] },
			pricing: { generation: { usd: 0.01 } },
		});
		assert.equal(generator.api, GENERATE_API);
		assert.deepEqual(generator.input, ["text"]);
		assert.deepEqual(buildImageRequest(generator, { input: [prompt, prompt] }, { aspectRatio: "19.5:9", size: "1.5K" }), {
			path: "image/generate",
			body: { model: "painter", prompt: "a fox\n\na fox", aspect_ratio: "19.5:9", resolution: "1.5K", format: "webp", return_binary: true },
		});
		assert.equal(imageUsage(generator, undefined, 0)?.cost.total, 0.01);
		assert.throws(() => buildImageRequest(generator, text, { size: "4K" }), /size 4K/);
		assert.throws(() => buildImageRequest(generator, text, { aspectRatio: "3:4" }), /aspectRatio/);
		assert.throws(() => buildImageRequest(generator, single), /text only/);
	});

	it("only accepts auto for generators that advertise it", () => {
		const generator = model("image", { constraints: { aspectRatios: ["auto", "1:1"], defaultAspectRatio: "auto" } });
		const { body } = buildImageRequest(generator, text, { aspectRatio: "auto" });
		assert.deepEqual(body, { model: "painter", prompt: "a fox", format: "webp", return_binary: true, aspect_ratio: "auto" });
		assert.throws(() => buildImageRequest(model("image"), text, { aspectRatio: "auto" }), /Invalid aspectRatio/);
	});

	it("does not infer unsupported sizes from missing constraints", () => {
		const unknown = model("image");
		const fixed = model("image", { constraints: { aspectRatios: ["1:1"] } });
		assert.equal(buildImageRequest(unknown, text, { size: "2K" }).body.resolution, "2K");
		assert.throws(() => buildImageRequest(fixed, text, { size: "2K" }), /omit size/);
	});

	it("snaps pixel-sized models to the model's grid, not a resolution tier", () => {
		const generator = model("image", { constraints: { widthHeightDivisor: 16 } });
		for (const [aspectRatio, width, height] of [["1:1", 1024, 1024], ["16:9", 1280, 720], ["2:3", 848, 1280]] as const) {
			const { body } = buildImageRequest(generator, text, { aspectRatio });
			assert.deepEqual(body, { model: "painter", prompt: "a fox", width, height, format: "webp", return_binary: true });
		}
		for (const aspectRatio of ["", "1:2:3", "-1:1", "0:1", "1:Infinity", "1:9000"]) {
			assert.throws(() => buildImageRequest(generator, text, { aspectRatio }), /aspectRatio/);
		}
		assert.throws(() => buildImageRequest(generator, text, { size: "2K" }), /omit size/);
	});

	it("routes single and multiple edits with different model fields, preserving image order", () => {
		const editor = model("inpaint", { constraints: { aspectRatios: ["auto", "3:2"], singleImageAspectRatio: false } });
		const image = `data:image/png;base64,${png().data}`;
		assert.deepEqual(buildImageRequest(editor, single, { aspectRatio: "auto" }), {
			path: "image/edit", body: { model: "painter", prompt: "a fox", image, output_format: "webp" },
		});
		assert.throws(() => buildImageRequest(editor, single, { aspectRatio: "3:2" }), /single image/);
		assert.deepEqual(buildImageRequest(editor, multi, { aspectRatio: "3:2" }), {
			path: "image/multi-edit", body: { modelId: "painter", prompt: "a fox", aspect_ratio: "3:2",
				images: [image, `data:image/png;base64,${png(256).data}`], output_format: "webp" },
		});
	});

	it("validates Venice options against the catalog, and only where it has metadata", () => {
		const venice = (value: Record<string, unknown>) => ({ metadata: { venice: value } });
		const generator = model("image", {
			supportsWebSearch: true,
			constraints: { supportsTransparentBackground: true, maxStyleReferences: 1, supportsStyleReferenceStrength: false },
		});
		const image = "data:image/png;base64,AAAA";
		const { body } = buildImageRequest(generator, text, venice({
			transparent_background: true, enable_web_search: true, style_references: [{ image }], seed: undefined,
		}));
		assert.deepEqual(body, {
			model: "painter", prompt: "a fox", format: "webp", return_binary: true,
			transparent_background: true, enable_web_search: true, style_references: [{ image }],
		});
		const plain = model("image", { constraints: { widthHeightDivisor: 8, steps: { max: -1 } } });
		assert.equal(plain.venice?.features?.maxSteps, undefined);
		assert.equal(model("image", { constraints: { steps: { max: Number.NaN } } }).venice?.features?.maxSteps, undefined);
		assert.deepEqual(buildImageRequest(plain, text, venice({ style_references: [] })).body, {
			model: "painter", prompt: "a fox", format: "webp", return_binary: true,
		});
		for (const [options, expected] of [
			[{ transparent_background: true, format: "jpeg" }, /png or webp/],
			[{ format: "gif" }, /format must be one of/],
			[{ quality: "ultra" }, /quality must be one of/],
			[{ variants: 0 }, /variants must be an integer between 1 and 4/],
			[{ variants: 5 }, /variants must be an integer between 1 and 4/],
			[{ variants: 1.5 }, /variants must be an integer between 1 and 4/],
			[{ steps: 0 }, /steps must be an integer >= 1/],
			[{ cfg_scale: 0 }, /cfg_scale must be a number greater than 0/],
			[{ cfg_scale: 21 }, /cfg_scale must be a number greater than 0/],
			[{ lora_strength: 101 }, /lora_strength must be an integer between 0 and 100/],
			[{ seed: 1_000_000_000 }, /seed must be an integer between/],
			[{ safe_mode: "false" }, /safe_mode must be a boolean/],
			[{ style_preset: 123 }, /style_preset must be a string/],
			[{ negative_prompt: "a".repeat(7501) }, /negative_prompt must be at most 7500/],
			[{ style_references: [{ image }, { image }] }, /at most 1/],
			[{ style_references: [{ image, strength: 0.5 }] }, /strength/],
			[{ style_references: [{ image, strength: 0 }] }, /between 0\.1 and 1/],
			[{ style_references: "not-an-array" }, /must be an array/],
			[{ style_references: [{ image: "" }] }, /image string/],
			[{ colour: "red" }, /Unknown Venice image option colour/],
			[{ toString: 1 }, /Unknown/],
		] as const) assert.throws(() => buildImageRequest(generator, text, venice(options)), expected);

		for (const invalid of [{ width: 0 }, { height: -8 }, { width: 4097 }]) {
			assert.throws(() => buildImageRequest(plain, text, venice(invalid)), /between 1 and 4096/);
		}

		const cached = { ...generator, venice: { ...generator.venice!, features: undefined } };
		assert.throws(() => buildImageRequest(cached, text, venice({ quality: "low" })), /refresh the Venice models/);
		assert.doesNotThrow(() => buildImageRequest(cached, text, venice({ seed: 1 })));
		const custom = { ...generator, venice: undefined };
		assert.doesNotThrow(() => buildImageRequest(custom, text, venice({ quality: "low" })));
		const huge = `data:image/png;base64,${"A".repeat(11 * 1024 * 1024)}`;
		assert.throws(() => buildImageRequest(custom, text, venice({ style_references: [{ image: huge }] })), /under 8 MB/);
	});

	it("checks prompts, image counts and edit area before upload", () => {
		const editor = model("inpaint", { constraints: { promptCharacterLimit: 5, aspectRatios: ["1:1"] } });
		const generator = model("image", { constraints: { aspectRatios: ["1:1"] } });
		assert.throws(() => buildImageRequest(editor, text, { aspectRatio: "auto" }), /input image/);
		assert.throws(() => buildImageRequest(generator, single, { aspectRatio: "auto" }), /text only/);
		assert.throws(() => buildImageRequest(editor, { input: [png()] }), /prompt/);
		assert.throws(() => buildImageRequest(editor, { input: [...single.input, prompt] }), /5 prompt characters/);
		assert.throws(() => buildImageRequest(editor, {
			input: [png(), { type: "image", mimeType: "image/png", data: undefined as unknown as string }, prompt],
		}), /base64/);
		for (const image of [png(127), png(8192, 8192)]) {
			assert.throws(() => buildImageRequest(editor, { input: [image, prompt] }), /pixels/);
		}
		assert.doesNotThrow(() => buildImageRequest(editor, single));
	});
});
