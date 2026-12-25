/**
 * `value` with `key` taken out of every string. Errors stay in the conversation, and a server may echo
 * the key in one. Pi Roam cleans them for its built-in providers only.
 */
export function withoutKey<T>(value: T, key: string | undefined): T {
	if (!key) return value;
	if (typeof value === "string") return value.replaceAll(key, "[redacted]") as T;
	if (Array.isArray(value)) return value.map((item) => withoutKey(item, key)) as T;
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, withoutKey(item, key)])) as T;
}
