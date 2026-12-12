/**
 * Usage accounting for Venice chat streams and Augment tools.
 *
 * Venice reports cache writes as `prompt_tokens_details.cache_creation_input_tokens`, while pi's
 * OpenAI-completions adapter reads `prompt_tokens_details.cache_write_tokens`. The adapter therefore
 * counts written tokens as plain input and reports no cache-write cost. Wrapping the stream moves
 * them onto `cacheWrite` and recomputes the cost before pi sees each event.
 *
 * Venice also reports what it billed, as a top-level `cost` on the final usage chunk. That total is
 * what pi shows, because a catalog estimate from token counts misses charges outside the token
 * prices: web search adds about $0.01 a request, so a search turn can cost 20 times its tokens. The
 * per-category amounts stay catalog estimates (see applyVeniceReportedCost).
 */
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	calculateCost,
	createAssistantMessageEventStream,
	type Model,
	type Usage,
} from "@earendil-works/pi-ai";
import { isPlainObject } from "./wire.ts";

/** What the provider's raw chunks reported for the current request beyond what the adapter parses. */
export interface UsageObservation {
	/** Cache-write tokens (Venice's `cache_creation_input_tokens`). */
	writes: number;
	/** Billed cost in dollars, once the final usage chunk has arrived. */
	billed?: number;
}

export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * Cache-write tokens on a raw provider chunk, or `undefined` when the adapter already maps them.
 * Venice sends `prompt_tokens_details.cache_creation_input_tokens` and mirrors it at the top level.
 */
function rawCacheWrites(chunk: unknown): number | undefined {
	if (!isPlainObject(chunk) || !isPlainObject(chunk.usage)) return undefined;
	const usage = chunk.usage;
	const details = isPlainObject(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined;
	// A provider that sends `cache_write_tokens` needs no correction, and counting both would double it.
	if (details && typeof details.cache_write_tokens === "number") return undefined;
	const writes = details?.cache_creation_input_tokens ?? usage.cache_creation_input_tokens;
	return typeof writes === "number" && writes > 0 ? writes : undefined;
}

/**
 * The billed cost on a raw chunk, from Venice's top-level `cost`: a USD part (bundled credits
 * included as USD) and a DIEM part. Venice prices DIEM one to one with USD (every catalog price lists
 * the same `usd` and `diem` amount), so their sum is the request's cost in the dollars pi shows.
 * `undefined` when the chunk has no cost or any part is not a finite, non-negative number.
 */
function rawBilledCost(chunk: unknown): number | undefined {
	if (!isPlainObject(chunk) || !isPlainObject(chunk.cost)) return undefined;
	const parts = [chunk.cost.usd, chunk.cost.diem].filter((part) => part !== undefined);
	if (parts.length === 0) return undefined;
	let total = 0;
	for (const part of parts) {
		if (typeof part !== "number" || !Number.isFinite(part) || part < 0) return undefined;
		total += part;
	}
	return total;
}

export function observeUsage(chunk: unknown, observation: UsageObservation): void {
	const writes = rawCacheWrites(chunk);
	if (writes !== undefined && writes > observation.writes) observation.writes = writes;
	const billed = rawBilledCost(chunk);
	if (billed !== undefined) observation.billed = billed;
}

/**
 * Move the observed write tokens off `input` and onto `cacheWrite`, then recompute the cost with the
 * model's rates (Venice bills writes above plain input on Claude). Idempotent: usage that already
 * reports writes is left alone, so forwarding an object on several events patches it once.
 */
export function applyVeniceCacheWriteUsage(usage: Usage, model: Model<Api>, writes: number): void {
	if (writes <= 0 || usage.cacheWrite > 0) return;
	const moved = Math.min(writes, usage.input);
	if (moved <= 0) return;
	usage.input -= moved;
	usage.cacheWrite = moved;
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	calculateCost(model, usage);
}

/**
 * Make Venice's billed cost the usage total, as pi's types define it ("provider-reported billed cost
 * when supported, otherwise the catalog estimate") and as pi's adapter does for OpenRouter. The
 * per-category amounts keep their catalog estimates, so they can sum to less than the total when
 * Venice bills extras such as web search. Idempotent; without a reported cost the estimate stays.
 */
export function applyVeniceReportedCost(usage: Usage, billed: number | undefined): void {
	if (billed === undefined) return;
	usage.cost.total = billed;
	usage.cost.totalFromProvider = true;
}

/**
 * Convert a provider-reported Venice `cost: { usd?, diem? }` object into a Pi `Usage` entry, if
 * present. Venice's experimental `/augment/*` endpoints currently omit `cost`, in which case this
 * returns `undefined` rather than fabricating a hardcoded estimate.
 */
export function extractBilledUsage(payload: Record<string, unknown>): Usage | undefined {
	const billed = rawBilledCost(payload);
	if (billed === undefined) return undefined;
	const usage = emptyUsage();
	applyVeniceReportedCost(usage, billed);
	return usage;
}

function eventMessage(event: AssistantMessageEvent): AssistantMessage {
	if (event.type === "done") return event.message;
	if (event.type === "error") return event.error;
	return event.partial;
}

/**
 * Forward a provider stream, correcting usage just before each event reaches pi: cache-write tokens
 * first (which recomputes the estimate), then the billed total. The events carry the adapter's own
 * message objects, so the same correction also reaches the final `done`/`error` message and pi's
 * cost accounting.
 */
export function withVeniceUsage(
	stream: AssistantMessageEventStream,
	model: Model<Api>,
	observation: UsageObservation,
): AssistantMessageEventStream {
	const forwarded = createAssistantMessageEventStream();
	let last: AssistantMessage | undefined;
	void (async () => {
		try {
			for await (const event of stream) {
				last = eventMessage(event);
				const usage = last.usage;
				applyVeniceCacheWriteUsage(usage, model, observation.writes);
				applyVeniceReportedCost(usage, observation.billed);
				forwarded.push(event);
			}
		} catch (error) {
			// pi waits for a terminal event to resolve the response. Adapters emit one themselves, so
			// this only covers a stream that threw without ending.
			const failed: AssistantMessage = {
				...(last ?? {
					role: "assistant",
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: emptyUsage(),
					timestamp: Date.now(),
				}),
				stopReason: "error",
				errorMessage: error instanceof Error ? error.message : String(error),
			};
			forwarded.push({ type: "error", reason: "error", error: failed });
		} finally {
			forwarded.end();
		}
	})();
	return forwarded;
}
