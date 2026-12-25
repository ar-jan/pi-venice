/** Venice web search (`POST /augment/search`): input validation, the request, and bounded results. */
import type { Usage } from "@earendil-works/pi-ai";
import {
	type AugmentCallOptions,
	postVeniceAugmentJson,
	STRUCTURED_OUTPUT_MAX_BYTES,
	truncateStructuredText,
} from "./augment.ts";
import { extractBilledUsage } from "./usage.ts";
import { cleanText, isPlainObject } from "./wire.ts";

/** Search queries typically finish within seconds; allow headroom for proxied providers. */
export const VENICE_SEARCH_TIMEOUT_MS = 30_000;

export const VENICE_SEARCH_PROVIDERS = ["brave", "google", "exa"] as const;
export type VeniceSearchProvider = (typeof VENICE_SEARCH_PROVIDERS)[number];

export const VENICE_SEARCH_MAX_QUERY_LENGTH = 400;
export const VENICE_SEARCH_MIN_LIMIT = 1;
export const VENICE_SEARCH_MAX_LIMIT = 20;

export interface VeniceSearchInput {
	query: string;
	limit?: number;
	search_provider?: VeniceSearchProvider;
}

/** A type alias, not an interface, so that TypeScript accepts it as a JSON value. */
export type VeniceSearchResultItem = {
	title: string;
	url: string;
	content: string;
	/** Empty when Venice gives none. */
	date: string;
};

export interface VeniceSearchResponse {
	query: string;
	results: VeniceSearchResultItem[];
	/** Present only when Venice reports what it billed. */
	usage?: Usage;
}

export function cleanSingleLine(value: string): string {
	return cleanText(value).replace(/\s+/g, " ").trim();
}

function codePointLength(value: string): number {
	let count = 0;
	for (const _ of value) count++;
	return count;
}

export function normalizeDisplayQuery(value: string): string {
	const cleaned = cleanSingleLine(value);
	if (codePointLength(cleaned) <= VENICE_SEARCH_MAX_QUERY_LENGTH) return cleaned;
	return `${Array.from(cleaned).slice(0, VENICE_SEARCH_MAX_QUERY_LENGTH - 3).join("")}...`;
}

