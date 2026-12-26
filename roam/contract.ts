/**
 * The plugin's kinds: the Venice model provider (one person's API key, shared through the place it is
 * made in), and the switches of the tools that work over it.
 */
import { arr, editor, type IdOf, method, nul, obj, opt, str, union, unknown, viewer } from "@earendil-works/pi-roam/v1";
import { AttemptId } from "@earendil-works/pi-roam/v1/auth";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { ModelProvider, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { messages } from "./messages.ts";
import { venicePlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

export const VENICE_NAME = "Venice AI";
export const VENICE_PROVIDER_TYPE = "venice" as ProviderTypeId;

export const VeniceProvider = venicePlugin.thing("provider", {
	implements: ModelProvider,
	version: 1,
	// A key is a person's decision; an agent asks for it.
	make: { atLeast: editor, for: "people" },
	state: { baseUrl: str() },
	methods: {
		/**
		 * Sets the gateway URL (`http://127.0.0.1:8787/api/v1`), or `null` for Venice's default.
		 * Changing the URL clears the stored key so the user can sign in again for the new endpoint.
		 */
		setBaseUrl: method(obj({ baseUrl: union([str({ max: 2000 }), nul()]) }), str()),
		/**
		 * Replace the API key using a completed sign-in attempt bound to `baseUrl`.
		 * Fails if the provider's `baseUrl` has changed. (`signInAgain` is the default-endpoint equivalent.)
		 */
		signInAt: method(obj({ attempt: AttemptId, baseUrl: str({ max: 2000 }) })),
		/**
		 * Image model definitions with Venice pricing and options (omitting `baseUrl`),
		 * which Pi Roam's standard catalog strips.
		 */
		imageModels: method(obj({}), arr(unknown())),
	},
	ticks: {
		// Admin-only because the gateway URL may be internal. Only humans can change it or sign in;
		// admin agents get read-only access.
		configure: { label: messages.message("tickConfigure"), for: "people", gives: ["baseUrl", "setBaseUrl"] },
		signIn: { label: messages.message("tickSignIn"), for: "people", gives: ["baseUrl", "signInAt"] },
		view: { label: messages.message("tickView"), for: "agents", gives: ["baseUrl"] },
		images: { label: messages.message("tickImages"), for: "agents", gives: ["imageModels"], atLeast: viewer },
	},
	input: obj({ attempt: AttemptId, baseUrl: opt(str({ max: 2000 })) }),
});

export type VeniceProviderId = IdOf<typeof VeniceProvider>;
export const VeniceProviderId = str<VeniceProviderId>();

/** Display order in Settings. */
export const VENICE_TOOLS = ["search", "scrape", "image", "image_models"] as const;
export const VENICE_TOOLS_NAME = "Venice tools";

/** Pi Roam seeds one in Pi with every switch on; a place overrides or disables it. */
export const VeniceTools = venicePlugin.thing("tools", toolSwitches(VENICE_TOOLS, VENICE_TOOLS_NAME));
