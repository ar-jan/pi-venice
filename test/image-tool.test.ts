import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { access, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createVeniceImageModelsTool, createVeniceImageTool } from "../extensions/venice/image-tool.ts";
import { fakeRenderContext, plainTheme, renderText } from "./helpers/augment.ts";
import { isolateKeyEnvironment } from "./helpers/keys.ts";
import { makeSession } from "./helpers/session.ts";

isolateKeyEnvironment();

const webp = "UklGRngAAABXRUJQVlA4IGwAAADQBgCdASqAAIAAPpFIoUylpCMiIIgAsBIJaW7hdKD9nAAAT4QabbEXiCo57Yi8QVHPbEXiCo57Yi8QVHPbEPAA/v6O8///a0P/Vof+rQ/lu/+1NiqnlrW8MsbQqHCkc0UtpdSStFRIQAAAAAA=";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==";
const bytes = Buffer.from(webp, "base64");

const generation = { constraints: { widthHeightDivisor: 8, steps: { max: 8 } }, pricing: { generation: { usd: 0.01 } } };
const tiers = {
	resolutions: ["1K", "2K"], defaultResolution: "1K", defaultQuality: "high", qualities: ["low", "high"],
};
const quality = { "1K": { low: { usd: 0.02 }, high: { usd: 0.26 } }, "2K": { low: { usd: 0.03 }, high: { usd: 0.5 } } };
const catalogs: Record<string, object[]> = {
	text: [{ id: "chat", type: "text", model_spec: { capabilities: { supportsFunctionCalling: true } } }],
	image: [
		{ id: "z-image-turbo", type: "image", model_spec: { name: "Z-Image Turbo", privacy: "private", ...generation } },
		{
			id: "gpt", type: "image", model_spec: {
				name: "GPT",
				constraints: { ...tiers, aspectRatios: ["1:1"], maxStyleReferences: 2, supportsStyleReferenceStrength: true },
				pricing: { quality },
			},
		},
	],
	inpaint: [{ id: "gpt-edit", type: "inpaint", model_spec: { name: "GPT", constraints: { ...tiers, maxInputImages: 2 }, pricing: { quality } } }],
	decision: [],
};

type Reply = (body: Record<string, any>) => Response;

