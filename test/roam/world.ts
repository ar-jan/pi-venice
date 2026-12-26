/** A Pi Roam server with this plugin and a stand-in for Venice's API, for the tests here. */
import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { makeThing, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { CredentialSignIns } from "@earendil-works/pi-roam/v1/server/auth";
import {
	builtInPlugin,
	ids,
	type PagePerson,
	person,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestHarnessOptions,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { VeniceProvider, type VeniceProviderId } from "../../roam/contract.ts";

const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));
const VENICE = "https://api.venice.ai/api/v1/";

export const KEY = "venice-test-key";

/**
 * Copy the plugin outside the repo so Pi Roam's plugin builder doesn't treat
 * `node_modules/@earendil-works/pi-roam` as plugin source.
 */
export async function pluginCopy(): Promise<{ readonly dir: string; remove(): Promise<void> }> {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-venice-roam-")));
	const dir = join(root, "pi-venice");
	for (const part of ["package.json", "core", "roam"]) {
		await cp(join(REPOSITORY, part), join(dir, part), { recursive: true });
	}
	return { dir, remove: () => rm(root, { recursive: true, force: true }) };
}

export type VeniceRequest = { readonly base: string; readonly path: string; readonly key: string | null; readonly body: any };
export type Answer = (request: VeniceRequest) => Response | undefined;

const usd = (amount: number) => ({ usd: amount, diem: amount });

export const CATALOG: Readonly<Record<string, unknown[]>> = {
	text: [
		{
			id: "claude-test",
			type: "text",
			model_spec: {
				name: "Claude Test",
				privacy: "anonymized",
				availableContextTokens: 200_000,
				maxCompletionTokens: 32_000,
				capabilities: { supportsFunctionCalling: true, supportsVision: true },
				pricing: { input: usd(3), output: usd(15), cache_input: usd(0.3), cache_write: usd(3.75) },
			},
		},
	],
	decision: [
		{ id: "jev-test", type: "decision", model_spec: { name: "Jev Test", privacy: "private", pricing: { input: usd(1) } } },
	],
	image: [
		{
			id: "z-image-turbo",
			type: "image",
			model_spec: {
				name: "Z Image",
				privacy: "private",
				constraints: { widthHeightDivisor: 16, promptCharacterLimit: 1000 },
				pricing: { generation: usd(0.01) },
			},
		},
		{
			id: "fancy-image",
			type: "image",
			model_spec: {
				name: "Fancy Image",
				privacy: "anonymized",
				constraints: {
					aspectRatios: ["1:1", "16:9"],
					resolutions: ["1K", "2K"],
					defaultResolution: "1K",
					qualities: ["low", "high"],
					defaultQuality: "high",
				},
				pricing: { quality: { "1K": { low: usd(0.02), high: usd(0.26) }, "2K": { low: usd(0.05), high: usd(0.5) } } },
			},
		},
	],
	inpaint: [
		{
			id: "fancy-edit",
			type: "inpaint",
			model_spec: { name: "Fancy Edit", privacy: "private", pricing: { inpaint: usd(0.04) } },
		},
	],
};

export const json = (body: unknown, status = 200) => Response.json(body, { status });

export const ONE_PIXEL_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	"base64",
);

/** Intercepts this process's requests to Venice (shared by the test server and worker); other requests pass through. */
export class FakeVenice {
	readonly requests: VeniceRequest[] = [];
	/** Base URLs to intercept; request paths are recorded relative to the matching base. */
	readonly bases = new Set<string>([VENICE]);
	/** Custom handler checked first; returning `undefined` falls through to default catalog responses. */
	answer: Answer = () => undefined;
	/** Optional gate awaited before responding, to pause in-flight requests. */
	before: (request: VeniceRequest) => Promise<void> = async () => {};
	readonly #real = globalThis.fetch;

	constructor() {
		globalThis.fetch = async (input, init) => {
			const request = new Request(input, init);
			const base = [...this.bases].find(
				(candidate) =>
					request.url.startsWith(candidate.endsWith("/") ? candidate : `${candidate}/`),
			);
			if (base === undefined) return this.#real(input, init);
			const text = await request.text();
			const seen: VeniceRequest = {
				base,
				path: request.url.slice(base.length).replace(/^\/+/, ""),
				key: request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null,
				body: text === "" ? undefined : JSON.parse(text),
			};
			this.requests.push(seen);
			await this.before(seen);
			const answer = this.answer(seen);
			if (answer !== undefined) return answer;
			const type = /^models\?type=(\w+)$/.exec(seen.path)?.[1];
			return type === undefined ? json({ error: `not faked: ${seen.path}` }, 404) : json({ data: CATALOG[type] });
		};
	}

