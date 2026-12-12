/**
 * Venice request defaults, applied to the final request body.
 *
 * Pi merges sampling parameters one level deep: the last of the model's `samplingParams`, the
 * thinking level's override, and the request's `samplingParams` that sets `venice_parameters`
 * replaces it whole. Merging `venice_parameters` here, key by key and after pi has assembled the
 * body, keeps the extension default and every user layer together.
 *
 * Thinking is turned off with `venice_parameters.disable_thinking` for the models whose entry
 * offers "off" without a wire value (see DISABLE_THINKING_MODELS in thinking.ts). Models that list a
 * `"none"` effort, or are verified to honor it unlisted (NONE_EFFORT_MODELS), keep sending
 * `reasoning_effort: "none"`; on the rest the toggle only strips the reasoning text while still
 * billing it, so they do not offer "off".
 *
 * Claude caches only up to cache breakpoints, which Venice places itself. Its placement now covers
 * the whole prompt, including a `developer` message and the newest tool result, so each turn is
 * written to the cache once and read back by the next request (measured against the live API on
 * 2026-11-20). On 2026-11-02 it did not: Venice's breakpoints stopped at the second-to-last user
 * turn (tool results count as user turns), so every tool result was billed as uncached input and
 * then written to the cache on the next request, and a `developer` message got none. Requests to
 * Claude still carry breakpoints of their own on the instruction message and the last turn (see
 * withCacheBreakpoints). They no longer change what Venice bills, and keep caching intact if
 * Venice's placement regresses.
 *
 * Venice rejects a message string that contains a NUL byte (U+0000) with HTTP 400, "String must
 * not contain null bytes"; every other control character is accepted. A NUL in one message therefore
 * fails not only that turn but every later request in the session, because pi replays the whole
 * transcript each time. Tool results are the usual source, in either of two ways: a command that
 * reads a binary file (`cat` of an executable), or a program whose stdout carries raw bytes (e.g.
 * printing a decoded blob). Such bytes are dropped from `messages` before sending.
 *
 * Venice accepts at most 64 images across a request. Neither the Models API nor the docs state this;
 * it is known only from the errors: HTTP 400 "invalid_media: Request exceeds media count limit",
 * then "Too many images: 65 (max 64)". (`capabilities.maxImages`, usually 10, behaves as a per-message
 * limit.) Pi replays every image ever read or attached on every later request, so a screenshot-driven
 * session fails each turn once it holds 65 images. The oldest images are therefore replaced with a
 * text placeholder before sending (see limitImages), in blocks rather than one at a time so the
 * request prefix, and with it the prompt cache, stays stable between evictions.
 */

