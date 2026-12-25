/**
 * Pi's side of Venice API keys: `/login venice`, the `/venice-key` selector's labels, and the saved
 * choice. Selection and HTTP 402 failover are shared; see core/key-rotation.ts.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ApiKeyAuth, type ApiKeyCredential, envApiKeyAuth, type ProviderEnv } from "@earendil-works/pi-ai";
import { getAgentDir, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { FALLBACK_KEY_PREFIX, fallbackIndex, nextFallbackIndex } from "../../core/key-rotation.ts";

const UNVERIFIED_STORE = "Pi could not verify the Venice entry in the active credential store. Login stopped.";

/** What a login check saw of the active store's Venice entry, through this login's own resolve. */
interface LoginCheck {
	observed: boolean;
	stored?: ApiKeyCredential;
}

/**
 * Pi persists the login result as a replacement. Only the host's store sees the raw current
 * credential, so login refuses to replace one that works. A stored key that does not resolve (a
 * failing `!command` or an unset `$VAR`) can be entered again: its `env`, which holds the fallback
 * keys, is copied onto the new credential.
 */
export function veniceApiKeyAuth(getRegistry: () => ModelRegistry | undefined): ApiKeyAuth {
	const base = envApiKeyAuth("Venice API key", ["VENICE_API_KEY"]);
	const loginCheck = new AsyncLocalStorage<LoginCheck>();

	/** The env of the stored entry that login replaces, or undefined when nothing is stored. */
	async function replaceableEnv(registry: ModelRegistry): Promise<ProviderEnv | undefined> {
		const check: LoginCheck = { observed: false };
		// A runtime override hides the stored entry from resolution. Any other status is only a snapshot.
		const resolved = registry.getProviderAuthStatus("venice").source === "runtime"
			? undefined
			: await loginCheck.run(check, () => registry.getProviderAuth("venice"));
		if (!check.observed || check.stored?.key) {
			throw new Error(
				"Login can only set the first Venice key. To add a fallback, set the next unused VENICE_API_KEY_N (starting at 2) in the environment or in the active Venice credential's env.",
			);
		}
		// Without a usable stored key, the resolver can still supply VENICE_API_KEY.
		if (resolved?.auth.apiKey) {
			const name = `${FALLBACK_KEY_PREFIX}${nextFallbackIndex(check.stored?.env)}`;
			throw new Error(
				`VENICE_API_KEY is set, so Venice is configured from the environment and a stored key would override it. Add a fallback with: export ${name}=<key>`,
			);
		}
		return check.stored?.env;
	}

	return {
		...base,
		resolve(input) {
			// The store hands over the entry with its key resolved: undefined when a $VAR or !command
			// does not resolve, while its env stays as written. Observed only for this login's request.
			const check = loginCheck.getStore();
			if (check) {
				check.observed = true;
				check.stored = input.credential;
			}
			return base.resolve(input);
		},
		login: async (interaction) => {
			const registry = getRegistry();
			if (!registry) throw new Error(UNVERIFIED_STORE);
			await replaceableEnv(registry);
			const credential = await base.login!(interaction);
			if (!credential.key?.trim()) throw new Error("Venice API key cannot be blank.");
			// Another process can change the entry while the prompt is open. Keep the env it has now.
			const env = await replaceableEnv(registry);
			interaction.signal.throwIfAborted();
			if (registry !== getRegistry()) throw new Error(UNVERIFIED_STORE);
			return env ? { ...credential, env } : credential;
		},
	};
}

/** Short, non-reversible display form used by `/venice-key`. */
export function maskedKey(key: string): string {
	return key.length <= 4 ? "****" : `…${key.slice(-4)}`;
}

/** The env variable a fallback key came from, when it can be determined. */
function keyVariable(key: string, env: ProviderEnv | undefined): string | undefined {
	for (const source of [env, process.env]) {
		for (const [name, value] of Object.entries(source ?? {})) {
			if (fallbackIndex(name) === undefined || typeof value !== "string") continue;
			const keys = value
				.split(/[\s,]+/)
				.map((candidate) => candidate.trim());
			if (keys.includes(key)) return name;
		}
	}
	return undefined;
}

export interface KeyChoice {
	key: string;
	label: string;
}

/** Labels for the selector: number, source variable, masked key, and the current marker. */
export function describeKeys(
	keys: readonly string[],
	env: ProviderEnv | undefined,
	source: string | undefined,
	active: string | undefined,
): KeyChoice[] {
	return keys.map((key, index) => {
		const from = index === 0 ? (source ?? "primary") : (keyVariable(key, env) ?? `fallback ${index + 1}`);
		const marker = key === active ? "●" : " ";
		return { key, label: `${marker} ${index + 1}. ${from} (${maskedKey(key)})` };
	});
}

/** Stable, non-secret way to remember a key across runs. */
const PREFERENCE_FILE = "venice-keys.json";

function preferencePath(): string {
	return join(getAgentDir(), PREFERENCE_FILE);
}

export function loadPreferredKeyHash(): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(preferencePath(), "utf8")) as { active?: unknown };
		return typeof parsed.active === "string" ? parsed.active : undefined;
	} catch {
		return undefined;
	}
}

export function savePreferredKeyHash(hash: string): void {
	try {
		const path = preferencePath();
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ active: hash }, null, 2)}\n`, "utf8");
	} catch {
		// Selection still applies for this process when the preference file is not writable.
	}
}
