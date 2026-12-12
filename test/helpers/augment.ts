import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ExtensionToolContext, Theme } from "@earendil-works/pi-coding-agent";
import type { AugmentRenderContext } from "../../extensions/venice/augment.ts";

export function fakeToolContext(
	{ env, ...auth }: { apiKey: string; baseUrl?: string; env?: Record<string, string> } = { apiKey: "key-1" },
): ExtensionToolContext {
	return {
		modelRegistry: {
			async getProviderAuth(provider: string) {
				assert.equal(provider, "venice");
				return { auth, env };
			},
			getProvider(provider: string) {
				assert.equal(provider, "venice");
				return undefined;
			},
		},
	} as unknown as ExtensionToolContext;
}

/** A mock fetch has no socket to keep Node 22 alive for the unref'ed request timer. Drive
 * the clock only after the fetch has subscribed to the combined cancellation signal. */
export async function checkCancellation(
	t: TestContext,
	execute: (fetch: typeof globalThis.fetch, timeoutMs: number, signal?: AbortSignal) => Promise<unknown>,
) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const hanging = (onStart: () => void): typeof globalThis.fetch => (_input, init) =>
		new Promise<Response>((_resolve, reject) => {
			const signal = init?.signal;
			assert.ok(signal);
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			onStart();
		});

	const controller = new AbortController();
	const cancel = hanging(() => controller.abort(new Error("User stopped")));
	await assert.rejects(execute(cancel, 10_000, controller.signal), /User stopped/);
	await assert.rejects(execute(hanging(() => t.mock.timers.tick(25)), 25), /timed out after 25ms/);
}

export const plainTheme = {
	fg: (_token: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

export function renderText(component: { render(width: number): readonly string[] }): string {
	return component
		.render(200)
		.map((line) => line.trimEnd())
		.join("\n");
}

export function fakeRenderContext(overrides: Partial<AugmentRenderContext> = {}) {
	return {
		args: {},
		toolCallId: "call-1",
		invalidate() {},
		lastComponent: undefined,
		state: {},
		cwd: "/tmp",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		durationMs: 310,
		outputPad: 0,
		keyText: () => "ctrl+o",
		keyHint: (_id: string, description: string) => `ctrl+o ${description}`,
		...overrides,
	} as never;
}
