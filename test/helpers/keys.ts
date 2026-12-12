import { afterEach, beforeEach } from "node:test";

// Keep shell credentials out of key lists and assertion output.
function keyEnvNames(): string[] {
	return Object.keys(process.env).filter((name) => /^(?:VENICE_API_KEY(?:_\d+)?|PV_TEST_UNSET_KEY)$/i.test(name));
}

export function isolateKeyEnvironment(): void {
	let saved: NodeJS.ProcessEnv;
	beforeEach(() => {
		const names = keyEnvNames();
		saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
		for (const name of names) delete process.env[name];
	});
	afterEach(() => {
		for (const name of keyEnvNames()) delete process.env[name];
		Object.assign(process.env, saved);
	});
}
