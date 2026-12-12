import assert from "node:assert/strict";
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
