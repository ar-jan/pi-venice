/** A provider set to a gateway address, as a local proxy in front of Venice. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, until, Workspace } from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import { CredentialSignIns } from "@earendil-works/pi-roam/v1/server/auth";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { builtInPlugin, ids, owner, person, within } from "@earendil-works/pi-roam/v1/testing";
import { SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { Account } from "../../roam/account.ts";
import { baseUrlOf, endpointOf } from "../../roam/base-url.ts";
import { VeniceProvider, type VeniceProviderId } from "../../roam/contract.ts";
import { json, KEY, machineWorld, makeProvider, PNG, ready, type World, world } from "./world.ts";

const GATEWAY = "http://127.0.0.1:8787/api/v1";
const OLD = KEY;
const NEW = "gateway-key";

/** Polls until `done`, for state no page holds. */
async function waitUntil(done: () => boolean | Promise<boolean>): Promise<void> {
	for (let tries = 0; tries < 100; tries++) {
		if (await done()) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("timed out waiting");
}

describe("a provider's gateway address", () => {
	let w: World & { readonly folder: string };
	let provider: VeniceProviderId;
	const savedKey = process.env.VENICE_API_KEY_2;

	before(async () => {
		process.env.VENICE_API_KEY_2 = "server-owners-key";
		w = await machineWorld({ beside: [builtInPlugin("model-tools")], settings: "agent thing" });
		w.venice.at(GATEWAY);
		provider = await makeProvider(w.server, w.harness.workspace, w.maker);
		await ready(w, provider);
		await waitUntil(() => w.venice.last("models") !== undefined);
	});
	after(async () => {
		await w?.close();
		if (savedKey === undefined) delete process.env.VENICE_API_KEY_2;
		else process.env.VENICE_API_KEY_2 = savedKey;
	});

	const atGatewayModels = async () =>
		w.venice.requests.filter(({ base, path }) => base === GATEWAY && path.startsWith("models"));

	/** Calls `use` on the provider's own interface as its Admin. */
	const asAdmin = <T>(use: (ref: any, ctx: any) => Promise<T>): Promise<T> =>
		w.server.host.root(
			async (ctx) => use(await ctx.get(VeniceProvider.contract, { workspace: w.harness.workspace, thing: provider }), ctx),
			context,
			{ principal: w.maker },
		);
	const signedInAgain = () =>
		asAdmin(async (ref, ctx) => ref.signInAt({ attempt: await signIn(NEW), baseUrl: GATEWAY }, ctx));
	const signIn = (key: string) =>
		asAdmin((_ref, ctx) =>
			ctx
				.get(CredentialSignIns, { person: w.maker.person })
				.then((signIns: any) => signIns.hold({ flow: flowOf(VeniceProvider), credential: { key } }, ctx)),
		);

	it("is Venice's own until set; a new address drops the old key, then serves everything with the new one", async () => {
		assert.equal(await asAdmin(async (ref) => ref.baseUrl.value), "");
		assert.equal(endpointOf(""), "https://api.venice.ai/api/v1");
		assert.equal(w.venice.last("models")!.key, OLD);
		for (const bad of ["ftp://x/api", "http://u:p@x/api", "http://x/api?y=1", "http://x/api v1", "nope"]) {
			await assert.rejects(asAdmin((ref, ctx) => ref.setBaseUrl({ baseUrl: bad }, ctx)), bad);
		}

		await asAdmin((ref, ctx) => ref.setBaseUrl({ baseUrl: `${GATEWAY}/` }, ctx));
		assert.equal(await asAdmin(async (ref) => ref.baseUrl.value), GATEWAY);
		assert.equal(await asAdmin(async (ref) => ref.info.value.status), "signInAgain");
		// Nothing goes to the new address with the old key: tools refuse before any request.
		const atChange = w.venice.requests.length;
		assert.match(await w.failing('return await tools.arjan__venice__tools__search({ query: "x" })'), /no readable API key/);
		assert.deepEqual(w.venice.requests.slice(atChange), []);

		await signedInAgain();
		// The catalog above was stored without an address; after the gateway's list, rows come from the gateway.
		await waitUntil(() =>
			asAdmin(async (ref) => {
				const watched = await ref.models.watch(context);
				const count = watched.value.rows.length;
				await watched.stop();
				return count > 0;
			}),
		);
		const start = w.venice.requests.length;
		w.venice.answer = ({ path }) => {
			if (path === "image/generate") return new Response(PNG, { headers: { "content-type": "image/png" } });
			if (path === "augment/search") return json({ query: "x", results: [] });
			return undefined;
		};
		try {
			// Through Pi Roam's model tools and the Venice tools, on the faux chat model.
			const made = await w.script(`const r = await tools.arjan__venice__tools__image({ model: "z-image-turbo", prompt: "x" }); return { stop: r.stopReason, error: r.errorMessage };`);
			assert.equal(made.stop, "stop", made.error);
			assert.deepEqual(await w.script('return await tools.arjan__venice__tools__search({ query: "x" })'), { query: "x", results: [], truncated: false });
			// A chat turn on a definition listed from the gateway.
			const { objects } = await w.harness.harness(context);
			const model = { provider, model: ids.model("claude-test"), thinking: "off" } as const;
			await objects!.agent.setModel!({ conversation: ids.conversation("1"), model }, context);
			const settings = await w.harness.host.registry(SessionSettings, context);
			await until(
				settings,
				(now) => now?.known === true && now.conversations.get(ids.conversation("1"))?.model?.provider === provider,
				within("the model chosen", context),
			);
			w.venice.answer = ({ path }) =>
				path === "chat/completions"
					? new Response(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
					: undefined;
			assert.equal((await w.harness.ask("hello", context)).status, "done");
		} finally {
			w.venice.answer = () => undefined;
		}
		const paths = w.venice.requests.slice(start).map(({ path }) => path);
		for (const wanted of ["chat/completions", "image/generate", "augment/search"]) assert.ok(paths.some((path) => path.endsWith(wanted)), `${wanted} at the gateway`);
		const atGateway = w.venice.requests.filter(({ base }) => base === GATEWAY);
		assert.ok(atGateway.length > 0);
		assert.ok(atGateway.every(({ key }) => key === NEW), "only the gateway's own key reaches it");

		// Back to Venice's own: that key goes too.
		await asAdmin((ref, ctx) => ref.setBaseUrl({ baseUrl: null }, ctx));
		assert.equal(await asAdmin(async (ref) => ref.baseUrl.value), "");
		assert.equal(await asAdmin(async (ref) => ref.info.value.status), "signInAgain");
	});
});

describe("changing the gateway address", () => {
	const VENICE = "https://api.venice.ai/api/v1";
	let w: World;
	before(async () => {
		w = await world();
		w.venice.at(GATEWAY);
	});
	after(() => w?.close());

	const made = () => makeProvider(w.server, w.harness.workspace, w.maker);
	const as = <T>(principal: any, thing: VeniceProviderId, use: (ref: any, ctx: any) => Promise<T>): Promise<T> =>
		w.server.host.root(
			async (ctx) => use(await ctx.get(VeniceProvider.contract, { workspace: w.harness.workspace, thing }), ctx),
			context,
			{ principal },
		);
	const asMaker = <T>(thing: VeniceProviderId, use: (ref: any, ctx: any) => Promise<T>) => as(w.maker, thing, use);
	const account = <T>(provider: VeniceProviderId, use: (ref: any, ctx: any) => Promise<T>): Promise<T> =>
		w.server.host.root(async (ctx) => use(await ctx.get(Account, { provider }), ctx), context);
	const attemptWith = (key: string) =>
		w.server.host.root(async (ctx) => {
			const signIns = await ctx.get(CredentialSignIns, { person: w.maker.person });
			return signIns.hold({ flow: flowOf(VeniceProvider), credential: { key } }, ctx);
		}, context);
	const authOf = (provider: VeniceProviderId) =>
		account(provider, async (ref, ctx) => (await ref.authorize({}, ctx)).auth);

	it("never pairs a key with an address it was not entered for, however requests and changes overlap", async () => {
		const provider = await made();
		const keyFor: Record<string, string> = { [VENICE]: "venice-key", [GATEWAY]: "gateway-key" };
		let answered = 0;
		for (let round = 0; round < 10; round++) {
			const [from, to] = round % 2 === 0 ? ["", GATEWAY] : [GATEWAY, ""];
			const attempt = await attemptWith(keyFor[from || VENICE]!);
			await asMaker(provider, (ref, ctx) => ref.signInAt({ attempt, baseUrl: from }, ctx));
			const asked: Promise<{ apiKey: string; baseUrl: string } | undefined>[] = [];
			const ask = () => void asked.push(authOf(provider).catch(() => undefined));
			for (let i = 0; i < 5; i++) ask();
			const change = asMaker(provider, (ref, ctx) => ref.setBaseUrl({ baseUrl: to }, ctx));
			for (let i = 0; i < 10; i++) {
				ask();
				await new Promise((resolve) => setImmediate(resolve));
			}
			await change;
			for (const auth of await Promise.all(asked)) {
				if (auth === undefined) continue;
				answered++;
				assert.equal(auth.apiKey, keyFor[auth.baseUrl]);
			}
		}
		assert.ok(answered > 0, "some requests were answered");
	});

	it("refuses a sign-in for an address the provider no longer uses, without spending it", async () => {
		const provider = await made();
		const attempt = await attemptWith("typed-for-venice");
		await asMaker(provider, (ref, ctx) => ref.setBaseUrl({ baseUrl: GATEWAY }, ctx));
		await assert.rejects(asMaker(provider, (ref, ctx) => ref.signInAgain({ attempt }, ctx)), /another address/);
		await assert.rejects(asMaker(provider, (ref, ctx) => ref.signInAt({ attempt, baseUrl: "" }, ctx)), /another address/);
		await assert.rejects(authOf(provider), /no readable API key/);
		await asMaker(provider, (ref, ctx) => ref.setBaseUrl({ baseUrl: null }, ctx));
		await asMaker(provider, (ref, ctx) => ref.signInAt({ attempt, baseUrl: "" }, ctx));
		assert.deepEqual(await authOf(provider), { apiKey: "typed-for-venice", baseUrl: VENICE });
	});

	it("uses no key whose sign-in overlaps a change of the address", async () => {
		const provider = await made();
		for (let round = 0; round < 10; round++) {
			const [from, to] = round % 2 === 0 ? ["", GATEWAY] : [GATEWAY, ""];
			const attempt = await attemptWith(`key-${round}`);
			await Promise.allSettled([
				asMaker(provider, (ref, ctx) => ref.signInAt({ attempt, baseUrl: from }, ctx)),
				asMaker(provider, (ref, ctx) => ref.setBaseUrl({ baseUrl: to }, ctx)),
			]);
			await assert.rejects(authOf(provider), /no readable API key/);
		}
	});

	it("keeps the key when Venice's own address is typed out", async () => {
		const provider = await made();
		assert.equal(await asMaker(provider, (ref, ctx) => ref.setBaseUrl({ baseUrl: `${VENICE}/` }, ctx)), "");
		assert.deepEqual(await authOf(provider), { apiKey: KEY, baseUrl: VENICE });
	});

	for (const outcome of ["answers", "fails"] as const) {
		it(`drops a refresh of the old address that ${outcome} after the change, and lists the new one at once`, async () => {
			const answered = Promise.withResolvers<void>();
			let waiting = 0;
			const listed = (id: string) =>
				json({ data: [{ id, type: "text", model_spec: { name: id, privacy: "private", availableContextTokens: 1000, capabilities: { supportsFunctionCalling: true } } }] });
			w.venice.answer = ({ base, path }) => {
				if (path !== "models?type=text") return undefined;
				if (base === GATEWAY) return listed("from-gateway");
				return outcome === "fails" ? json({ error: "down" }, 503) : listed("from-venice");
			};
			w.venice.before = async ({ base, path }) => {
				if (base === GATEWAY || path !== "models?type=text") return;
				waiting++;
				await answered.promise;
			};
			const provider = await made();
			try {
				// Held, so that its own refreshes run.
				await account(provider, async (ref) => {
					await waitUntil(() => waiting > 0);
					await asMaker(provider, (own, ctx) => own.setBaseUrl({ baseUrl: GATEWAY }, ctx));
					const attempt = await attemptWith(NEW);
					await asMaker(provider, (own, ctx) => own.signInAt({ attempt, baseUrl: GATEWAY }, ctx));
					answered.resolve();
					await until(ref.refreshedAt, ({ kind }: any) => kind === "refreshed", within("the gateway's list", context));
					const models = await ref.definitions({}, context);
					assert.ok(models.some(({ id }: any) => id === "from-gateway"));
					assert.ok(!models.some(({ id }: any) => id === "from-venice"));
					assert.ok(models.every(({ baseUrl }: any) => baseUrl === GATEWAY));
					assert.deepEqual(ref.listed.value, { kind: "listed" });
				});
			} finally {
				answered.resolve();
				w.venice.before = async () => {};
				w.venice.answer = () => undefined;
			}
		});
	}

	it("removes a dropped key that stayed in the vault when the account next starts", async () => {
		const provider = await made();
		await asMaker(provider, (ref, ctx) => ref.setBaseUrl({ baseUrl: GATEWAY }, ctx));
		await w.server.host.root(async (ctx) => {
			const secrets = await ctx.get(Secrets, {});
			const token = await secrets.put({ thing: provider, value: new TextEncoder().encode("{}") }, ctx);
			await waitUntil(async () => {
				await account(provider, async () => {});
				return secrets.get({ thing: provider, token }, ctx).then(() => false, () => true);
			});
		}, context);
	});

	it("shows the address to Admins alone, and lets only people change it", async () => {
		const provider = await made();
		await asMaker(provider, (ref, ctx) => ref.setBaseUrl({ baseUrl: GATEWAY }, ctx));
		const { workspace, session } = w.harness;
		const reader = await person(w.server, { name: "Reader", in: [workspace], role: "viewer" }, context);
		const agent = { kind: "worker", session } as const;
		for (const principal of [reader, agent]) {
			await as(principal, provider, async (ref) => {
				assert.equal(ref.baseUrl, undefined);
				assert.equal(ref.setBaseUrl, undefined);
				assert.equal(ref.signInAt, undefined);
			});
		}
		await asMaker(provider, async (ref, ctx) => {
			await ref.signInAt({ attempt: await attemptWith(NEW), baseUrl: GATEWAY }, ctx);
			await ref.refreshModels({}, ctx);
		});
		await as(agent, provider, async (ref, ctx) => {
			const models = await ref.imageModels({}, ctx);
			assert.ok(models.length > 0);
			assert.ok(!JSON.stringify(models).includes(GATEWAY));
		});

		await w.server.host.root(
			async (ctx) => {
				const here = await ctx.get(Workspace, { workspace });
				await here.setRole!({ party: { kind: "agent", session }, role: "admin" }, ctx);
			},
			context,
			{ principal: await owner(w.server, context) },
		);
		await as(agent, provider, async (ref) => {
			await until(ref.baseUrl, (address) => address === GATEWAY, within("the address shown", context));
			assert.equal(ref.setBaseUrl, undefined);
			assert.equal(ref.signInAt, undefined);
		});
	});
});

describe("baseUrlOf", () => {
	it("keeps origin and path, dropping trailing slashes", () => {
		assert.equal(baseUrlOf(" http://127.0.0.1:8787/api/v1/ "), GATEWAY);
		assert.equal(baseUrlOf(`${GATEWAY}///`), GATEWAY);
		assert.equal(baseUrlOf("https://proxy.example.com"), "https://proxy.example.com");
		assert.equal(baseUrlOf(null), "");
		assert.equal(baseUrlOf(""), "");
	});
	it("takes Venice's own address, typed out, as the default", () => {
		assert.equal(baseUrlOf("https://api.venice.ai/api/v1/"), "");
	});
	it("refuses what is not a plain http(s) base", () => {
		for (const bad of ["http://u:p@host/api", "http://host/api?x=1", "http://host/api#x", "ws://host/api", "http://host/api v1"]) {
			assert.throws(() => baseUrlOf(bad), bad);
		}
	});
});