function isSearchProvider(value: unknown): value is VeniceSearchProvider {
	return typeof value === "string" && (VENICE_SEARCH_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Trim `query` before Pi's schema validation so padding around a valid query matches
 * `validateSearchInput` (e.g. a 400-character query with trailing whitespace passes `maxLength: 400`,
 * while a whitespace-only query fails `minLength: 1`).
 */
export function prepareSearchArguments(args: unknown): VeniceSearchInput {
	if (!isPlainObject(args) || typeof args.query !== "string") {
		return args as VeniceSearchInput;
	}
	const trimmed = args.query.trim();
	if (trimmed === args.query) return args as unknown as VeniceSearchInput;
	return { ...args, query: trimmed } as unknown as VeniceSearchInput;
}

/**
 * Validate and normalize `venice_search` arguments before touching auth or HTTP.
 *
 * Trims surrounding whitespace on `query`, checks Unicode code-point length to match JSON Schema
 * `maxLength`, and omits optional fields when not provided so Venice's own defaults (`limit: 10`,
 * `search_provider: "brave"`) apply.
 */
export function validateSearchInput(params: {
	query?: unknown;
	limit?: unknown;
	search_provider?: unknown;
}): VeniceSearchInput {
	if (typeof params.query !== "string") {
		throw new Error("Invalid search query: query must be a non-empty string");
	}
	const query = params.query.trim();
	if (query.length === 0) {
		throw new Error("Invalid search query: query must be a non-empty string");
	}
	if (codePointLength(query) > VENICE_SEARCH_MAX_QUERY_LENGTH) {
		throw new Error(`Invalid search query: query must be at most ${VENICE_SEARCH_MAX_QUERY_LENGTH} characters`);
	}

	let limit: number | undefined;
	if (params.limit !== undefined) {
		if (
			typeof params.limit !== "number" ||
			!Number.isInteger(params.limit) ||
			params.limit < VENICE_SEARCH_MIN_LIMIT ||
			params.limit > VENICE_SEARCH_MAX_LIMIT
		) {
			throw new Error(
				`Invalid search limit: limit must be an integer between ${VENICE_SEARCH_MIN_LIMIT} and ${VENICE_SEARCH_MAX_LIMIT}`,
			);
		}
		limit = params.limit;
	}

	let searchProvider: VeniceSearchProvider | undefined;
	if (params.search_provider !== undefined) {
		if (!isSearchProvider(params.search_provider)) {
			throw new Error(
				`Invalid search provider: search_provider must be one of ${VENICE_SEARCH_PROVIDERS.join(", ")}`,
			);
		}
		searchProvider = params.search_provider;
	}

	return {
		query,
		...(limit !== undefined ? { limit } : {}),
		...(searchProvider !== undefined ? { search_provider: searchProvider } : {}),
	};
}

function parseSearchResponse(
	payload: Record<string, unknown>,
	fallbackQuery: string,
): { query: string; results: VeniceSearchResultItem[] } {
	if (payload.query !== undefined && typeof payload.query !== "string") {
		throw new Error("Searching the web failed: Venice returned an invalid search response");
	}
	if (!Array.isArray(payload.results)) {
		throw new Error("Searching the web failed: Venice returned an invalid search response");
	}

	const safeFallback = normalizeDisplayQuery(fallbackQuery);
	const returnedQuery = typeof payload.query === "string" ? normalizeDisplayQuery(payload.query) : "";
	const query = returnedQuery || safeFallback;
	const results: VeniceSearchResultItem[] = [];

	for (const entry of payload.results) {
		if (
			!isPlainObject(entry) ||
			typeof entry.title !== "string" ||
			typeof entry.url !== "string" ||
			typeof entry.content !== "string" ||
			(entry.date !== undefined && entry.date !== null && typeof entry.date !== "string")
		) {
			throw new Error("Searching the web failed: Venice returned an invalid search response");
		}
		results.push({
			title: cleanSingleLine(entry.title),
			url: cleanSingleLine(entry.url),
			content: cleanText(entry.content).trim(),
			date: typeof entry.date === "string" ? cleanSingleLine(entry.date) : "",
		});
	}

	return { query, results };
}

/** Send one billed search for `input`, already validated with `validateSearchInput`. */
export async function searchWeb(
	input: VeniceSearchInput,
	{ timeoutMs = VENICE_SEARCH_TIMEOUT_MS, ...options }: AugmentCallOptions,
): Promise<VeniceSearchResponse> {
	const payload = await postVeniceAugmentJson("/augment/search", {
		...options,
		timeoutMs,
		body: { kind: "json", data: input },
		action: "Searching the web",
	});
	const usage = extractBilledUsage(payload);
	return { ...parseSearchResponse(payload, input.query), ...(usage ? { usage } : {}) };
}

function trimItemContentToFit(
	prefix: VeniceSearchResultItem[],
	item: VeniceSearchResultItem,
	maxBytes: number,
): VeniceSearchResultItem | undefined {
	const emptyContentItem: VeniceSearchResultItem = { ...item, content: "" };
	if (Buffer.byteLength(JSON.stringify([...prefix, emptyContentItem]), "utf8") > maxBytes) {
		return undefined;
	}

	let low = 0;
	let high = Buffer.byteLength(item.content, "utf8");
	let best = emptyContentItem;
	while (low <= high) {
		const mid = Math.floor((low + high) / 2);
		const candidate: VeniceSearchResultItem = {
			...item,
			content: truncateStructuredText(item.content, mid).content,
		};
		if (Buffer.byteLength(JSON.stringify([...prefix, candidate]), "utf8") <= maxBytes) {
			best = candidate;
			low = mid + 1;
		} else {
			high = mid - 1;
		}
	}
	return best;
}

/**
 * Bound `results` so `JSON.stringify(results)` stays within `maxBytes` UTF-8 bytes without
 * splitting multi-byte characters or UTF-16 surrogate pairs. Preserves higher-ranked results
 * first, trimming the boundary result's snippet when possible.
 */
export function truncateStructuredResults(
	results: VeniceSearchResultItem[],
	maxBytes: number = STRUCTURED_OUTPUT_MAX_BYTES,
): { results: VeniceSearchResultItem[]; truncated: boolean } {
	if (Buffer.byteLength(JSON.stringify(results), "utf8") <= maxBytes) {
		return { results, truncated: false };
	}

	const bounded: VeniceSearchResultItem[] = [];
	for (const item of results) {
		if (Buffer.byteLength(JSON.stringify([...bounded, item]), "utf8") <= maxBytes) {
			bounded.push(item);
			continue;
		}
		const trimmed = trimItemContentToFit(bounded, item, maxBytes);
		if (trimmed) bounded.push(trimmed);
		break;
	}

	return { results: bounded, truncated: true };
}
