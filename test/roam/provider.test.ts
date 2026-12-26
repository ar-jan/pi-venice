import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { CredentialSignIns } from "@earendil-works/pi-roam/v1/server/auth";
import { ModelDefinitions } from "@earendil-works/pi-roam/v1/server/providers";
import { modelProviderCases, person, within } from "@earendil-works/pi-roam/v1/testing";
import { getPromptCacheTtlMs } from "@earendil-works/pi-roam/v1/worker";
import { Account } from "../../roam/account.ts";
import { VeniceProvider, type VeniceProviderId } from "../../roam/contract.ts";
import { json, makeProvider, type World, world } from "./world.ts";

modelProviderCases(VeniceProvider.name, async (t) => {
	const w = await world();
	t.after(() => w.close());
	const { server, harness, maker } = w;
	const { workspace, session } = harness;
	return {
		host: server.host,
		Kind: VeniceProvider,
		workspace,
		provider: await makeProvider(server, workspace, maker),
		maker,
		reader: await person(server, { name: "Reader", in: [workspace], role: "viewer" }, context),
		outsider: await person(server, { name: "Outsider" }, context),
		agent: { kind: "worker", session },
	};
});

describe("the Venice provider on the server", () => {
	let w: World;
	let provider: VeniceProviderId;
	before(async () => {
		w = await world();
		provider = await makeProvider(w.server, w.harness.workspace, w.maker);
	});
	after(() => w.close());

	const account = <T>(use: (ref: any) => Promise<T>) =>
		w.server.host.root(async (ctx) => use(await ctx.get(Account, { provider })), context);

	it("lists chat models apart from image and decision models, each with its whole definition", async () => {
		await account((ref) => ref.refresh({}, context));
		const sources = await w.server.host.registry(ModelDefinitions, context);
		const source = [...sources.value.values()].map(({ value }) => value).find(({ kind }) => kind === VeniceProvider.name)!;
		await w.server.host.root(async (ctx) => {
			const id = provider as never;
			assert.deepEqual(
				(await source.typed!(id, ctx)).map(({ model, type }) => `${type} ${model}`),
				["classifier jev-test", "image fancy-image", "image z-image-turbo", "image fancy-edit"],
			);
			const chat = (await source.definition(id, "claude-test" as ModelId, ctx)) as any;
			assert.equal(chat.name, "Claude Test (anonymized)");
			// Even existing catalogs with a short TTL must not arm a replay that could cross gateways.
			const stored = (await (await ctx.get(Account, { provider })).definitions({}, ctx)) as any[];
			assert.equal(stored.find(({ id }) => id === chat.id).promptCache.short, 300);
			assert.equal(getPromptCacheTtlMs(chat, { cacheRetention: "short" }), undefined);
			assert.equal(getPromptCacheTtlMs(chat, { cacheRetention: "long" }), undefined);
			assert.equal(chat.cost.cacheRead, 0.3);
			const image = (await source.definition(id, "fancy-image" as ModelId, ctx)) as any;
			assert.equal(image.venice.pricing.byQuality["1K"].low, 0.02);
			assert.equal(await source.definition(id, "gone" as ModelId, ctx), undefined);
		}, context);
		assert.equal(w.venice.last("models")!.key, "venice-test-key");
	});

	it("keeps the saved models when a refresh fails, and says why to whoever asked for it", async () => {
		w.venice.answer = ({ path }) => (path.startsWith("models") ? json({ error: "down" }, 503) : undefined);
		try {
			await account(async (ref) => {
				await assert.rejects(ref.refresh({}, context), /model list request failed: 503/);
				assert.deepEqual(ref.listed.value, { kind: "listed" });
				assert.equal((await ref.definitions({}, context)).length, 5);
			});
		} finally {
			w.venice.answer = () => undefined;
		}
	});

	it("scrubs the API key from catalog refresh errors and failed catalog details", async () => {
		const secret = "venice-catalog-secret-key";
		// Malformed JSON and transport errors that echo the key must never leak into details or refresh errors.
		for (const respond of [
			({ path, key }: { path: string; key: string | null }) =>
				path.startsWith("models") ? new Response(`not-json ${key}`, { status: 200 }) : undefined,
			({ path, key }: { path: string; key: string | null }) => {
				if (path.startsWith("models")) throw new Error(`gateway echoed ${key}`);
				return undefined;
			},
		]) {
			w.venice.answer = respond;
			try {
				const empty = await makeProvider(w.server, w.harness.workspace, w.maker, secret);
				await w.server.host.root(async (ctx) => {
					const ref = await ctx.get(Account, { provider: empty });
					await assert.rejects(ref.refresh({}, context), (error: Error) => {
						assert.ok(!error.message.includes(secret), `refresh error leaked key: ${error.message}`);
						return true;
					});
					assert.equal(ref.listed.value.kind, "failed");
					const details = ref.listed.value.kind === "failed" ? ref.listed.value.details ?? "" : "";
					assert.ok(!details.includes(secret), `catalog details leaked key: ${details}`);
				}, context);
			} finally {
				w.venice.answer = () => undefined;
			}
		}
	});

	it("uses a new key after signing in again, and refuses one that can't be a key", async () => {
		const signIn = async (key: string) =>
			w.server.host.root(async (ctx) => {
				const signIns = await ctx.get(CredentialSignIns, { person: w.maker.person });
				return signIns.hold({ flow: flowOf(VeniceProvider), credential: { key } }, ctx);
			}, context);
		const params = { workspace: w.harness.workspace, thing: provider };
		await w.server.host.root(
			async (ctx) => {
				const ref = await ctx.get(VeniceProvider.contract, params);
				const bad = await signIn("two words");
				await assert.rejects(ref.signInAgain!({ attempt: bad }, ctx));
				const good = await signIn("  second-key\n");
				await ref.signInAgain!({ attempt: good }, ctx);
			},
			context,
			{ principal: w.maker },
		);
		await account(async (ref) => {
			assert.equal((await ref.authorize({}, context)).auth.apiKey, "second-key");
			await until(ref.signedIn, (signedIn) => signedIn === true, within("signed in", context));
		});
	});
});
