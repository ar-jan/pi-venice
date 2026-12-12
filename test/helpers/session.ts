import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import registerVenice, { createVeniceProvider } from "../../extensions/venice/index.ts";

async function agentDir(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pi-venice-session-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

/** Real Pi session with only scripted model responses. Tools still require explicit opt-in. */
export async function makeSession(t: TestContext, defaultTools?: string[]) {
	const dir = await agentDir(t);
	const faux = fauxProvider();
	const settingsManager = SettingsManager.inMemory({ defaultTools });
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
	return { session, faux };
}

/** Resolve the gateway through Pi's models.json handling, without making a catalog request. */
export async function gatewayRegistry(t: TestContext, header: string) {
	const modelsPath = join(await agentDir(t), "models.json");
	const venice = { baseUrl: "https://gateway.example/venice/v1/", headers: { "X-Custom-Gateway": header } };
	await writeFile(modelsPath, JSON.stringify({ providers: { venice } }));
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("venice", async () => ({ type: "api_key", key: "gw-key" }));
	const runtime = await ModelRuntime.create({ credentials, modelsPath });
	const registry = new ModelRegistry(runtime);
	const initialRefresh = t.mock.method(runtime, "refresh");
	registry.registerProvider(createVeniceProvider());
	await initialRefresh.mock.calls[0]?.result;
	return registry;
}
