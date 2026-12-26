/** A provider's gateway address: Venice's own, or a proxy in front of it. */
import { VENICE_BASE_URL } from "../core/wire.ts";

/**
 * Validate and normalize a gateway URL (HTTP/HTTPS, no credentials, query, fragment, or trailing slash).
 * Returns `""` for null/blank or Venice's default URL; throws on invalid input.
 */
export function baseUrlOf(asked: string | null | undefined): string {
	const text = asked?.trim() ?? "";
	if (text === "") return "";
	if (/\s/.test(text)) throw new Error("The address must not contain spaces.");
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new Error("The address is not a URL, such as http://127.0.0.1:8787/api/v1.");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("The address must start with http:// or https://.");
	if (url.username !== "" || url.password !== "") throw new Error("Do not include a username or password in the URL: the API key is sent in its own header.");
	if (url.search !== "" || url.hash !== "") throw new Error("The address must not have a ?query or #fragment.");
	const base = `${url.origin}${url.pathname}`.replace(/\/+$/, "");
	return base === VENICE_BASE_URL ? "" : base;
}

export function endpointOf(baseUrl: string): string {
	return baseUrl === "" ? VENICE_BASE_URL : baseUrl;
}
