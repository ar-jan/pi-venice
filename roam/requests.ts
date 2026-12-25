/** Venice request code on a session's worker: chat, images and decisions, with the auth Pi Roam gives each request. */
import type { Provider } from "@earendil-works/pi-roam/v1";
import {
	type AssistantMessageEventStream,
	calculateCost,
	clampThinkingLevel,
	createAssistantMessageEventStream,
	getIdentityHeaders,
	isModelType,
	loadProvider,
	mergeHeaders,
	openAICompletionsApi,
} from "@earendil-works/pi-roam/v1/worker";
import { setHost } from "../core/host.ts";
import { veniceImages } from "../core/images.ts";
import { Keyring } from "../core/key-rotation.ts";
import { withVeniceRequestDefaults } from "../core/request.ts";
import { forwardToTerminal, type TerminalEvent } from "../core/stream.ts";
import { VENICE_PROVIDER_ID } from "../core/wire.ts";
import { VENICE_NAME } from "./contract.ts";

// No environment: workers inherit the server's, and a fallback key there would be its owner's.
setHost({ calculateCost, createAssistantMessageEventStream, getIdentityHeaders, isModelType, mergeHeaders, env: {} });

/**
 * `value` with `key` taken out of every string. Errors stay in the conversation, and a server may echo
 * the key in one. Pi Roam cleans them for its built-in providers only.
 */
export function withoutKey<T>(value: T, key: string | undefined): T {
	if (!key) return value;
	if (typeof value === "string") return value.replaceAll(key, "[redacted]") as T;
	if (Array.isArray(value)) return value.map((item) => withoutKey(item, key)) as T;
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, withoutKey(item, key)])) as T;
}

function cleanTerminal(event: TerminalEvent, key: string | undefined): TerminalEvent {
	const clean = <M extends { errorMessage?: string; diagnostics?: unknown }>(message: M): M => ({
		...message,
		...(message.errorMessage === undefined ? {} : { errorMessage: withoutKey(message.errorMessage, key) }),
		...(message.diagnostics === undefined ? {} : { diagnostics: withoutKey(message.diagnostics, key) }),
	});
	return event.type === "done"
		? { ...event, message: clean(event.message) }
		: { ...event, error: clean(event.error) };
}

function cleaned(stream: AssistantMessageEventStream, key: string | undefined): AssistantMessageEventStream {
	const out = createAssistantMessageEventStream();
	// Never rejects: core's usage wrapper ends every stream with a done or error event.
	void forwardToTerminal(stream, (event) => out.push(event)).then((event) => {
		out.push(cleanTerminal(event, key));
		out.end();
	});
	return out;
}

export async function veniceRequests(): Promise<Provider> {
	const chat = withVeniceRequestDefaults(openAICompletionsApi(), clampThinkingLevel);
	const images = veniceImages(new Keyring());
	// Pi Roam's worker API has no System One client of its own; pi-ai's TypeSafe provider is one, for any base URL.
	const systemOne = await loadProvider("typesafe");
	return {
		id: VENICE_PROVIDER_ID,
		name: VENICE_NAME,
		// Pi Roam resolves the auth and lists the models; this provider only sends requests.
		auth: { apiKey: { name: "Venice API key", resolve: async () => undefined } },
		getModels: () => [],
		stream: (model, context, options) => cleaned(chat.stream(model, context, options), options?.apiKey),
		streamSimple: (model, context, options) => cleaned(chat.streamSimple(model, context, options), options?.apiKey),
		generateImages: async (model, context, options) => {
			const result = await images.generateImages(model, context, options);
			return result.errorMessage === undefined
				? result
				: { ...result, errorMessage: withoutKey(result.errorMessage, options?.apiKey) };
		},
		classify: async (model, context, options) => {
			if (systemOne?.classify === undefined) throw new Error("venice: decision models are not supported by this Pi Roam");
			const result = await systemOne.classify(model, context, options);
			return result.errorMessage === undefined
				? result
				: { ...result, errorMessage: withoutKey(result.errorMessage, options?.apiKey) };
		},
	};
}
