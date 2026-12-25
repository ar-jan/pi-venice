/** Venice web page scraping (`POST /augment/scrape`): URL validation and the request. */
import type { Usage } from "@earendil-works/pi-ai";
import { type AugmentCallOptions, postVeniceAugmentJson } from "./augment.ts";
import { extractBilledUsage } from "./usage.ts";
import { cleanText } from "./wire.ts";

/** Headless-browser fallback can take tens of seconds on heavy pages. */
export const VENICE_SCRAPE_TIMEOUT_MS = 60_000;

export interface VeniceScrapeResponse {
	url: string;
	/** The page as markdown, without control characters. Not truncated. */
	content: string;
	/** Present only when Venice reports what it billed. */
	usage?: Usage;
}

/**
 * Validate that `url` is an absolute `http://` or `https://` URL with a host, returning it
 * unchanged. Rejects leading/trailing whitespace and scheme-relative forms like `http:example.com`
 * that WHATWG `new URL()` would otherwise normalize silently.
 */
export function validateScrapeUrl(url: string): string {
	if (typeof url !== "string" || url.length === 0 || url !== url.trim() || !/^https?:\/\//i.test(url)) {
		throw new Error("Invalid scrape URL: url must be an absolute http or https URL");
	}
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error("Invalid scrape URL: url must be an absolute http or https URL");
	}
	if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
		throw new Error("Invalid scrape URL: url must be an absolute http or https URL");
	}
	return url;
}

/** Send one billed scrape of `url`, already validated with `validateScrapeUrl`. */
export async function scrapePage(
	url: string,
	{ timeoutMs = VENICE_SCRAPE_TIMEOUT_MS, ...options }: AugmentCallOptions,
): Promise<VeniceScrapeResponse> {
	const payload = await postVeniceAugmentJson("/augment/scrape", {
		...options,
		timeoutMs,
		body: { kind: "json", data: { url } },
		action: "Scraping web page",
	});
	if (typeof payload.url !== "string" || typeof payload.content !== "string") {
		throw new Error("Scraping web page failed: Venice returned an invalid scrape response");
	}
	const usage = extractBilledUsage(payload);
	return {
		url: cleanText(payload.url).replace(/\s+/g, " ").trim() || url,
		content: cleanText(payload.content),
		...(usage ? { usage } : {}),
	};
}
