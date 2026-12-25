/**
 * API-key failover for Venice.
 *
 * Pi stores one credential per provider, so a request carries a single key: the stored
 * `/login venice` credential or `VENICE_API_KEY`. Venice answers a request whose key has no
 * USD/DIEM balance left with HTTP 402 (`INSUFFICIENT_BALANCE`) before any stream content.
 *
 * This wrapper turns that failure into a transparent retry on the next key. Normal requests keep
 * their key and callbacks; only a response with HTTP status 402 switches keys. The status comes from
 * `onResponse`, which pi calls for error responses too since 1.6.1 (earlier versions report only
 * successful ones, so they never rotate). Error text is never matched: balance wording inside a
 * response that already streams, or an unrelated error that mentions 402, leaves the key alone. The
 * switched key is remembered for the process lifetime, so later requests do not hit the exhausted key
 * again.
 *
 * Fallback keys come from numbered variables `VENICE_API_KEY_2`, `VENICE_API_KEY_3`, ... in the
 * host's environment (host.ts) or a provider-scoped `env` entry in auth.json. By default the primary key is
 * used first; `/venice-key` can start from any configured key and remembers that choice.
 *
 * A key reaches Venice through `apiKey`, or through an `Authorization: Bearer <key>` header when
 * Pi's `authHeader` setting copies the resolved key into one. That header outranks `apiKey` in the
 * adapter, so it is switched along with the key. A request authenticated by any other
 * `Authorization` value is forwarded as is: switching keys could not change its credential.
 */

import { createHash } from "node:crypto";
import type {
	Api,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	ClassifierApi,
	ClassifierModel,
	ClassifierOptions,
	ClassifierResult,
	Model,
	ProviderClassifier,
	ProviderEnv,
	ProviderHeaders,
	ProviderRequestOptions,
	ProviderStreams,
	StreamOptions,
} from "@earendil-works/pi-ai";
import { host } from "./host.ts";
import { forwardToTerminal, type TerminalEvent } from "./stream.ts";
import { emptyUsage } from "./usage.ts";

/** Neutral wording: how to add a key differs per host. */
export const NO_KEY_ERROR = "No Venice API key is configured";

export const FALLBACK_KEY_PREFIX = "VENICE_API_KEY_";
const FALLBACK_KEY_RE = /^VENICE_API_KEY_(\d+)$/;

/** Indices are 2 and up: index 1 is the primary key's `VENICE_API_KEY`. */
export function fallbackIndex(name: string): number | undefined {
	const match = FALLBACK_KEY_RE.exec(name);
	if (!match) return undefined;
	const index = Number(match[1]);
	return index >= 2 ? index : undefined;
}

/**
 * The HTTP status of a request whose key cannot pay for it. Venice documents three codes with it:
 * `INSUFFICIENT_BALANCE`, `API_KEY_DIEM_SPEND_LIMIT_EXCEEDED`, and
 * `API_KEY_USD_SPEND_LIMIT_EXCEEDED`. Any other 402 is Venice's payment path too, so the status
 * alone decides: narrower than "any error" and broad enough for new balance codes.
 */
const PAYMENT_REQUIRED = 402;

/**
 * Fallback keys in index order. A provider-scoped value (auth.json `env`) wins over the process
 * environment for the same index; each value may be a comma- or whitespace-separated list.
 */
function fallbackKeys(env: ProviderEnv | undefined): string[] {
	const byIndex = new Map<number, string>();
	for (const source of [env, host().env]) {
		for (const [name, value] of Object.entries(source ?? {})) {
			const index = fallbackIndex(name);
			if (index !== undefined && typeof value === "string" && !byIndex.has(index)) byIndex.set(index, value);
		}
	}
	return [...byIndex.entries()]
		.sort(([a], [b]) => a - b)
		.flatMap(([, value]) =>
			value
				.split(/[\s,]+/)
				.map((key) => key.trim())
				.filter((key) => key.length > 0),
		);
}

/** The next free `VENICE_API_KEY_N` index, considering auth.json env and the process env. */
export function nextFallbackIndex(env: ProviderEnv | undefined): number {
	const used = new Set<number>();
	for (const source of [env, host().env]) {
		for (const name of Object.keys(source ?? {})) {
			const index = fallbackIndex(name);
			if (index !== undefined) used.add(index);
		}
	}
	let index = 2;
	while (used.has(index)) index++;
	return index;
}

