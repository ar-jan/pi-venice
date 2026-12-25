/**
 * Transport for Venice's `/augment/*` endpoints (web search and scraping).
 *
 * - Key rotation follows key-rotation.ts's 402 policy (`authorizedOutsideKey`,
 *   `nextKeyOnPaymentRequired`), including resetting on exhaustion and skipping rotation when an
 *   external `Authorization` header authenticates the request. Supports both JSON and replayable
 *   `FormData` bodies (for future multipart uploads such as `/augment/text-parser`).
 * - Structured output is bounded without splitting UTF-16 surrogate pairs.
 */
import type { ProviderEnv, ProviderHeaders } from "@earendil-works/pi-ai";
import { authorizedOutsideKey, candidateKeys, type Keyring, nextKeyOnPaymentRequired } from "./key-rotation.ts";
import { isPlainObject, parseVeniceError } from "./wire.ts";

/** Upper bound for `structuredContent` text returned to `codemode` scripts (matches Pi's `bash` tool). */
export const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;

export const NO_VENICE_KEY_ERROR = "No Venice API key configured. Run /login venice or set VENICE_API_KEY.";

export interface VeniceEndpoint {
	baseUrl: string;
	apiKey?: string;
	headers?: ProviderHeaders;
	env?: ProviderEnv;
}

export type AugmentBody =
	| { kind: "json"; data: unknown }
	| { kind: "formData"; create: () => FormData };

export interface AugmentRequestOptions {
	body: AugmentBody;
	action: string;
	endpoint: VeniceEndpoint;
	keyring: Keyring;
	timeoutMs: number;
	signal?: AbortSignal;
	fetch?: typeof globalThis.fetch;
}

/** What a caller of one endpoint chooses; the endpoint's function supplies the body and action. */
export type AugmentCallOptions = Omit<AugmentRequestOptions, "body" | "action" | "timeoutMs"> & { timeoutMs?: number };

function buildRequestHeaders(
	endpoint: VeniceEndpoint,
	bodyKind: AugmentBody["kind"],
	bearerKey: string | undefined,
): Headers {
	const headers = new Headers({ accept: "application/json" });
	if (bodyKind === "json") headers.set("content-type", "application/json");
	for (const [name, value] of Object.entries(endpoint.headers ?? {})) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	if (bearerKey !== undefined) {
		headers.set("authorization", `Bearer ${bearerKey}`);
	}
	return headers;
}

function formatTimeout(timeoutMs: number): string {
	return timeoutMs >= 1000 && timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}s` : `${timeoutMs}ms`;
}

function abortOrTimeoutError(
	action: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	timeout: AbortController,
): Error | undefined {
	if (signal?.aborted) {
		return signal.reason instanceof Error ? signal.reason : new Error(`${action} cancelled`);
	}
	if (timeout.signal.aborted) {
		return new Error(`${action} timed out after ${formatTimeout(timeoutMs)}`);
	}
	return undefined;
}

async function formatVeniceHttpError(
	action: string,
	response: Response,
	signal: AbortSignal | undefined,
	timeout: AbortController,
	timeoutMs: number,
): Promise<string> {
	let rawText = "";
	try {
		rawText = await response.text();
	} catch {
		const aborted = abortOrTimeoutError(action, timeoutMs, signal, timeout);
		if (aborted) throw aborted;
		// Ignore other body read failures; status code still identifies the failure.
	}
	const { detail } = parseVeniceError(rawText);
	return detail ? `${action} failed (HTTP ${response.status}): ${detail}` : `${action} failed (HTTP ${response.status})`;
}

/**
 * Send a `POST` request to a Venice `/augment/*` endpoint, rotating API keys on HTTP 402.
 *
 * Non-402 errors (including 502) are never retried automatically because augment endpoints are
 * billed per request.
 */
export async function postVeniceAugmentJson(
	path: string,
	options: AugmentRequestOptions,
): Promise<Record<string, unknown>> {
	const { body, action, endpoint, keyring, timeoutMs, signal } = options;
	const baseFetch = options.fetch ?? globalThis.fetch;
	const normalizedPath = path.startsWith("/") ? path : `/${path}`;
	const url = `${endpoint.baseUrl}${normalizedPath}`;
	const outsideKey = authorizedOutsideKey(endpoint);

	let keys: string[] = [];
	let key: string | undefined;
	if (!outsideKey) {
		keys = candidateKeys(endpoint.apiKey, endpoint.env);
		key = keyring.select(keys);
		if (!key) throw new Error(NO_VENICE_KEY_ERROR);
	}

	const serializedJson = body.kind === "json" ? JSON.stringify(body.data) : undefined;

	for (;;) {
		if (signal?.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new Error(`${action} cancelled`);
		}

		const headers = buildRequestHeaders(endpoint, body.kind, outsideKey ? undefined : key);
		const requestBody: BodyInit = body.kind === "json" ? serializedJson! : body.create();

		const timeout = new AbortController();
		const timer = setTimeout(() => {
			timeout.abort(new DOMException(`${action} timed out after ${formatTimeout(timeoutMs)}`, "TimeoutError"));
		}, timeoutMs);
		timer.unref?.();
		const requestSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;

		try {
			let response: Response;
			try {
				response = await baseFetch(url, {
					method: "POST",
					headers,
					body: requestBody,
					signal: requestSignal,
				});
			} catch (error) {
				const aborted = abortOrTimeoutError(action, timeoutMs, signal, timeout);
				if (aborted) throw aborted;
				throw new Error(`${action} failed: ${error instanceof Error ? error.message : String(error)}`);
			}

			if (!response.ok) {
				const aborted = abortOrTimeoutError(action, timeoutMs, signal, timeout);
				if (aborted) throw aborted;
				if (!outsideKey && key !== undefined) {
					const next = nextKeyOnPaymentRequired(keyring, keys, key, response.status, true, signal);
					if (next) {
						await response.body?.cancel().catch(() => {});
						key = next;
						continue;
					}
				}
				throw new Error(await formatVeniceHttpError(action, response, signal, timeout, timeoutMs));
			}

			let parsed: unknown;
			try {
				parsed = await response.json();
			} catch {
				const aborted = abortOrTimeoutError(action, timeoutMs, signal, timeout);
				if (aborted) throw aborted;
				throw new Error(`${action} failed: Venice returned invalid JSON`);
			}
			if (!isPlainObject(parsed)) {
				throw new Error(`${action} failed: Venice returned an unexpected JSON response`);
			}
			return parsed;
		} finally {
			clearTimeout(timer);
		}
	}
}

/**
 * Cap a string at `maxBytes` UTF-8 bytes without splitting a multi-byte character or UTF-16
 * surrogate pair. Used for `structuredContent` returned to `codemode` scripts.
 */
export function truncateStructuredText(
	text: string,
	maxBytes: number = STRUCTURED_OUTPUT_MAX_BYTES,
): { content: string; truncated: boolean } {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) {
		return { content: text, truncated: false };
	}
	const buf = Buffer.from(text, "utf8");
	let end = maxBytes;
	// `buf[end]` is the first excluded byte. Back up while it is a UTF-8 continuation byte
	// (10xxxxxx) so `subarray(0, end)` always ends on a complete code point boundary.
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
	return { content: buf.subarray(0, end).toString("utf8"), truncated: true };
}
