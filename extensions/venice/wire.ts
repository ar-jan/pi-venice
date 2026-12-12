/** Shared Venice API identifiers and JSON object guard. */
export const VENICE_PROVIDER_ID = "venice";
export const VENICE_BASE_URL = "https://api.venice.ai/api/v1";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}
