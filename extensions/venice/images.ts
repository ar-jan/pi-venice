/** Native Venice generation and editing. One binary image per billed request. */
import {
	getIdentityHeaders,
	mergeHeaders,
	type AssistantImages,
	type ImageApi,
	type ImageModel,
	type ImagesOptions,
	type ProviderImages,
} from "@earendil-works/pi-ai";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { cleanText, extractVeniceErrorDetail } from "./augment.ts";
import type { VeniceImageModel } from "./image-model.ts";
import { buildImageRequest, imageUsage, MULTI_EDIT_MAX_BYTES } from "./image-request.ts";
import { type Keyring, runWithKeyRotation } from "./keyring.ts";
import { isPlainObject } from "./wire.ts";

type Lookup = (id: string) => VeniceImageModel | undefined;

function requestHeaders(model: VeniceImageModel, options: ImagesOptions): Headers {
	const headers = new Headers({ ...getIdentityHeaders(model, options.identity), "content-type": "application/json" });
	if (options.apiKey) headers.set("authorization", `Bearer ${options.apiKey}`);
	for (const [name, value] of Object.entries(options.headers ?? {})) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	return headers;
}

function errorDetail(raw: string, result: AssistantImages, usage: AssistantImages["usage"]): string {
	const details = [extractVeniceErrorDetail(raw)];
	let error: unknown;
	try {
		error = JSON.parse(raw);
	} catch {
		return details[0];
	}
	if (!isPlainObject(error)) return details[0];
	// Policy rejections after inference can still be billed. Non-policy 422s have no refund flag.
	if (error.credits_refunded === false) {
		details.push("charged");
		if (usage) result.usage = usage;
	} else if (error.credits_refunded === true) details.push("not charged");
	if (typeof error.retryable === "boolean") details.push(`retryable: ${error.retryable}`);
	for (const field of ["suggested_prompt", "recommended_model", "inference_request_id", "venice_request_id"]) {
		const value = error[field];
		if (typeof value === "string") details.push(`${field}: ${cleanText(value).slice(0, 300)}`);
	}
	if (typeof error.inference_request_id === "string") result.responseId = error.inference_request_id;
	return details.join("; ");
}

async function readImage(
	response: Response,
	result: AssistantImages,
	model: VeniceImageModel,
	lookup: Lookup,
	payload: unknown,
): Promise<AssistantImages> {
	const headers = response.headers;
	const id = headers.get("x-inference-request-id") ?? headers.get("x-request-id");
	if (id) result.responseId = id;
	// A scheduled model advertises its successor too, but only a retired model is remapped.
	const replacement = headers.get("x-venice-deprecated-replacement");
	const remapped = headers.get("x-venice-deprecated") === "true" && !headers.has("sunset") && !headers.has("deprecation");
	const served = headers.get("x-venice-model-id") ?? (remapped ? replacement : null) ?? model.id;
	const priced = served === model.id ? model : lookup(served);
	// A provider hook can replace the payload. Use the options actually sent; don't invent
	// a price for a different model, quality or paid add-ons outside this adapter's contract.
	let usage: AssistantImages["usage"];
	if (
		priced && isPlainObject(payload) && (payload.model ?? payload.modelId) === model.id &&
		!payload.enhance_prompt && !payload.enable_web_search && !payload.style_references &&
		(!payload.quality || payload.quality === priced.venice?.defaultQuality)
	) {
		const count = Array.isArray(payload.images) ? payload.images.length : payload.image ? 1 : 0;
		const size = typeof payload.resolution === "string" ? payload.resolution : undefined;
		usage = imageUsage(priced, size, count);
	}
	if (!response.ok) {
		result.stopReason = "error";
		const raw = await response.text();
		const detail = response.status === 422 ? errorDetail(raw, result, usage) : extractVeniceErrorDetail(raw);
		result.errorMessage = `Venice image: HTTP ${response.status}${detail ? `: ${detail}` : ""}`;
		return result;
	}
	if (headers.get("x-venice-is-content-violation") === "true") {
		throw new Error("Image blocked by content policy");
	}
	const mimeType = headers.get("content-type")?.split(";")[0].trim().toLowerCase();
	if (mimeType !== "image/webp" && mimeType !== "image/png" && mimeType !== "image/jpeg") {
		throw new Error(`Expected binary image data, got ${mimeType || "no content type"}`);
	}
	const data = Buffer.from(await response.arrayBuffer()).toString("base64");
	if (!getImageDimensions(data, mimeType)) throw new Error(`Invalid ${mimeType} response`);
	if (usage) result.usage = usage;
	result.output.push({ type: "image", data, mimeType });
	const warning = headers.get("x-venice-model-deprecation-warning");
	if (served !== model.id) {
		result.output.push({ type: "text", text: `Venice served ${served} instead of ${model.id}.` });
	} else if (warning) result.output.push({ type: "text", text: cleanText(warning) });
	if (headers.get("x-venice-is-blurred") === "true") {
		result.output.push({ type: "text", text: "Venice blurred this image with Safe Mode." });
	}
	return result;
}

export function veniceImages(keyring: Keyring, lookup: Lookup = () => undefined): ProviderImages {
	return {
		async generateImages(model, context, options = {}) {
			const result: AssistantImages = {
				api: model.api, provider: model.provider, model: model.id, output: [], stopReason: "stop", timestamp: Date.now(),
			};
			try {
				options.signal?.throwIfAborted();
				const { path, body } = buildImageRequest(model, context, options);
				const payload = (await options.onPayload?.(body, model)) ?? body;
				const serialized = JSON.stringify(payload);
				const bytes = Buffer.byteLength(serialized);
				if (path === "image/multi-edit" && bytes >= MULTI_EDIT_MAX_BYTES) {
					throw new Error("Multi-edit requests must be under 32 MiB, including base64 data");
				}
				if (model.inputLimits?.maxRequestBytes && bytes > model.inputLimits.maxRequestBytes) {
					throw new Error(`${path} exceeds the configured request byte limit`);
				}
				const timeout = AbortSignal.timeout(options.timeoutMs ?? 300_000);
				const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
				const headers = mergeHeaders(model.headers, options.headers);
				const url = `${model.baseUrl.replace(/\/+$/, "")}/${path}`;
				return await runWithKeyRotation<ImageModel<ImageApi>, ImagesOptions, AssistantImages>(
					keyring, { ...options, signal, headers }, async (attempt) => {
						signal.throwIfAborted();
						const response = await (attempt.fetch ?? globalThis.fetch)(url, {
							method: "POST",
							headers: requestHeaders(model, attempt),
							body: serialized,
							signal,
							redirect: "error",
						});
						try {
							await attempt.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) }, model);
							signal.throwIfAborted();
							return await readImage(response, { ...result }, model, lookup, payload);
						} finally {
							if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
						}
					},
				);
			} catch (error) {
				result.stopReason = options.signal?.aborted ? "aborted" : "error";
				result.errorMessage = `Venice image: ${error instanceof Error ? error.message : String(error)}`;
				return result;
			}
		},
	};
}
