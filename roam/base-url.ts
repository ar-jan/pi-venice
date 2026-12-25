/** A provider's gateway address: Venice's own, or a proxy in front of it. */
import { VENICE_BASE_URL } from "../core/wire.ts";

/**
 * `asked` (null: Venice's own) as the address stored on a provider: http or https, no user name or password
 * (a key goes in the Authorization header alone), no query or fragment, trailing slashes dropped. Venice's own
 * address is stored as `""`, also when typed out. Throws with what is wrong.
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
	if (url.username !== "" || url.password !== "") throw new Error("Put no user name or password in the address: the API key is sent in its own header.");
	if (url.search !== "" || url.hash !== "") throw new Error("The address must not have a ?query or #fragment.");
	const base = `${url.origin}${url.pathname}`.replace(/\/+$/, "");
	return base === VENICE_BASE_URL ? "" : base;
}

/** The address requests go to, for a stored one. */
export function endpointOf(baseUrl: string): string {
	return baseUrl === "" ? VENICE_BASE_URL : baseUrl;
}
