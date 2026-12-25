import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createVeniceProvider } from "../extensions/venice/index.ts";
import { toPiImageModel } from "../extensions/venice/catalog.ts";
import { veniceImages } from "../extensions/venice/images.ts";
import { Keyring } from "../extensions/venice/keyring.ts";
import { isolateKeyEnvironment } from "./helpers/keys.ts";
import { makeSession } from "./helpers/session.ts";

isolateKeyEnvironment();

const webp = "UklGRngAAABXRUJQVlA4IGwAAADQBgCdASqAAIAAPpFIoUylpCMiIIgAsBIJaW7hdKD9nAAAT4QabbEXiCo57Yi8QVHPbEXiCo57Yi8QVHPbEPAA/v6O8///a0P/Vof+rQ/lu/+1NiqnlrW8MsbQqHCkc0UtpdSStFRIQAAAAAA=";
const jpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCKALXj/9k=";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==";
const image = { type: "image" as const, data: webp, mimeType: "image/webp" };
const prompt = { type: "text" as const, text: "a red kite" };
const context = { input: [prompt] };
const model = toPiImageModel({
	id: "cheap", type: "image", model_spec: { pricing: { generation: { usd: 0.01 } } },
})!;
const editor = toPiImageModel({
	id: "edit", type: "inpaint", model_spec: { pricing: { inpaint: { usd: 0.02 }, inputImages: { included: 1, additional: { usd: 0.01 } } } },
})!;
const auth = { apiKey: "first", env: { VENICE_API_KEY_2: "second" } };
function ok(headers: Record<string, string> = {}) {
	return new Response(Buffer.from(webp, "base64"), { headers: { "Content-Type": "image/webp", ...headers } });
}

