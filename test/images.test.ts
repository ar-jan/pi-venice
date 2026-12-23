import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toPiImageModel } from "../extensions/venice/catalog.ts";
import { veniceImages } from "../extensions/venice/images.ts";
import { Keyring } from "../extensions/venice/keyring.ts";
import { isolateKeyEnvironment } from "./helpers/keys.ts";

isolateKeyEnvironment();

const webp = "UklGRngAAABXRUJQVlA4IGwAAADQBgCdASqAAIAAPpFIoUylpCMiIIgAsBIJaW7hdKD9nAAAT4QabbEXiCo57Yi8QVHPbEXiCo57Yi8QVHPbEPAA/v6O8///a0P/Vof+rQ/lu/+1NiqnlrW8MsbQqHCkc0UtpdSStFRIQAAAAAA=";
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

	it("keeps blurred images but discards blocked and malformed successes", async () => {
		const api = veniceImages(new Keyring());
		const blurred = await api.generateImages(model, context, { ...auth, fetch: async () => ok({ "x-venice-is-blurred": "true" }) });
		assert.equal(blurred.stopReason, "stop");
		assert.deepEqual(blurred.output[0], image);
		assert.match(JSON.stringify(blurred.output[1]), /blurred/);
		for (const response of [ok({ "x-venice-is-content-violation": "true" }), Response.json({}),
			new Response("garbage", { headers: { "content-type": "image/webp" } })]) {
			const result = await api.generateImages(model, context, { ...auth, fetch: async () => response });
			assert.equal(result.stopReason, "error");
			assert.deepEqual(result.output, []);
			assert.equal(result.usage, undefined);
		}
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
		assert.match(result.errorMessage!, /byte limit/);
		assert.equal(fetch.mock.callCount(), 0);
	});
});
