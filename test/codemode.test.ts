import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { VENICE_BASE_URL } from "../extensions/venice/augment.ts";
import registerVenice from "../extensions/venice/index.ts";

/** Script the model, but run codemode and its nested tool calls through Pi's real agent loop. */
async function makeSession(t: TestContext, defaultTools: string[] = []) {
	const dir = await mkdtemp(join(tmpdir(), "pi-venice-codemode-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const faux = fauxProvider();
	const settingsManager = SettingsManager.inMemory({ defaultTools: ["+codemode", ...defaultTools] });
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager,
		extensionFactories: [createCodemodeExtension(), registerVenice, (pi) => pi.registerProvider(faux.provider)],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		model: faux.getModel(),
		settingsManager,
		resourceLoader,
		sessionManager: SessionManager.inMemory(dir),
	});
	t.after(() => session.dispose());

	async function run(code: string) {
		const call = fauxToolCall("codemode", { code });
		faux.setResponses([fauxAssistantMessage(call, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		await session.prompt("Run the script");
		const result = session.messages.find((message) => message.role === "toolResult" && message.toolCallId === call.id);
		assert.ok(result?.role === "toolResult");
		const output = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		assert.equal(result.isError, false, output);
		return output;
	}

	return { session, run };
}

describe("Venice tools in Pi's codemode sandbox", () => {
	it("discovers the venice namespace alias only after opt-in, without calling Venice", async (t) => {
		const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected request during discovery"));
		const { session, run } = await makeSession(t);
		assert.doesNotMatch(await run('return await api("venice")'), /venice_augment|venice_search|venice_scrape/);

		session.setActiveToolsByName(["codemode", "venice_search", "venice_scrape"]);
		// A missing alias falls back to text search, which can still find both tools.
		const enabled = await run(`
			const alias = await api("venice");
			if (alias !== await api("venice_augment")) throw new Error("venice did not resolve to venice_augment");
			return alias;
		`);
		assert.match(enabled, /venice_augment/);
		assert.match(enabled, /tools\.venice_search\(/);
		assert.match(enabled, /tools\.venice_scrape\(/);
		assert.equal(fetch.mock.callCount(), 0);
	});

	it("chains structured search results into a scrape and reads the returned markdown", async (t) => {
		const url = "https://example.org/releases";
		const fetch = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
			if (String(input) === `${VENICE_BASE_URL}/augment/search`) {
				return Response.json({ results: [{ title: "Releases", url, content: "Preview" }] });
			}
			assert.equal(String(input), `${VENICE_BASE_URL}/augment/scrape`);
			return Response.json({ url, content: "# Release notes" });
		});
		const { session, run } = await makeSession(t, ["+venice_search", "+venice_scrape"]);
		await session.modelRuntime.setRuntimeApiKey("venice", "test-key");
		const output = await run(`
			const { results } = await tools.venice_search({ query: "pi releases" });
			const page = await tools.venice_scrape({ url: results[0].url });
			return results[0].title + ": " + page.content;
		`);
		assert.match(output, /Releases: # Release notes/);
		const bodies = fetch.mock.calls.map((call) => JSON.parse(String(call.arguments[1]?.body)));
		assert.deepEqual(bodies, [{ query: "pi releases" }, { url }]);
	});
});