describe("Venice image adapter", () => {
	it("replays only a 402, preserving gateway settings, custom payload and hooks, and shares the active key", async () => {
		const keyring = new Keyring();
		const statuses: number[] = [];
		const calls: string[] = [];
		const gateway = { ...model, baseUrl: "https://gateway.example/prefix///", headers: { "X-Model": "value" } };
		const result = await veniceImages(keyring).generateImages(gateway, context, {
			...auth,
			headers: { "X-Gateway": "test", Authorization: "Bearer first" },
			onPayload: (body) => ({ ...body as object, seed: 12 }),
			onResponse: ({ status }) => { statuses.push(status); },
			fetch: async (url, init) => {
				assert.equal(url, "https://gateway.example/prefix/image/generate");
				const headers = new Headers(init?.headers);
				assert.equal(headers.get("x-gateway"), "test");
				assert.equal(headers.get("x-model"), "value");
				assert.equal(JSON.parse(String(init?.body)).seed, 12);
				calls.push(headers.get("authorization")!);
				return calls.length === 1 ? new Response(null, { status: 402 }) : ok({ "x-inference-request-id": "req-1" });
			},
		});
		assert.equal(result.stopReason, "stop", result.errorMessage ?? "expected image");
		assert.equal(result.responseId, "req-1");
		assert.deepEqual(result.output, [image]);
		assert.deepEqual(calls, ["Bearer first", "Bearer second"]);
		assert.deepEqual(statuses, [402, 200]);
		assert.equal(keyring.select(["first", "second"]), "second");
		assert.equal(result.usage?.cost.total, 0.01);
	});

	it("prices the resolution actually sent by a request hook and omits unsupported price estimates", async () => {
		const generator = toPiImageModel({
			id: "tiered", type: "image", model_spec: {
				constraints: { resolutions: ["1K", "2K"], defaultResolution: "1K" },
				pricing: { resolutions: { "1K": { usd: 0.01 }, "2K": { usd: 0.02 } } },
			},
		})!;
		const api = veniceImages(new Keyring());
		const run = (extra: object) => api.generateImages(generator, context, {
			...auth, fetch: async () => ok(), onPayload: (body) => ({ ...body as object, ...extra }),
		});
		assert.equal((await run({ resolution: "2K" })).usage?.cost.total, 0.02);
		assert.equal((await run({ quality: "low" })).usage, undefined);
	});

	it("prices the tier implied by pixel dimensions and flags charges the estimate leaves out", async () => {
		const generator = toPiImageModel({
			id: "tiered", type: "image", model_spec: {
				constraints: { aspectRatios: ["1:1"], resolutions: ["1K", "2K"], defaultResolution: "1K" },
				pricing: { resolutions: { "1K": { usd: 0.01 }, "2K": { usd: 0.02 } } },
			},
		})!;
		const run = (venice: object, headers?: Record<string, string>) => veniceImages(new Keyring()).generateImages(
			generator, context, { ...auth, fetch: async () => ok(headers), metadata: { venice } },
		);
		assert.equal((await run({ width: 1536 })).usage?.cost.total, 0.01);
		assert.equal((await run({ width: 1537, height: 100 })).usage?.cost.total, 0.02);
		const hookMixed = await veniceImages(new Keyring()).generateImages(generator, context, {
			...auth, fetch: async () => ok(), onPayload: (body) => ({ ...body as object, width: 1537, height: "bad" }),
		});
		assert.equal(hookMixed.usage?.cost.total, 0.02);
		const enhanced = await run({ enhance_prompt: true }, { "x-venice-enhanced-prompt": "a%20bright%20kite" });
		assert.equal(enhanced.usage?.cost.total, 0.01);
		assert.match(JSON.stringify(enhanced.output.slice(1)), /a bright kite.*image only/);
		const enhancedNoHeader = await run({ enhance_prompt: true });
		assert.match(JSON.stringify(enhancedNoHeader.output.slice(1)), /image only/);
	});

	it("handles malformed, non-JSON and content-flagged variants responses cleanly", async () => {
		const api = veniceImages(new Keyring());
		const runVariants = (response: Response) => api.generateImages(model, context, {
			...auth, metadata: { venice: { variants: 2 } }, fetch: async () => response,
		});
		for (const images of [[], ["AAAA"], undefined]) {
			const result = await runVariants(Response.json({ images }));
			assert.match(result.errorMessage!, /no valid images/);
			assert.equal(result.usage, undefined);
		}
		const badJson = await runVariants(new Response("{not-json", {
			headers: { "content-type": "application/json", "x-inference-request-id": "req-json" },
		}));
		assert.equal(badJson.stopReason, "error");
		assert.equal(badJson.responseId, "req-json");
		assert.match(badJson.errorMessage!, /Invalid JSON/);

		const wrongType = await runVariants(ok({ "x-venice-is-content-violation": "true", "x-request-id": "req-bin" }));
		assert.equal(wrongType.stopReason, "error");
		assert.equal(wrongType.responseId, "req-bin");
		assert.match(wrongType.errorMessage!, /Expected JSON image data/);

		const flagged = await runVariants(Response.json({ images: [webp] }, {
			headers: { "x-venice-is-content-violation": "true" },
		}));
		assert.equal(flagged.stopReason, "stop");
		assert.equal(flagged.usage?.cost.total, 0.01);
		assert.match(JSON.stringify(flagged.output.slice(1)), /1 of 2 variants.*content violation/);
	});

	it("never rotates external or suppressed auth, or retries transport and server errors", async (t) => {
		for (const authorization of ["Basic gateway", null]) {
			const fetch = t.mock.fn(async (_url: unknown, init?: RequestInit) => {
				assert.equal(new Headers(init?.headers).get("authorization"), authorization);
				return new Response(null, { status: 402 });
			});
			const r = await veniceImages(new Keyring()).generateImages(model, context, { ...auth, headers: { authorization }, fetch });
			assert.match(r.errorMessage!, /HTTP 402/);
			assert.equal(fetch.mock.callCount(), 1);
		}
		for (const status of [0, 429, 503]) {
			const fetch = t.mock.fn(async () => {
				if (!status) throw new Error("connection lost");
				return new Response("402 in text", { status });
			});
			const r = await veniceImages(new Keyring()).generateImages(model, context, { ...auth, fetch, maxRetries: 3 });
			assert.equal(r.stopReason, "error");
			assert.equal(fetch.mock.callCount(), 1);
		}
	});

	it("keeps blurred images but discards blocked and malformed successes while keeping responseId", async () => {
		const api = veniceImages(new Keyring());
		const blurred = await api.generateImages(model, context, { ...auth, fetch: async () => ok({ "x-venice-is-blurred": "true" }) });
		assert.equal(blurred.stopReason, "stop");
		assert.deepEqual(blurred.output[0], image);
		assert.match(JSON.stringify(blurred.output[1]), /blurred/);
		const jpegBytes = Buffer.from(jpeg, "base64");
		const pngBytes = Buffer.from(png, "base64");
		const webpBytes = Buffer.from(webp, "base64");
		for (const response of [
			ok({ "x-venice-is-content-violation": "true", "x-inference-request-id": "req-err" }),
			Response.json({}, { headers: { "x-request-id": "req-err" } }),
			new Response("garbage", { headers: { "content-type": "image/webp", "x-inference-request-id": "req-err" } }),
			new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { headers: { "content-type": "image/jpeg", "x-inference-request-id": "req-err" } }),
			new Response(Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xd9]), { headers: { "content-type": "image/jpeg", "x-inference-request-id": "req-err" } }),
			new Response(jpegBytes.subarray(0, jpegBytes.length - 1), { headers: { "content-type": "image/jpeg", "x-inference-request-id": "req-err" } }),
			new Response(jpegBytes.subarray(0, Math.floor(jpegBytes.length / 2)), { headers: { "content-type": "image/jpeg", "x-inference-request-id": "req-err" } }),
			new Response(pngBytes.subarray(0, 33), { headers: { "content-type": "image/png", "x-inference-request-id": "req-err" } }),
			new Response(webpBytes.subarray(0, webpBytes.length - 1), { headers: { "content-type": "image/webp", "x-inference-request-id": "req-err" } }),
		]) {
			const result = await api.generateImages(model, context, { ...auth, fetch: async () => response });
			assert.equal(result.stopReason, "error");
			assert.equal(result.responseId, "req-err");
			assert.deepEqual(result.output, []);
			assert.equal(result.usage, undefined);
		}
		for (const [mimeType, data, bytes] of [
			["image/jpeg", jpeg, jpegBytes],
			["image/png", png, pngBytes],
		] as const) {
			const valid = await api.generateImages(model, context, {
				...auth, fetch: async () => new Response(bytes, { headers: { "content-type": mimeType } }),
			});
			assert.equal(valid.stopReason, "stop", valid.errorMessage ?? `expected ${mimeType}`);
			assert.deepEqual(valid.output, [{ type: "image", mimeType, data }]);
			assert.equal(valid.usage?.cost.total, 0.01);
		}
	});

	it("ignores empty response headers and sanitizes replacement and 422 metadata", async () => {
		const api = veniceImages(new Keyring());
		const fallback = await api.generateImages(model, context, {
			...auth,
			fetch: async () => ok({ "x-inference-request-id": " ", "x-request-id": "req-fb", "x-venice-model-id": "" }),
		});
		assert.equal(fallback.stopReason, "stop");
		assert.equal(fallback.responseId, "req-fb");
		assert.equal(fallback.usage?.cost.total, 0.01);
		assert.equal(fallback.output.length, 1);

		const dirty422 = await api.generateImages(model, context, {
			...auth,
			fetch: async () => Response.json({
				error: "Rejected", suggested_prompt: "a\n\tkite\u0007", recommended_model: " ", inference_request_id: "",
			}, { status: 422, headers: { "x-request-id": "req-hdr" } }),
		});
		assert.equal(dirty422.responseId, "req-hdr");
		assert.match(dirty422.errorMessage!, /suggested_prompt: a kite/);
		assert.doesNotMatch(dirty422.errorMessage!, /recommended_model|inference_request_id|\n|\u0007/);
	});

	it("counts a billed rejection even on error without retrying or changing models", async (t) => {
		for (const refunded of [false, true, undefined]) {
			const fetch = t.mock.fn(async () => Response.json({
				error: "Rejected", credits_refunded: refunded, retryable: true, suggested_prompt: "a kite",
				recommended_model: "another", inference_request_id: "req-2", venice_request_id: "req-3",
			}, { status: 422 }));
			const result = await veniceImages(new Keyring()).generateImages(editor, { input: [image, prompt, image] }, { ...auth, fetch });
			assert.equal(fetch.mock.callCount(), 1);
			assert.equal(result.stopReason, "error");
			assert.match(result.errorMessage!, /422.*Rejected.*retryable: true.*a kite.*another.*req-2.*req-3/);
			assert.equal(result.responseId, "req-2");
			assert.equal(result.usage?.cost.total, refunded === false ? 0.03 : undefined);
		}
	});

	it("distinguishes scheduled deprecations from remaps and never charges an unknown successor at the old price", async () => {
		const api = veniceImages(new Keyring(), (id) => id === editor.id ? editor : undefined);
		const generate = (extra: Record<string, string>) => api.generateImages(model, context, { ...auth, fetch: async () => ok({
			"x-venice-deprecated": "true", "x-venice-deprecated-replacement": editor.id, ...extra,
		}) });
		const scheduled = await generate({ Sunset: "Fri, 15 Jan 2027 00:00:00 GMT", "x-venice-model-deprecation-warning": "Soon retired" });
		assert.equal(scheduled.usage?.cost.total, 0.01);
		assert.match(JSON.stringify(scheduled.output), /Soon retired/);
		const replaced = await generate({});
		assert.equal(replaced.usage?.cost.total, 0.02);
		assert.match(JSON.stringify(replaced.output), /served edit instead of cheap/);
		assert.equal((await generate({ "x-venice-model-id": "unknown" })).usage, undefined);
	});

	it("honors cancellation and the timeout during download, not just up to response headers", async () => {
		for (const cancel of [true, false]) {
			const controller = new AbortController();
			const keepAlive = setTimeout(() => controller.abort(), 1000);
			const result = await veniceImages(new Keyring()).generateImages(model, context, {
				...auth, signal: controller.signal, timeoutMs: 20,
				fetch: async (_url, init) => new Response(new ReadableStream({
					start(stream) {
						init!.signal!.addEventListener("abort", () => stream.error(init!.signal!.reason));
						if (cancel) controller.abort();
					},
				}), { headers: { "content-type": "image/webp" } }),
			});
			clearTimeout(keepAlive);
			assert.equal(result.stopReason, cancel ? "aborted" : "error");
			assert.match(result.errorMessage!, cancel ? /aborted/i : /timeout/i);
		}
	});

	it("rejects oversized JSON including encoding overhead before fetch", async (t) => {
		const fetch = t.mock.fn(async () => ok());
		const result = await veniceImages(new Keyring()).generateImages(editor, { input: [image, prompt, image] }, {
			...auth, fetch, onPayload: () => ({ images: ["A".repeat(32 * 1024 * 1024)] }),
		});
		assert.match(result.errorMessage!, /32 MiB/);
		assert.equal(fetch.mock.callCount(), 0);
	});
});