	/** The last request whose path starts with `path`. */
	last(path: string): VeniceRequest | undefined {
		return this.requests.findLast((request) => request.path.startsWith(path));
	}

	/** Answers at `base` too, as a gateway in front of Venice would. */
	at(base: string): void {
		this.bases.add(base.replace(/\/+$/, ""));
	}

	restore(): void {
		globalThis.fetch = this.#real;
	}
}

export async function makeProvider(
	server: Pick<TestServer, "host">,
	workspace: WorkspaceId,
	maker: PagePerson,
	key = KEY,
	baseUrl?: string,
): Promise<VeniceProviderId> {
	return server.host.root(async (ctx) => {
		const signIns = await ctx.get(CredentialSignIns, { person: maker.person });
		const attempt = await signIns.hold({ flow: flowOf(VeniceProvider), credential: { key } }, ctx);
		const by = { kind: "person", person: maker.person } as const;
		const input = baseUrl === undefined ? { attempt } : { attempt, baseUrl };
		return (
			await makeThing(
				await ctx.get(Things, {}),
				VeniceProvider,
				{ workspace, name: "Venice", input, by },
				ctx,
			)
		).thing;
	}, context);
}

export type World = {
	readonly venice: FakeVenice;
	readonly server: TestServer;
	readonly harness: TestHarness;
	readonly maker: PagePerson;
	/** Runs `code` as a code mode script of the session's agent; its value. */
	script(code: string): Promise<any>;
	/** As `script`, for one expected to fail: its error text. */
	failing(code: string): Promise<string>;
	close(): Promise<void>;
};

/** A session with this plugin, and `beside`'s worker facets (built-in plugins' folders). */
export async function world(
	options: Partial<TestHarnessOptions> & { readonly beside?: readonly string[] } = {},
	locate?: (server: TestServer) => Promise<TestHarnessOptions["location"]>,
): Promise<World> {
	const { beside = [], ...rest } = options;
	const venice = new FakeVenice();
	const plugin = await pluginCopy();
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	const close = async () => {
		try {
			await harness?.close(context);
		} finally {
			await server?.close(context);
			venice.restore();
			await plugin.remove();
		}
	};
	try {
		server = await testServer({ plugins: [plugin.dir, TEST_MODEL_PROVIDER] }, context);
		const location = await locate?.(server);
		harness = await testHarness(
			server,
			{ plugins: [plugin.dir, ...beside], ...(location === undefined ? {} : { location }), ...rest },
			context,
		);
		const maker = await person(server, { name: "Maker", in: [harness.workspace], role: "admin" }, context);
		const h = harness;
		const run = async (code: string) => {
			h.respond([
				fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("ok")]),
			]);
			const settled = await h.ask("go", context);
			if (settled.status !== "done") throw new Error(`the script's turn ended ${settled.status}: ${JSON.stringify(settled)}`);
			return h.results().findLast(({ tool }) => tool === "codemode")!;
		};
		return {
			venice,
			server,
			harness,
			maker,
			script: async (code) => {
				const { text, isError } = await run(code);
				if (isError) throw new Error(text);
				return JSON.parse(text.slice(text.indexOf("Output:\n") + "Output:\n".length));
			},
			failing: async (code) => {
				const { text, isError } = await run(code);
				if (!isError) throw new Error(`did not fail: ${text}`);
				return text;
			},
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

/** As `world`, its session working on this device in a folder of its own, which is also the home folder. */
export async function machineWorld(
	options: Parameters<typeof world>[0] = {},
): Promise<World & { readonly folder: string }> {
	const folder = await realpath(await mkdtemp(join(tmpdir(), "pi-venice-work-")));
	const home = process.env.HOME;
	const restore = async () => {
		if (home === undefined) delete process.env.HOME;
		else process.env.HOME = home;
		await rm(folder, { recursive: true, force: true });
	};
	// Point HOME at the temp folder so session uploads stay isolated.
	process.env.HOME = folder;
	try {
		const beside = [...(options.beside ?? []), builtInPlugin("providers"), builtInPlugin("environments")];
		const w = await world({ ...options, beside }, async (server) => {
			const machine = await server.host.root(async (ctx) => {
				const one = await ctx.get(OneThing, { kind: ThisDevice.name });
				return ids.thing(await until(one.thing, (id) => id !== "", within("this device", ctx)), ThisDevice);
			}, context);
			return { machine, folder: ids.folder(folder) };
		});
		return { ...w, folder, close: () => w.close().finally(restore) };
	} catch (error) {
		await restore();
		throw error;
	}
}

/** Waits until the session's worker holds `provider` with Use. */
export async function ready(w: World, provider: VeniceProviderId): Promise<void> {
	await w.harness.held(provider, (held) => held.granted.has("use"), within("the provider held", context));
}