import type {
	Api,
	Model,
	ModelThinkingLevel,
	OpenAICompletionsCompat,
	OpenAICompletionsOptions,
	ProviderEnv,
	ProviderStreams,
	SamplingParams,
	StreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import { observeUsage, type UsageObservation, withVeniceUsage } from "./usage.ts";
import { isPlainObject } from "./wire.ts";

export { applyVeniceCacheWriteUsage, applyVeniceReportedCost, withVeniceUsage } from "./usage.ts";

/** Venice keeps the first 64 characters, like OpenAI. */
const PROMPT_CACHE_KEY_MAX_LENGTH = 64;

/** Venice rejects a request carrying more images than this, across all messages (observed, undocumented). */
export const VENICE_MAX_IMAGES_PER_REQUEST = 64;

/** Images over the limit are omitted in blocks of this size (capped at the limit itself). */
const IMAGE_OMIT_BLOCK = 32;

const NUL = "\u0000";

/** pi-ai's `clampThinkingLevel`, passed in so this module does not import the model catalog. */
export type ClampThinkingLevel = (model: Model<Api>, level: ModelThinkingLevel) => ModelThinkingLevel;

export interface VeniceRequestContext {
	sessionId?: string;
	cacheRetention?: StreamOptions["cacheRetention"];
	env?: ProviderEnv;
	/** User `venice_parameters` values in pi's merge order: model, thinking level, request. */
	veniceParameterLayers?: readonly unknown[];
	/** The effective thinking level is off, so ask Venice to disable and strip reasoning. */
	disableThinking?: boolean;
	/** The model needs explicit cache breakpoints (Claude); skipped when prompt caching is off. */
	cacheBreakpoints?: boolean;
	/** Images allowed across the request; defaults to VENICE_MAX_IMAGES_PER_REQUEST. */
	maxImagesPerRequest?: number;
	maxImagesPerMessage?: number;
	/** Pi also encodes images from tool results as user messages on the wire. */
	lastMessageRole?: TranscriptContext["messages"][number]["role"];
	/** The model's `compat.promptCacheKeyMode`; "disabled" omits `prompt_cache_key`. */
	promptCacheKeyMode?: OpenAICompletionsCompat["promptCacheKeyMode"];
}

/** Same resolution as pi's adapters: explicit option, then PI_CACHE_RETENTION=long, else short. */
function resolveCacheRetention(context: VeniceRequestContext): "none" | "short" | "long" {
	if (context.cacheRetention) return context.cacheRetention;
	const fromEnv = context.env?.PI_CACHE_RETENTION || process.env.PI_CACHE_RETENTION;
	return fromEnv === "long" ? "long" : "short";
}

/**
 * The session's cache key, added here rather than with `compat.promptCacheKeyMode: "enabled"`, which
 * would make pi send the same key: compat is cached in models-store.json, which print mode only
 * reads, so entries cached without the flag would send no key, and pi before 1.5.1 ignores it.
 * A "disabled" mode (set through `modelOverrides`) is honored, as pi's own adapters do.
 */
function promptCacheKey(context: VeniceRequestContext): string | undefined {
	if (!context.sessionId || context.promptCacheKeyMode === "disabled") return undefined;
	if (resolveCacheRetention(context) === "none") return undefined;
	return Array.from(context.sessionId).slice(0, PROMPT_CACHE_KEY_MAX_LENGTH).join("");
}

// =============================================================================
// Claude cache breakpoints
// =============================================================================

/** A fresh object per breakpoint, so a later payload hook cannot change them all at once. */
const ephemeralCache = () => ({ type: "ephemeral" });

/** Claude caches only up to breakpoints (now placed by Venice too); other backends need none. */
function usesExplicitCacheBreakpoints(model: Model<Api>): boolean {
	return model.id.startsWith("claude-");
}

/**
 * A copy of `message` whose last text part carries a breakpoint, or `undefined` when it has no text
 * to mark. A string content becomes a single text part. An existing `cache_control` is kept.
 */
function withTextBreakpoint(message: Record<string, unknown>): Record<string, unknown> | undefined {
	const { content } = message;
	if (typeof content === "string") {
		return content.length > 0
			? { ...message, content: [{ type: "text", text: content, cache_control: ephemeralCache() }] }
			: undefined;
	}
	if (!Array.isArray(content)) return undefined;
	for (let i = content.length - 1; i >= 0; i--) {
		const part = content[i];
		if (!isPlainObject(part) || part.type !== "text") continue;
		if (part.cache_control !== undefined) return message;
		const parts = [...content];
		parts[i] = { ...part, cache_control: ephemeralCache() };
		return { ...message, content: parts };
	}
	return undefined;
}

/**
 * Place Claude cache breakpoints on the instruction message and the last turn. Venice now places
 * equivalent ones itself, so these are a safeguard against a regression rather than a saving: the
 * same tool loop is billed the same with and without them (see the module comment).
 * - The first `system`/`developer` message, on its last text part. Venice used to add none for
 *   `developer`, so without this the first request of a session cached nothing.
 * - The last turn, so the whole prompt is written now and read back by the next request instead of
 *   being billed as uncached input first. Each role gets the form Venice honored before it placed
 *   these itself: on a `tool` message the message itself (a breakpoint in its content was ignored),
 *   on a `user` message a text part. Venice ignores breakpoints on images, so a turn ending in an
 *   image is cached up to its last text part. Messages of other roles and user messages without
 *   text are skipped, so the breakpoint lands on the latest turn that can carry one.
 *
 * Claude allows four breakpoints, but Venice reconciles client breakpoints with its own: a request
 * with five client breakpoints was accepted and fully cached (2026-11-22), so these two cannot push
 * a request over the limit. Messages are copied on write; the input is not mutated.
 */
function withCacheBreakpoints(body: Record<string, unknown>): Record<string, unknown> {
	if (!Array.isArray(body.messages)) return body;
	const messages: unknown[] = [...body.messages];

	const instruction = messages.findIndex(
		(message) => isPlainObject(message) && (message.role === "system" || message.role === "developer"),
	);
	if (instruction >= 0) {
		const marked = withTextBreakpoint(messages[instruction] as Record<string, unknown>);
		if (marked) messages[instruction] = marked;
	}

	for (let i = messages.length - 1; i > instruction; i--) {
		const message = messages[i];
		if (!isPlainObject(message)) continue;
		if (message.role === "tool") {
			if (message.cache_control === undefined) messages[i] = { ...message, cache_control: ephemeralCache() };
			break;
		}
		if (message.role === "user") {
			const marked = withTextBreakpoint(message);
			if (!marked) continue;
			messages[i] = marked;
			break;
		}
	}

	return { ...body, messages };
}

/**
 * Replace every string in `value` that holds a NUL byte, keeping untouched values by reference.
 * Only the array and plain-object shapes a chat body uses are walked; anything else passes through.
 */
function withoutNullBytes(value: unknown): unknown {
	if (typeof value === "string") return value.includes(NUL) ? value.replaceAll(NUL, "") : value;
	if (Array.isArray(value)) {
		let next: unknown[] | undefined;
		for (let i = 0; i < value.length; i++) {
			const clean = withoutNullBytes(value[i]);
			if (clean === value[i]) continue;
			next ??= value.slice();
			next[i] = clean;
		}
		return next ?? value;
	}
	if (isPlainObject(value)) {
		let next: Record<string, unknown> | undefined;
		for (const key in value) {
			if (!Object.hasOwn(value, key)) continue;
			const clean = withoutNullBytes(value[key]);
			if (clean === value[key]) continue;
			next ??= { ...value };
			next[key] = clean;
		}
		return next ?? value;
	}
	return value;
}

function isImagePart(part: unknown): boolean {
	return isPlainObject(part) && (part.type === "image_url" || part.type === "image");
}

function countImages(content: unknown[]): number {
	let count = 0;
	for (const part of content) if (isImagePart(part)) count++;
	return count;
}

/** The number of oldest images to omit so that at most `maxImages` remain. */
export function imagesToOmit(total: number, maxImages: number): number {
	if (total <= maxImages) return 0;
	const block = Math.max(1, Math.min(IMAGE_OMIT_BLOCK, maxImages));
	return Math.min(total, Math.ceil((total - maxImages) / block) * block);
}

/** Copy an oversized message's content, marking exactly which images were omitted. */
function omitOldest(content: unknown[], count: number, text: string): unknown[] {
	const copy = content.slice();
	for (let i = 0; i < copy.length && count > 0; i++) {
		if (!isImagePart(copy[i])) continue;
		copy[i] = { type: "text", text };
		count--;
	}
	return copy;
}

/**
 * Apply the per-message cap before counting images toward the request limit. Reject an
 * oversized new attachment locally rather than silently answering on a subset. Older turns
 * and grouped tool results must remain replayable, even after switching to a smaller model.
 *
 * Dropping exactly the overflow would turn a different image into a placeholder each time a new one
 * arrives. That image sits early in the transcript, so the prefix would change and nearly the whole
 * request would miss the prompt cache on every such turn. Images are instead omitted in blocks (see
 * imagesToOmit): the count depends only on the total, so the same images stay omitted, and the prefix
 * stays cacheable, until the next block is needed. Between `maxImages - block + 1` and `maxImages`
 * images are sent. Messages and content arrays are copied on write; the input is not mutated.
 */
function limitImages(messages: unknown[], context: VeniceRequestContext): unknown[] {
	const maxImages = context.maxImagesPerRequest ?? VENICE_MAX_IMAGES_PER_REQUEST;
	const perMessage = context.maxImagesPerMessage ?? Infinity;
	let result = messages;
	let total = 0;
	let attached = 0;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (!isPlainObject(message) || !Array.isArray(message.content)) continue;
		const count = countImages(message.content);
		if (i === messages.length - 1 && message.role === "user" && context.lastMessageRole !== "toolResult") {
			const limit = Math.min(perMessage, maxImages);
			if (count > limit) {
				throw new Error(
					`Venice: ${count} images attached. Send at most ${limit} per message or choose another model.`,
				);
			}
			attached = count;
		}
		if (count > perMessage) {
			const text = `(image omitted: Venice model limit of ${perMessage} per message)`;
			if (result === messages) result = messages.slice();
			result[i] = { ...message, content: omitOldest(message.content, count - perMessage, text) };
		}
		total += Math.min(count, perMessage);
	}

	// Block eviction must not eat into the latest user attachments on small request caps.
	let remaining = Math.min(imagesToOmit(total, maxImages), total - attached);
	if (remaining === 0) return result;
	if (result === messages) result = messages.slice();
	const text = `(image omitted: Venice accepts at most ${maxImages} images per request)`;
	for (let i = 0; i < result.length && remaining > 0; i++) {
		const message = result[i];
		if (!isPlainObject(message) || !Array.isArray(message.content)) continue;
		const count = Math.min(countImages(message.content), remaining);
		if (!count) continue;
		result[i] = { ...message, content: omitOldest(message.content, count, text) };
		remaining -= count;
	}
	return result;
}