function catalog(url: URL) {
	const type = url.searchParams.get("type");
	const model_spec = {
		capabilities: { supportsFunctionCalling: true },
		constraints: { maxInputImages: 5, aspectRatios: ["1:1", "16:9"] },
		pricing: { generation: { usd: 0.01 }, inpaint: { usd: 0.02 } },
	};
	return Response.json({ data: [{ id: `test-${type}`, type, model_spec }] });
}

describe("Venice image integration", () => {
	it("restores image metadata offline, respects models.json overrides, and handles new models without metadata", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-venice-images-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const modelsPath = join(dir, "models.json");
		const modelsStorePath = join(dir, "models-store.json");
		const baseUrl = "https://gateway.example/v1/";
		const venice = {
			baseUrl, headers: { "X-Gateway": "gw" },
			models: [{ type: "image", id: "custom", api: "venice-image-generate" }],
			imageModelOverrides: {
				"test-image": { name: "Renamed", headers: { "X-Model": "override" } },
				"test-inpaint": { inputLimits: { images: { maxPerRequest: 1 } } },
			},
		};
		await writeFile(modelsPath, JSON.stringify({ providers: { venice } }));
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("venice", async () => ({ type: "api_key", key: "test-key" }));
		async function load(allowNetwork: boolean) {
			const runtime = await ModelRuntime.create({ credentials, modelsPath, modelsStorePath });
			const registry = new ModelRegistry(runtime);
			registry.registerProvider(createVeniceProvider({ getRegistry: () => registry }));
			const result = await registry.refresh({ providers: ["venice"], allowNetwork, force: true });
			assert.equal(result.errors.size, 0);
			return registry;
		}
		const calls: { url: string; headers: Headers; body?: Record<string, unknown> }[] = [];
		t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : undefined });
			return init?.method === "POST" ? ok() : catalog(new URL(url));
		});
		const online = await load(true);
		assert.equal(online.getModelsOfType("image", "venice").length, 3);
		assert.equal(online.getModelsOfType("chat", "venice").length, 1);
		const registry = await load(false);
		assert.equal(calls.length, 4);
		const generator = registry.findOfType("image", "venice", "test-image")!;
		assert.equal(generator.name, "Renamed");
		const edit = registry.findOfType("image", "venice", "test-inpaint")!;
		const invalid = await registry.generateImages(edit, { input: [prompt, image, image] });
		assert.match(invalid.errorMessage!, /at most 1/);
		assert.equal(calls.length, 4);
		assert.equal((await registry.generateImages(generator, context)).usage?.cost.total, 0.01);
		assert.equal(calls[4].headers.get("x-model"), "override");
		const custom = registry.findOfType("image", "venice", "custom")!;
		const result = await registry.generateImages(custom, context, { size: "2K", aspectRatio: "3:2" });
		assert.equal(result.stopReason, "stop", result.errorMessage ?? "expected custom image");
		assert.equal(result.usage, undefined);
		assert.deepEqual(calls[5].body, {
			model: "custom", prompt: "a red kite", resolution: "2K", aspect_ratio: "3:2", format: "webp", return_binary: true,
		});
		for (const call of calls) {
			assert.ok(call.url.startsWith(baseUrl));
			assert.equal(call.headers.get("x-gateway"), "gw");
			assert.equal(call.headers.get("authorization"), "Bearer test-key");
		}
	});

	it("discovers, generates and edits in Pi codemode, adding both successes and billed errors to the session cost", async (t) => {
		const calls: string[] = [];
		t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			if (url.pathname.endsWith("/models")) return catalog(url);
			calls.push(url.pathname);
			const body = JSON.parse(String(init?.body));
			if (body.images) return Response.json({ error: "rejected", credits_refunded: false }, { status: 422 });
			return ok();
		});
		const { session, faux } = await makeSession(t, ["+codemode"]);
		await session.modelRuntime.setRuntimeApiKey("venice", "test-key");
		const refreshed = await session.modelRuntime.refresh({ providers: ["venice"], allowNetwork: true, force: true });
		assert.equal(refreshed.errors.size, 0);
		const call = fauxToolCall("codemode", { code: `
			const list = await models.getAvailableOfType("image", "venice");
			const painter = list.find(m => m.venice.operation === "generate");
			const editor = list.find(m => m.venice.operation === "edit");
			const prompt = { type: "text", text: "a red kite" };
			const first = await models.generateImages(painter, { input: [prompt] }, { aspectRatio: painter.venice.aspectRatios[0] });
			const second = await models.generateImages(editor, { input: [prompt, first.output[0]] });
			image(second.output[0]);
			const last = await models.generateImages(editor, { input: [prompt, first.output[0], second.output[0]] });
			return last.errorMessage;
		` });
		faux.setResponses([fauxAssistantMessage(call, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		await session.prompt("Run the script");
		const result = session.messages.find((m) => m.role === "toolResult" && m.toolCallId === call.id);
		assert.ok(result?.role === "toolResult");
		const output = result.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
		const saved = /Image saved to (.+?\.webp) /.exec(output)?.[1];
		if (saved) t.after(() => rm(saved, { force: true }));
		assert.equal(result.isError, false, output);
		assert.ok(result.content.some((block) => block.type === "image"));
		assert.match(output, /422.*charged/);
		assert.deepEqual(calls, ["/api/v1/image/generate", "/api/v1/image/edit", "/api/v1/image/multi-edit"]);
		assert.equal(session.getSessionStats().cost, 0.05);
	});
});
