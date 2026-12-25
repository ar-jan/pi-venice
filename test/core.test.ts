import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, it } from "node:test";
import type { Api, Model, ProviderRequestOptions } from "@earendil-works/pi-ai";
import { host, setHost } from "../core/host.ts";
import { Keyring, runWithKeyRotation } from "../core/key-rotation.ts";
import "../extensions/venice/host.ts";
import { isolateKeyEnvironment } from "./helpers/keys.ts";

const CORE = new URL("../core/", import.meta.url);

describe("shared core", () => {
	isolateKeyEnvironment();

	it("imports no package at runtime and reads no process environment", () => {
		const files = readdirSync(CORE).filter((name) => name.endsWith(".ts"));
		assert.ok(files.length > 0);
		for (const file of files) {
			// Type-only imports are erased; whatever is left would reach a Pi Roam build.
			const code = stripTypeScriptTypes(readFileSync(new URL(file, CORE), "utf8"));
			const imports = [...code.matchAll(/^\s*(?:import|export)\s*(?:[\w*{][^;"'=]*?\bfrom\s*)?["']([^"']+)["']/gm)].map(
				(match) => match[1]!,
			);
			for (const specifier of imports) assert.match(specifier, /^(?:\.\/[\w-]+\.ts|node:[\w/]+)$/, file);
			assert.doesNotMatch(code, /\bprocess\.env\b|\bimport\s*\(/, file);
		}
	});

	it("never falls back to a key outside the host's environment", async () => {
		const pi = host();
		process.env.VENICE_API_KEY_2 = "server-owner";
		setHost({ ...pi, env: {} });
		try {
			const used: (string | undefined)[] = [];
			const options: ProviderRequestOptions<Model<Api>> = {
				apiKey: "person",
				fetch: async () => new Response(null, { status: 402 }),
			};
			const result = await runWithKeyRotation<Model<Api>, typeof options, { stopReason: string }>(new Keyring(), options, async (attempt) => {
				used.push(attempt.apiKey);
				const { status } = await attempt.fetch!("https://venice.test");
				await attempt.onResponse?.({ status, headers: {} }, {} as Model<Api>);
				return { stopReason: "error" };
			});
			assert.equal(result.stopReason, "error");
			assert.deepEqual(used, ["person"]);
		} finally {
			setHost(pi);
		}
	});
});
