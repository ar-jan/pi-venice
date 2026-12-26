/**
 * Host dependencies injected by the entry point via `setHost()`.
 * Core files must not import runtime packages (only `import type`; enforced by `test/core.test.ts`)
 * because Pi and Pi Roam expose pi-ai under different module specifiers.
 */
import type * as PiAi from "@earendil-works/pi-ai";

export interface Host
	extends Pick<
		typeof PiAi,
		"calculateCost" | "createAssistantMessageEventStream" | "getIdentityHeaders" | "isModelType" | "mergeHeaders"
	> {
	/**
	 * Env vars for fallback keys (`VENICE_API_KEY_2`, ...) and cache retention.
	 * Multi-user hosts must pass `{}` so requests never fall back to the server owner's keys.
	 */
	env: Readonly<Record<string, string | undefined>>;
	/** Checks edit inputs locally before upload. Without it, only Venice checks their dimensions. */
	getImageDimensions?(data: string, mimeType: string): { widthPx: number; heightPx: number } | null;
}

let current: Host | undefined;

export function setHost(host: Host): void {
	current = host;
}

export function host(): Host {
	if (!current) throw new Error("pi-venice: setHost() was not called");
	return current;
}