/** Real Pi session and provider: only the model's turns and Venice's HTTP responses are scripted. */
async function imageSession(t: TestContext, reply: Reply = () => new Response(bytes, { headers: { "content-type": "image/webp" } })) {
	const requests: { path: string; body: Record<string, any> }[] = [];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("/models")) return Response.json({ data: catalogs[url.searchParams.get("type")!] });
		const body = JSON.parse(String(init?.body));
		requests.push({ path: url.pathname.replace("/api/v1", ""), body });
		return reply(body);
	});
	const { session, faux } = await makeSession(t, ["+codemode", "+venice_image", "+venice_image_models"]);
	await session.modelRuntime.setRuntimeApiKey("venice", "test-key");
	await session.modelRuntime.refresh({ providers: ["venice"], allowNetwork: true, force: true });
	const cwd = session.sessionManager.getCwd();

	async function run(args: Parameters<typeof fauxToolCall>[1], name = "venice_image") {
		const call = fauxToolCall(name, args);
		faux.setResponses([fauxAssistantMessage(call, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		await session.prompt("Go");
		const result = session.messages.find((message) => message.role === "toolResult" && message.toolCallId === call.id);
		assert.ok(result?.role === "toolResult");
		const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
		const savedPaths = Array.from(text.matchAll(/Saved to (\S*pi-venice-image-\S+)/g), (match) => match[1]);
		const tempDirs = new Set(savedPaths.map((file) => dirname(file)));
		for (const dir of tempDirs) t.after(() => rm(dir, { recursive: true, force: true }));
		return {
			text,
			saved: savedPaths[0],
			savedPaths,
			isError: result.isError,
			images: result.content.filter((block) => block.type === "image").length,
		};
	}
	return { session, run, requests, cwd };
}

describe("venice_image", () => {
	it("is opt-in and is not presented as read-only", async (t) => {
		const { session } = await makeSession(t);
		const tools = session.getAllTools().filter((tool) => tool.name.startsWith("venice_image"));
		assert.deepEqual(tools.map((tool) => tool.annotations?.readOnlyHint), [false, true]);
		assert.ok(!session.getActiveToolNames().some((name) => name.startsWith("venice_image")));
	});

	it("generates with the default model, saving to a temp file or a new directory", async (t) => {
		const { session, run, requests, cwd } = await imageSession(t);
		const temp = await run({ prompt: "a fox" });
		assert.equal(temp.isError, false, temp.text);
		assert.equal(temp.images, 1);
		assert.match(temp.text, /128x128[\s\S]*z-image-turbo[\s\S]*\$0\.01/);
		assert.deepEqual(await readFile(temp.saved!), bytes);
		assert.deepEqual(requests[0], {
			path: "/image/generate", body: { model: "z-image-turbo", prompt: "a fox", format: "webp", return_binary: true },
		});
		const named = await run({ prompt: "a fox", output_path: "art/fox.webp" });
		assert.match(named.text, /art\/fox\.webp/);
		assert.deepEqual(await readFile(join(cwd, "art/fox.webp")), bytes);
		assert.equal(session.getSessionStats().cost, 0.02);
	});

	it("passes every generation option under Venice's own names", async (t) => {
		const { run, requests } = await imageSession(t);
		const options = {
			width: 512, height: 768, negative_prompt: "blur", seed: 7, steps: 8, cfg_scale: 7.5, style_preset: "Anime",
			lora_strength: 50, hide_watermark: true, embed_exif_metadata: true, safe_mode: false, enhance_prompt: false,
			disable_prompt_optimization_thinking: true, format: "png",
		};
		const result = await run({ prompt: "a fox", ...options });
		assert.equal(result.isError, false, result.text);
		assert.deepEqual(requests[0].body, { model: "z-image-turbo", prompt: "a fox", return_binary: true, ...options });
	});

	it("edits a full-size file, sending a quality to the endpoint that accepts one", async (t) => {
		const { session, run, requests, cwd } = await imageSession(t);
		await writeFile(join(cwd, "in.webp"), bytes);
		const image = `data:image/webp;base64,${webp}`;
		const plain = await run({ prompt: "blue", model: "gpt-edit", images: ["in.webp"] });
		assert.equal(plain.isError, false, plain.text);
		const cheap = await run({ prompt: "blue", model: "gpt-edit", images: ["@in.webp"], quality: "low", resolution: "2K" });
		assert.match(cheap.text, /\$0\.03/);
		assert.deepEqual(requests.map(({ path }) => path), ["/image/edit", "/image/multi-edit"]);
		assert.equal(requests[0].body.image, image);
		assert.deepEqual(requests[1].body, {
			modelId: "gpt-edit", prompt: "blue", images: [image], output_format: "webp", quality: "low", resolution: "2K",
		});
		assert.ok(Math.abs(session.getSessionStats().cost - 0.29) < 1e-9);
	});

	it("saves and charges each returned variant, reporting missing ones and sharing one temp directory", async (t) => {
		const { session, run, requests, cwd } = await imageSession(t, () => Response.json({ images: [webp, webp] }));
		const result = await run({ prompt: "a fox", variants: 3, output_path: "fox.webp" });
		assert.equal(result.images, 2);
		assert.match(result.text, /fox-1\.webp[\s\S]*fox-2\.webp[\s\S]*2 of 3 variants/);
		assert.equal(requests[0].body.return_binary, false);
		assert.equal(requests[0].body.variants, 3);
		assert.deepEqual((await readdir(cwd)).filter((name) => name.startsWith("fox")).sort(), ["fox-1.webp", "fox-2.webp"]);
		assert.equal(session.getSessionStats().cost, 0.02);

		const tempVariants = await run({ prompt: "a fox", variants: 2 });
		assert.equal(tempVariants.isError, false, tempVariants.text);
		assert.equal(tempVariants.savedPaths.length, 2);
		assert.equal(dirname(tempVariants.savedPaths[0]), dirname(tempVariants.savedPaths[1]));
		assert.deepEqual((await readdir(dirname(tempVariants.savedPaths[0]))).sort(), ["image-1.webp", "image-2.webp"]);
	});

	it("sends style_references as data URIs and notes format mismatches", async (t) => {
		const { run, requests, cwd } = await imageSession(t, () => new Response(Buffer.from(png, "base64"), { headers: { "content-type": "image/png" } }));
		await writeFile(join(cwd, "ref.webp"), bytes);
		const result = await run({
			prompt: "a fox",
			model: "gpt",
			quality: "low",
			output_path: "styled/fox.webp",
			style_references: [{ path: "ref.webp", strength: 0.7 }],
		});
		assert.equal(result.isError, false, result.text);
		assert.deepEqual(requests[0].body.style_references, [{ image: `data:image/webp;base64,${webp}`, strength: 0.7 }]);
		assert.match(result.text, /contains png data, which Venice returned instead/);
		assert.match(result.text, /covers the image only/);
	});

	it("rejects foreseeable problems before any request without leaving directories behind", async (t) => {
		const { run, requests, cwd } = await imageSession(t);
		await writeFile(join(cwd, "taken.webp"), "keep");
		await writeFile(join(cwd, "in.webp"), bytes);
		await writeFile(join(cwd, "notes.txt"), "text");
		await symlink(join(cwd, "missing-target.webp"), join(cwd, "dangling.webp"));
		for (const [args, expected] of [
			[{ prompt: "   " }, /text prompt is required/],
			[{ output_path: "taken.webp" }, /already exists/],
			[{ output_path: "dangling.webp" }, /already exists/],
			[{ output_path: "notes.txt/fox.webp" }, /not a directory/],
			[{ output_path: "fox.gif" }, /must end in/],
			[{ output_path: "fox.png", format: "webp" }, /but format is webp/],
			[{ model: "GP" }, /Unknown Venice image model GP\. Similar: gpt, gpt-edit/],
			[{ images: ["in.webp"] }, /Editing needs a model/],
			[{ model: "   ", images: ["in.webp"] }, /Editing needs a model/],
			[{ model: "gpt-edit", images: ["missing.png"] }, /Image not found/],
			[{ model: "gpt-edit", images: ["notes.txt"] }, /not a PNG/],
			[{ model: "gpt-edit", images: ["in.webp"], seed: 1 }, /seed is not available for edits/],
			[{ model: "gpt", images: ["in.webp"] }, /text only/],
			[{ model: "gpt", quality: "medium", output_path: "never-created/fox.webp" }, /quality medium; low, high/],
			[{ quality: "low" }, /omit quality/],
			[{ transparent_background: true }, /transparent_background/],
			[{ enable_web_search: true }, /enable_web_search/],
			[{ style_references: [{ path: "in.webp" }] }, /style_references/],
			[{ steps: 9, output_path: "also-never-created/fox.webp" }, /at most 8 steps/],
			[{ width: 1000, height: 1281 }, /multiples of 8/],
			[{ width: 512, aspect_ratio: "1:1" }, /not both/],
		] as const) {
			const result = await run({ prompt: "a fox", ...args });
			assert.equal(result.isError, true, JSON.stringify(args));
			assert.match(result.text, expected);
		}
		assert.equal(requests.length, 0);
		assert.equal(await readFile(join(cwd, "taken.webp"), "utf8"), "keep");
		await assert.rejects(access(join(cwd, "never-created")));
		await assert.rejects(access(join(cwd, "also-never-created")));
	});

	it("keeps a paid image when its path becomes unavailable during the request", async (t) => {
		let target = "";
		const { run, cwd } = await imageSession(t, () => {
			rmSync(target, { recursive: true });
			writeFileSync(target, "now a file");
			return new Response(bytes, { headers: { "content-type": "image/webp" } });
		});
		target = join(cwd, "art");
		await mkdir(target);
		const result = await run({ prompt: "a fox", output_path: "art/fox.webp" });
		assert.equal(result.isError, false);
		assert.match(result.text, /Could not save to/);
		await access(result.saved!);
	});

	it("counts a billed rejection in the session cost", async (t) => {
		const { session, run } = await imageSession(t, () => Response.json({ error: "Rejected", credits_refunded: false }, { status: 422 }));
		const result = await run({ prompt: "a fox" });
		assert.equal(result.isError, true);
		assert.match(result.text, /422.*charged/);
		assert.equal(session.getSessionStats().cost, 0.01);
	});

	it("gives codemode scripts the path instead of image data", async (t) => {
		const { run } = await imageSession(t);
		const result = await run({ code: `
			const { models } = await tools.venice_image_models({ query: "turbo" });
			const made = await tools.venice_image({ prompt: "a fox", model: models[0].id, output_path: "fox.webp" });
			return [made.images[0].path, made.images[0].width, made.estimated_cost_usd].join(" ");
		` }, "codemode");
		assert.equal(result.isError, false, result.text);
		assert.match(result.text, /fox\.webp 128 0\.01/);
	});
	it("renders tool calls safely across partial, edit and long-prompt args", () => {
		const imageTool = createVeniceImageTool();
		const partial = imageTool.renderCall!({} as never, plainTheme, fakeRenderContext());
		assert.equal(renderText(partial), "venice_image ...");

		const editWithoutModel = imageTool.renderCall!(
			{ prompt: "brighten", images: ["in.webp"] },
			plainTheme,
			fakeRenderContext({ lastComponent: partial }),
		);
		assert.equal(editWithoutModel, partial);
		assert.equal(renderText(editWithoutModel), "venice_image brighten");

		const full = imageTool.renderCall!(
			{ prompt: "a ".repeat(100), model: "gpt", resolution: "2K", quality: "low", variants: 2 },
			plainTheme,
			fakeRenderContext(),
		);
		assert.match(renderText(full), /^venice_image a .*\.{3} \(gpt, 2K, low, x2\)$/);

		const modelsTool = createVeniceImageModelsTool();
		assert.equal(renderText(modelsTool.renderCall!({}, plainTheme, fakeRenderContext())), "venice_image_models all");
		assert.equal(
			renderText(modelsTool.renderCall!({ operation: "edit", query: "gpt" }, plainTheme, fakeRenderContext())),
			"venice_image_models edit gpt",
		);
	});
});

describe("venice_image_models", () => {
	it("lists one line per model, and details once the search is narrow", async (t) => {
		catalogs.image.push(...Array.from({ length: 5 }, (_, index) => ({ id: `extra-${index}`, type: "image", model_spec: generation })));
		t.after(() => catalogs.image.splice(2));
		const { run, requests } = await imageSession(t);
		const all = await run({}, "venice_image_models");
		assert.equal(all.text.split("\n").length, 8);
		assert.match(all.text, /^gpt \| GPT \(anonymized\) \| 1K \$0\.02-\$0\.26, 2K \$0\.03-\$0\.5 \| quality styles$/m);
		const edits = await run({ operation: "edit", query: "quality GPT" }, "venice_image_models");
		assert.match(edits.text, /^gpt-edit \|[\s\S]*quality: low, high \(default high\)[\s\S]*images: up to 2/);
		assert.match((await run({ query: "nothing" }, "venice_image_models")).text, /None of the 8/);
		assert.equal(requests.length, 0);
	});
});