/** Primary key first, then configured fallbacks, without duplicates. */
export function candidateKeys(primary: string | undefined, env: ProviderEnv | undefined): string[] {
	return [...new Set([primary, ...fallbackKeys(env)].filter((key): key is string => Boolean(key)))];
}

/**
 * Which key to use next. State is process-wide because auth resolution returns the primary key for
 * every request; the wrapper has to remember both the user's choice and any failover.
 *
 * `preferred` is the user's selection, persisted across runs. `active` is the key currently in use
 * and may have moved on after a 402. An all-keys-failed request drops `active` back to `preferred`.
 */
export class Keyring {
	private active: string | undefined;
	private preferredHash: string | undefined;

	constructor(preferredHash?: string) {
		this.preferredHash = preferredHash;
	}

	select(keys: readonly string[]): string | undefined {
		if (this.active && keys.includes(this.active)) return this.active;
		if (this.preferredHash) {
			const preferred = keys.find((key) => keyFingerprint(key) === this.preferredHash);
			if (preferred) return (this.active = preferred);
		}
		return (this.active = keys[0]);
	}

	/** Next key after `from`, or undefined when `from` was the last candidate. */
	rotate(keys: readonly string[], from: string): string | undefined {
		const index = keys.indexOf(from);
		if (index < 0 || index + 1 >= keys.length) return undefined;
		return (this.active = keys[index + 1]);
	}

	/** Make `key` the user's choice from now on, including after a restart. */
	choose(key: string): void {
		this.active = key;
		this.preferredHash = keyFingerprint(key);
	}

	/** Forget the current failover, so the next request tries the user's preferred key again. */
	reset(): void {
		this.active = undefined;
	}
}

export function keyFingerprint(key: string): string {
	return createHash("sha256").update(key).digest("hex");
}

type StreamErrorEvent = Extract<AssistantMessageEvent, { type: "error" }>;

function errorEvent(message: string): StreamErrorEvent {
	return {
		type: "error",
		reason: "error",
		error: {
			role: "assistant",
			content: [],
			api: "openai-completions",
			provider: "venice",
			model: "unknown",
			usage: emptyUsage(),
			stopReason: "error",
			errorMessage: message,
			timestamp: Date.now(),
		},
	};
}

interface TrackedAttempt<T> {
	options: T;
	lastStatus(): number | undefined;
}

type KeyedOptions = { apiKey?: string; headers?: ProviderHeaders };

/** Build one attempt's options for `key`, tracking the HTTP status of its final completed response. */
function trackedAttemptOptions<TModel, T extends ProviderRequestOptions<TModel>>(
	options: T | undefined,
	key: string,
	baseFetch: typeof globalThis.fetch,
): TrackedAttempt<T> {
	let lastStatus: number | undefined;
	return {
		options: {
			...withApiKey(options, key),
			fetch: (input, init) => {
				// A transport failure on Pi's retry has no onResponse callback.
				lastStatus = undefined;
				return baseFetch(input, init);
			},
			onResponse: async (response, model) => {
				const { status } = response;
				await options?.onResponse?.(response, model);
				lastStatus = status;
			},
		} as T,
		lastStatus: () => lastStatus,
	};
}

/** Advance to the next candidate key after a 402 error, or reset when every key failed. */
export function nextKeyOnPaymentRequired(
	keyring: Keyring,
	keys: readonly string[],
	key: string,
	status: number | undefined,
	isError: boolean,
	signal: AbortSignal | undefined,
): string | undefined {
	if (status !== PAYMENT_REQUIRED || !isError || signal?.aborted) return undefined;
	const next = keyring.rotate(keys, key);
	if (!next) keyring.reset();
	return next;
}

/**
 * Drive one request, retrying on a different key when its final HTTP attempt fails with a 402.
 * The adapter reports that response before forwarding any stream events.
 */
