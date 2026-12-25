/**
 * What the shared code in this directory needs from the program it runs in.
 *
 * Pi's extension and a Pi Roam plugin each get pi-ai from their host, under different module names:
 * Pi maps `@earendil-works/pi-ai`, while Roam's build rejects that import and re-exports the same
 * functions from its own API. So nothing here imports a package at runtime (`import type` is fine;
 * test/core.test.ts checks this). The entry point passes the functions in through `setHost` before
 * it registers the provider.
 */
import type * as PiAi from "@earendil-works/pi-ai";

export interface Host
	extends Pick<
		typeof PiAi,
		"calculateCost" | "createAssistantMessageEventStream" | "getIdentityHeaders" | "isModelType" | "mergeHeaders"
	> {
	/**
	 * Environment variables that may supply fallback keys (`VENICE_API_KEY_2`, ...) and Pi's cache
	 * retention default. A host serving several people must not pass its own process environment here:
	 * a request whose key ran out of balance would move on to the server owner's keys.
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
