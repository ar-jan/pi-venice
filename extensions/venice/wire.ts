/** Shared Venice API identifiers, response parsing and text cleanup. */
export const VENICE_PROVIDER_ID = "venice";
export const VENICE_BASE_URL = "https://api.venice.ai/api/v1";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Normalize line endings and strip C0/C1 control characters except `\n` and `\t`.
 *
 * Preserves leading indentation and trailing whitespace so markdown code blocks and parsed
 * documents stay intact while removing NUL bytes (which Venice's chat API rejects in transcripts)
 * and terminal escape characters.
 */
export function cleanText(value: string): string {
	return value
		.replace(/\r\n?/g, "\n")
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
}

/** Maximum length of a fallback plain-text HTTP error snippet. */
const MAX_ERROR_SNIPPET_LENGTH = 300;

function collectDetailedErrors(details: Record<string, unknown>, prefix = ""): string[] {
	const parts: string[] = [];
	if (Array.isArray(details._errors)) {
		for (const item of details._errors) {
			if (typeof item === "string" && item.trim()) {
				parts.push(prefix ? `${prefix}: ${item.trim()}` : item.trim());
			}
		}
	}
	for (const [key, value] of Object.entries(details)) {
		if (key === "_errors") continue;
		const nextPrefix = prefix ? `${prefix}.${key}` : key;
		if (isPlainObject(value)) {
			parts.push(...collectDetailedErrors(value, nextPrefix));
		} else if (typeof value === "string" && value.trim()) {
			parts.push(`${nextPrefix}: ${value.trim()}`);
		}
	}
	return parts;
}

export function singleLine(value: unknown): string {
	return typeof value === "string" ? cleanText(value).replace(/\s+/g, " ").trim() : "";
}

function errorSnippet(text: string): string {
	return text.length > MAX_ERROR_SNIPPET_LENGTH ? `${text.slice(0, MAX_ERROR_SNIPPET_LENGTH)}...` : text;
}

/** Parse once for both the terminal-safe message and endpoint-specific fields (e.g. image refunds). */
export function parseVeniceError(raw: string): { detail: string; body?: Record<string, unknown> } {
	if (!raw.trim()) return { detail: "" };
	try {
		const body: unknown = JSON.parse(raw);
		if (isPlainObject(body)) {
			const primary = singleLine(body.error) || singleLine(body.message);
			const details = isPlainObject(body.details) ? singleLine(collectDetailedErrors(body.details).join("; ")) : "";
			const text = primary && details && !primary.includes(details)
				? `${primary} (${details})`
				: primary || details || singleLine(raw);
			return { detail: errorSnippet(text), body };
		}
	} catch {
		// Gateways may return plain text or HTML instead of JSON.
	}
	return { detail: errorSnippet(singleLine(raw)) };
}