function rotatedAttempt<T extends StreamOptions>(
	options: T | undefined,
	keyring: Keyring,
	produce: (options: T | undefined) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	if (authorizedOutsideKey(options)) return produce(options);

	const out = host().createAssistantMessageEventStream();
	const keys = candidateKeys(options?.apiKey, options?.env);
	const first = keyring.select(keys);
	if (!first) {
		// Pi only calls a provider with a resolved key; keep the failure explicit if that changes.
		out.push(errorEvent(NO_KEY_ERROR));
		out.end();
		return out;
	}

	const baseFetch = options?.fetch ?? globalThis.fetch;
	void (async () => {
		let key = first;
		for (;;) {
			const tracked = trackedAttemptOptions<Model<Api>, T>(options, key, baseFetch);
			let attempt: AssistantMessageEventStream;
			try {
				attempt = produce(tracked.options);
			} catch (thrown) {
				out.push(errorEvent(thrown instanceof Error ? thrown.message : String(thrown)));
				out.end();
				return;
			}

			let terminal: TerminalEvent;
			try {
				terminal = await forwardToTerminal(attempt, (event) => out.push(event));
			} catch (thrown) {
				terminal = errorEvent(thrown instanceof Error ? thrown.message : String(thrown));
			}
			if (terminal.type === "error") {
				const next = nextKeyOnPaymentRequired(
					keyring,
					keys,
					key,
					tracked.lastStatus(),
					terminal.reason === "error",
					options?.signal,
				);
				if (next) {
					key = next;
					continue;
				}
			}
			out.push(terminal);
			out.end();
			return;
		}
	})();

	return out;
}

function classifierError(model: ClassifierModel<ClassifierApi>, message: string): ClassifierResult {
	return {
		api: model.api,
		provider: model.provider,
		model: model.id,
		answers: {},
		stopReason: "error",
		errorMessage: message,
		timestamp: Date.now(),
	};
}

function authorizationHeaders(headers: ProviderHeaders | undefined): [string, string | null][] {
	return Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() === "authorization");
}

function bearerToken(value: string | null): string | undefined {
	return value === null ? undefined : /^bearer\s+(\S+)\s*$/i.exec(value)?.[1];
}

/**
 * Whether an `Authorization` header (or a `null` that suppresses it) decides the credential instead
 * of the resolved key. Switching `apiKey` would resend that same credential.
 */
export function authorizedOutsideKey(options: KeyedOptions | undefined): boolean {
	return authorizationHeaders(options?.headers).some(([, value]) => !options?.apiKey || bearerToken(value) !== options.apiKey);
}

/** Options that authenticate with `apiKey`, including a header Pi's `authHeader` built from the resolved key. */
function withApiKey<T extends KeyedOptions>(options: T | undefined, apiKey: string): T {
	const headers = options?.headers;
	if (!headers || apiKey === options?.apiKey || authorizationHeaders(headers).length === 0) {
		return { ...options, apiKey } as T;
	}
	const switched = Object.fromEntries(
		Object.entries(headers).map(([name, value]) => [
			name,
			name.toLowerCase() === "authorization" ? `Bearer ${apiKey}` : value,
		]),
	);
	return { ...options, apiKey, headers: switched } as T;
}

/** Wrap a provider's streams so an HTTP 402 on one key transparently retries the next key. */
export function withKeyRotation(api: ProviderStreams, keyring: Keyring = new Keyring()): ProviderStreams {
	return {
		...api,
		stream: (model, context, options) =>
			rotatedAttempt(options, keyring, (attempt) => api.stream(model, context, attempt)),
		streamSimple: (model, context, options) =>
			rotatedAttempt(options, keyring, (attempt) => api.streamSimple(model, context, attempt)),
	};
}

/** Classifiers and images return one result. Only an observed HTTP 402 can replay the request. */
export async function runWithKeyRotation<TModel, T extends ProviderRequestOptions<TModel>, R extends { stopReason: string }>(
	keyring: Keyring,
	options: T,
	send: (attempt: T) => Promise<R>,
): Promise<R> {
	if (authorizedOutsideKey(options)) return send(options);
	const keys = candidateKeys(options.apiKey, options.env);
	let key = keyring.select(keys);
	if (!key) throw new Error(NO_KEY_ERROR);
	const baseFetch = options.fetch ?? globalThis.fetch;
	for (;;) {
		const tracked = trackedAttemptOptions<TModel, T>(options, key, baseFetch);
		const result = await send(tracked.options);
		const next = nextKeyOnPaymentRequired(keyring, keys, key, tracked.lastStatus(), result.stopReason === "error", options.signal);
		if (!next) return result;
		key = next;
	}
}

/** Wrap a classifier so an HTTP 402 on one key transparently retries the next key. */
export function withClassifierKeyRotation(
	classifier: ProviderClassifier,
	keyring: Keyring = new Keyring(),
): ProviderClassifier {
	return {
		classify: async (model, context, options) => {
			try {
				return await runWithKeyRotation<ClassifierModel<ClassifierApi>, ClassifierOptions, ClassifierResult>(
					keyring, options ?? {}, (attempt) => classifier.classify(model, context, attempt),
				);
			} catch (thrown) {
				return classifierError(model, thrown instanceof Error ? thrown.message : String(thrown));
			}
		},
	};
}
