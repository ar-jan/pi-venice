import assert from "node:assert/strict";
import { mkdir, readdir, readFile, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { json, KEY, machineWorld, makeProvider, ONE_PIXEL_PNG, ready, type World } from "./world.ts";

const IMAGE = "pi_venice__tools__image";
const MODELS = "pi_venice__tools__image_models";

const png = () => new Response(ONE_PIXEL_PNG, { headers: { "content-type": "image/png" } });
/** A script making an image; its answer without the data. */
const make = (args: object) =>
	`const { output, ...rest } = await tools.${IMAGE}(${JSON.stringify(args)}); ` +
	"return { ...rest, blocks: output.map((block) => [block.type, block.mimeType, block.data.length > 0]) };";

describe("the Venice image tools", () => {
	let w: World & { readonly folder: string };
	before(async () => {
		w = await machineWorld();
		await ready(w, await makeProvider(w.server, w.harness.workspace, w.maker));
	});
	after(() => w.close());
	afterEach(() => {
		w.venice.answer = () => undefined;
	});

	const images = (answer: () => Response = png) => {
		w.venice.answer = ({ path }) => (path.startsWith("image/") ? answer() : undefined);
		const from = w.venice.requests.length;
		return () => w.venice.requests.slice(from).filter(({ path }) => path.startsWith("image/"));
	};

	it("list models with their prices, by operation and words", async () => {
		const pick = (filter: object) =>
			w.script(`return (await tools.${MODELS}(${JSON.stringify(filter)})).map((m) => [m.model, m.operation, m.price]);`);
		assert.deepEqual(await pick({}), [
			["fancy-image", "generate", "1K $0.02-$0.26, 2K $0.05-$0.5"],
			["z-image-turbo", "generate", "$0.01"],
			["fancy-edit", "edit", "$0.04"],
		]);
		assert.deepEqual(await pick({ operation: "edit" }), [["fancy-edit", "edit", "$0.04"]]);
		assert.deepEqual(await pick({ query: "quality anonymized" }), [
			["fancy-image", "generate", "1K $0.02-$0.26, 2K $0.05-$0.5"],
		]);
		const [detail] = await w.script(`return await tools.${MODELS}({ query: "fancy-image" })`);
		assert.equal(detail.options.pricing.byQuality["1K"].low, 0.02);
	});

	it("generate with the default model into the session's uploads folder", async () => {
		const sent = images();
		const made = await w.script(make({ prompt: "a dot" }));
		assert.equal(made.stopReason, "stop", made.errorMessage);
		assert.deepEqual(made.blocks, [["image", "image/png", true]]);
		assert.ok(made.images[0].path.startsWith(w.folder));
		assert.ok(made.images[0].path.includes(`/${w.harness.session}/`));
		assert.deepEqual(await readFile(made.images[0].path), ONE_PIXEL_PNG);
		assert.equal(made.estimatedCostUsd, 0.01);
		assert.deepEqual(sent().map(({ key, body }) => [key, body.model, body.format]), [[KEY, "z-image-turbo", "webp"]]);
	});

	it("pass Venice's options on, and price the quality asked for", async () => {
		const sent = images();
		const spent = async () =>
			(await (await w.harness.harness(context)).durable.usage(context)).tools[IMAGE]?.cost.total ?? 0;
		const before = await spent();
		const made = await w.script(
			make({
				prompt: "a dot",
				model: "fancy-image",
				quality: "low",
				resolution: "2K",
				aspect_ratio: "16:9",
				seed: 7,
				output_path: "art/dot.png",
			}),
		);
		assert.equal(made.stopReason, "stop", made.errorMessage);
		assert.deepEqual(made.images, [{ path: join(w.folder, "art/dot.png"), mimeType: "image/png" }]);
		assert.equal(made.estimatedCostUsd, 0.05);
		const { quality, resolution, aspect_ratio, seed, format } = sent()[0]!.body;
		assert.deepEqual([quality, resolution, aspect_ratio, seed, format], ["low", "2K", "16:9", 7, "png"]);
		assert.equal(((await spent()) - before).toFixed(4), "0.0500", "counted in the session's cost");
	});

	it("save each variant to a file of its own", async () => {
		const sent = images(() => json({ images: [ONE_PIXEL_PNG.toString("base64"), ONE_PIXEL_PNG.toString("base64")] }));
		const made = await w.script(make({ prompt: "a dot", variants: 2, output_path: "two.png" }));
		assert.deepEqual(
			made.images.map(({ path }: { path: string }) => path),
			[join(w.folder, "two-1.png"), join(w.folder, "two-2.png")],
		);
		assert.equal(sent()[0]!.body.variants, 2);
		assert.equal(made.estimatedCostUsd, 0.02);
	});

	it("edit a file of the machine", async () => {
		await writeFile(join(w.folder, "in.png"), ONE_PIXEL_PNG);
		const sent = images();
		const made = await w.script(make({ prompt: "redder", model: "fancy-edit", images: ["@in.png"] }));
		assert.equal(made.stopReason, "stop", made.errorMessage);
		assert.equal(sent()[0]!.path, "image/edit");
		assert.equal(sent()[0]!.body.image, `data:image/png;base64,${ONE_PIXEL_PNG.toString("base64")}`);
	});

	it("refuse what can't work before paying", async () => {
		await writeFile(join(w.folder, "taken.png"), "mine");
		await writeFile(join(w.folder, "notes.txt"), "no image");
		const sent = images();
		for (const [args, why] of [
			[{ prompt: "   " }, /text prompt is required/],
			[{ prompt: "x", output_path: "taken.png" }, /already exists/],
			[{ prompt: "x", output_path: "a.gif" }, /must end in/],
			[{ prompt: "x", output_path: "a.png", format: "webp" }, /is a png file but format is webp/],
			[{ prompt: "x", images: ["in.png"] }, /Editing needs a model/],
			[{ prompt: "x", model: "fancy-edit", images: ["notes.txt"] }, /not a PNG, JPEG, WebP or GIF/],
			[{ prompt: "x", model: "fancy-edit", images: ["gone.png"] }, /Cannot read image/],
			[{ prompt: "x", model: "fancy" }, /Similar: fancy-image, fancy-edit/],
		] as const) {
			assert.match(await w.failing(make(args)), why);
		}
		// Venice's own limits are an answer, as any provider's refusal.
		const refused = await w.script(make({ prompt: "x", quality: "low" }));
		assert.equal(refused.stopReason, "error");
		assert.match(refused.errorMessage, /z-image-turbo does not support quality/);
		assert.deepEqual(sent(), []);
		assert.equal(await readFile(join(w.folder, "taken.png"), "utf8"), "mine");
	});

	it("check counts and total base64 size before reading image data", async () => {
		const sent = images();
		// A missing input must not hide a count or operation error.
		for (const [args, why] of [
			[{ model: "z-image-turbo", images: ["missing"] }, /generates from text only/],
			[{ model: "fancy-edit" }, /requires an input image/],
			[{ model: "fancy-edit", images: Array(4).fill("missing") }, /at most 3 input images/],
			[{ style_references: [{ path: "missing" }] }, /does not support style_references/],
		] as const) {
			assert.match(await w.failing(make({ prompt: "x", ...args })), why);
		}
		// Sparse, invalid images: together exactly 32 MiB base64. Neither should reach format detection.
		const file = join(w.folder, "large.png");
		await writeFile(file, "");
		await truncate(file, 12 * 1024 * 1024);
		const edit = { prompt: "x", model: "fancy-edit" };
		assert.match(await w.failing(make({ ...edit, images: [file, file] })), /32 MiB/);
		// Asking for quality uses multi-edit even with one input.
		await truncate(file, 24 * 1024 * 1024);
		assert.match(await w.failing(make({ ...edit, images: [file], quality: "low" })), /32 MiB/);
		assert.deepEqual(sent(), []);
	});

	it("keep a paid image that can't go where it was asked", async () => {
		await mkdir(join(w.folder, "late"));
		const target = join(w.folder, "late/dot.png");
		w.venice.answer = ({ path }) => {
			if (!path.startsWith("image/")) return undefined;
			// Another program takes the name while Venice works.
			void writeFile(target, "theirs");
			return png();
		};
		const made = await w.script(make({ prompt: "a dot", output_path: "late/dot.png" }));
		assert.equal(made.stopReason, "stop");
		assert.match(made.notices.join("\n"), /already exists/);
		assert.deepEqual(await readFile(made.images[0].path), ONE_PIXEL_PNG);
		assert.equal(await readFile(target, "utf8"), "theirs");
		assert.deepEqual(await readdir(join(w.folder, "late")), ["dot.png"]);
	});

	it("report a billed rejection with its cost", async () => {
		images(() => json({ error: "Not allowed", credits_refunded: false }, 422));
		const made = await w.script(make({ prompt: "x" }));
		assert.equal(made.stopReason, "error");
		assert.match(made.errorMessage, /HTTP 422: Not allowed; charged/);
		assert.equal(made.estimatedCostUsd, 0.01);
		assert.deepEqual([made.blocks, made.images], [[], []]);
	});
});