/**
 * Add Venice defaults to a chat completions body:
 * - `messages`: NUL bytes dropped (see withoutNullBytes), so a tool result carrying binary bytes —
 *   read from a file or printed by a program — cannot make Venice reject the session's every later
 *   request. The oldest images over the request limit are replaced with a text placeholder (see
 *   limitImages), so a long screenshot session does not fail every later request.
 * - `venice_parameters`: `include_venice_system_prompt: false` and, at thinking level off,
 *   `disable_thinking: true`, then each user layer key by key, then the body's own value, so later
 *   layers win per key. A non-object value in the body is left for Venice to reject; non-object
 *   layers are skipped.
 * - `prompt_cache_key` from the session ID, so Venice routes the session to servers holding its
 *   cached prefix. Skipped when the body already has one, prompt caching is off, or the model's
 *   `compat.promptCacheKeyMode` is "disabled".
 * - Claude cache breakpoints when `cacheBreakpoints` is set (see withCacheBreakpoints), unless
 *   prompt caching is off.
 */
export function applyVeniceDefaults(payload: unknown, context: VeniceRequestContext): unknown {
	if (!isPlainObject(payload)) return payload;
	let body = payload;

	const messages = body.messages;
	if (Array.isArray(messages)) {
		const clean = withoutNullBytes(messages);
		const limited = Array.isArray(clean) ? limitImages(clean, context) : clean;
		if (limited !== messages) body = { ...body, messages: limited };
	}

	const veniceParameters = body.venice_parameters;
	if (veniceParameters === undefined || isPlainObject(veniceParameters)) {
		const merged: Record<string, unknown> = { include_venice_system_prompt: false };
		if (context.disableThinking) merged.disable_thinking = true;
		for (const layer of [...(context.veniceParameterLayers ?? []), veniceParameters]) {
			if (isPlainObject(layer)) Object.assign(merged, layer);
		}
		body = { ...body, venice_parameters: merged };
	}

	const cacheKey = body.prompt_cache_key === undefined ? promptCacheKey(context) : undefined;
	if (cacheKey) body = { ...body, prompt_cache_key: cacheKey };

	if (context.cacheBreakpoints && resolveCacheRetention(context) !== "none") {
		body = withCacheBreakpoints(body);
	}

	return body;
}

