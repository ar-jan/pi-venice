import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, withTicks } from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { within } from "@earendil-works/pi-roam/v1/testing";
import { VeniceTools } from "../../roam/contract.ts";
import { json, KEY, machineWorld, makeProvider, ready, type World } from "./world.ts";

const SEARCH = "arjan__venice__tools__search";
const SCRAPE = "arjan__venice__tools__scrape";

describe("the Venice web tools", () => {
	let w: World;
	before(async () => {
		w = await machineWorld();
	});
	after(() => w.close());
	afterEach(() => {
		w.venice.answer = () => undefined;
	});

	const offered = async () => {
		const agent = await (await (await w.harness.harness(context)).durable.root(context)).agent(context);
		return agent.callable.map(({ name }) => name).filter((name) => name === SEARCH || name === SCRAPE);
	};

	it("are on from the start, and say what is missing without a provider", async () => {
		assert.deepEqual((await offered()).sort(), [SCRAPE, SEARCH]);
		assert.match(await w.failing(`return await tools.${SEARCH}({ query: "x" })`), /no Venice AI model provider here/);
		assert.equal(w.venice.last("augment"), undefined);
	});

	describe("with a provider", () => {
		before(async () => ready(w, await makeProvider(w.server, w.harness.workspace, w.maker)));

		it("search the web with the provider's key", async () => {
			w.venice.answer = ({ path, body }) =>
				path === "augment/search"
					? json({ query: body.query, results: [{ title: "A\u0007", url: "https://a.test", content: "hit", date: null }] })
					: undefined;
			assert.deepEqual(await w.script(`return await tools.${SEARCH}({ query: " pi roam ", limit: 3, search_provider: "exa" })`), {
				query: "pi roam",
				results: [{ title: "A", url: "https://a.test", content: "hit", date: "" }],
				truncated: false,
			});
			const { key, body } = w.venice.last("augment/search")!;
			assert.equal(key, KEY);
			assert.deepEqual(body, { query: "pi roam", limit: 3, search_provider: "exa" });
		});

		it("scrape a page, and count a cost once Venice reports one", async () => {
			w.venice.answer = ({ path, body }) =>
				path === "augment/scrape" ? json({ url: body.url, content: "# Page", cost: { usd: 0.01 } }) : undefined;
			assert.deepEqual(await w.script(`return await tools.${SCRAPE}({ url: "https://a.test/" })`), {
				url: "https://a.test/",
				content: "# Page",
				truncated: false,
			});
			const usage = await (await w.harness.harness(context)).durable.usage(context);
			assert.match(JSON.stringify(usage.tools), /0\.01/);
		});

		it("refuse a bad address before any request, and keep the key out of an error", async () => {
			const before = w.venice.requests.length;
			assert.match(await w.failing(`return await tools.${SCRAPE}({ url: "file:///etc/passwd" })`), /absolute http or https/);
			assert.equal(w.venice.requests.length, before);
			w.venice.answer = ({ path, key }) =>
				path.startsWith("augment") ? json({ error: `Bad key ${key}` }, 401) : undefined;
			assert.match(await w.failing(`return await tools.${SEARCH}({ query: "x" })`), /HTTP 401\): Bad key \[redacted\]/);
		});

		it("follow the switches of the nearest place", async () => {
			const { person } = w.maker;
			const tools = await w.server.host.root(
				async (ctx) =>
					(
						await makeThing(
							await ctx.get(Things, {}),
							VeniceTools,
							{
								workspace: w.harness.workspace,
								name: "Venice tools",
								input: { disabled: ["search"] },
								by: { kind: "person", person },
							},
							ctx,
						)
					).thing,
				context,
			);
			await w.harness.held(tools, ({ granted }) => granted.has("use"), within("the switches held", context));
			// Submitting waits for the tools as switched.
			await w.script("return 1");
			assert.deepEqual(await offered(), [SCRAPE]);
			await w.server.host.root(
				async (ctx) => {
					const ref = await ctx.get(VeniceTools.contract, { workspace: w.harness.workspace, thing: tools });
					await withTicks(ref, "edit")!.switchTool({ tool: "search", on: true }, ctx);
				},
				context,
				{ principal: w.maker },
			);
			await w.script("return 1");
			assert.deepEqual((await offered()).sort(), [SCRAPE, SEARCH]);
		});
	});
});