/** The `venice_parameters` of each layer pi merges, for an already clamped thinking level. */
function veniceParameterLayers(
	model: Model<Api>,
	level: ModelThinkingLevel,
	requestParams: SamplingParams | undefined,
): unknown[] {
	return [
		model.samplingParams?.venice_parameters,
		model.samplingParamsByThinkingLevel?.[level]?.venice_parameters,
		requestParams?.venice_parameters,
	];
}

function withDefaults<T extends StreamOptions>(
	options: T | undefined,
	transcript: TranscriptContext,
	layers: readonly unknown[],
	disableThinking: boolean,
	observation: UsageObservation,
): T {
	const callerOnPayload = options?.onPayload;
	const callerOnStreamEvent = options?.onProviderStreamEvent;
	return {
		...options,
		onPayload: async (payload, model) => {
			const prepared = applyVeniceDefaults(payload, {
				...options,
				veniceParameterLayers: layers,
				disableThinking,
				cacheBreakpoints: usesExplicitCacheBreakpoints(model),
				maxImagesPerRequest: model.inputLimits?.images?.maxPerRequest,
				maxImagesPerMessage: model.inputLimits?.images?.maxPerMessage,
				lastMessageRole: transcript.messages?.at(-1)?.role,
				promptCacheKeyMode: (model as Model<"openai-completions">).compat?.promptCacheKeyMode,
			});
			// Extension `before_provider_request` hooks arrive here and see the prepared body.
			const replaced = await callerOnPayload?.(prepared, model);
			return replaced === undefined ? prepared : replaced;
		},
		onProviderStreamEvent: async (event, model) => {
			// Observation only: pi documents this hook's payload as read-only.
			observeUsage(event, observation);
			await callerOnStreamEvent?.(event, model);
		},
	} as T;
}

/** Whether this request asks Venice's own toggle to turn thinking off. */
function thinkingOff(model: Model<Api>, level: ModelThinkingLevel): boolean {
	// "off" maps to a string ("none") where Venice accepts that effort, and pi sends it itself.
	// Only a level offered without a wire value needs the Venice parameter.
	return model.reasoning === true && level === "off" && model.thinkingLevelMap?.off === undefined;
}

/** Wrap an API implementation so every request through it gets the Venice defaults. */
export function withVeniceRequestDefaults(api: ProviderStreams, clamp: ClampThinkingLevel): ProviderStreams {
	return {
		...api,
		stream: (model, context, options?: OpenAICompletionsOptions) => {
			const level = clamp(model, options?.reasoningEffort ?? "off");
			const layers = veniceParameterLayers(model, level, options?.samplingParams);
			const observation: UsageObservation = { writes: 0 };
			const prepared = withDefaults(options, context, layers, thinkingOff(model, level), observation);
			// Unlike streamSimple, the raw adapter clamps sampling layers but not the wire effort.
			// Leave an omitted effort unset so models without off still use their own default.
			if (options?.reasoningEffort !== undefined) prepared.reasoningEffort = level === "off" ? undefined : level;
			return withVeniceUsage(api.stream(model, context, prepared), model, observation);
		},
		streamSimple: (model, context, options) => {
			const level = clamp(model, options?.reasoning ?? "off");
			const layers = veniceParameterLayers(model, level, options?.samplingParams);
			const observation: UsageObservation = { writes: 0 };
			const prepared = withDefaults(options, context, layers, thinkingOff(model, level), observation);
			return withVeniceUsage(api.streamSimple(model, context, prepared), model, observation);
		},
	};
}
