/**
 * The plugin's kinds: the Venice model provider (one person's API key, shared through the place it is
 * made in), and the switches of the tools that work over it.
 */
import { arr, editor, type IdOf, method, nul, obj, str, union, unknown, viewer } from "@earendil-works/pi-roam/v1";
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
		 * Sets the gateway address requests go to (`http://127.0.0.1:8787/api/v1`), or `null` for Venice's own.
		 * A different address needs its own key: the stored one is dropped and someone signs in again.
		 */
		setBaseUrl: method(obj({ baseUrl: union([str({ max: 2000 }), nul()]) }), str()),
		/**
		 * The caller's finished sign-in replaces the key, entered for address `baseUrl` (as the `baseUrl` state had it):
		 * refused when the provider uses another one by now. `signInAgain` is this for Venice's own address.
		 */
		signInAt: method(obj({ attempt: AttemptId, baseUrl: str({ max: 2000 }) })),
		/**
		 * Its image models' definitions but their address, with Venice's prices and options: Pi Roam's own lists leave
		 * those out.
		 */
		imageModels: method(obj({}), arr(unknown())),
	},
	ticks: {
		// All Admin's: the address may be internal. Where someone's next key goes is a person's decision, so an agent
		// with Admin sees the address and asks a person to change it.
		configure: { label: messages.message("tickConfigure"), for: "people", gives: ["baseUrl", "setBaseUrl"] },
		signIn: { label: messages.message("tickSignIn"), for: "people", gives: ["baseUrl", "signInAt"] },
		view: { label: messages.message("tickView"), for: "agents", gives: ["baseUrl"] },
		images: { label: messages.message("tickImages"), for: "agents", gives: ["imageModels"], atLeast: viewer },
	},
	input: obj({ attempt: AttemptId }),
});

export type VeniceProviderId = IdOf<typeof VeniceProvider>;
export const VeniceProviderId = str<VeniceProviderId>();

/** In the order Settings shows them. */
export const VENICE_TOOLS = ["search", "scrape", "image", "image_models"] as const;
export const VENICE_TOOLS_NAME = "Venice tools";

/** Pi Roam seeds one in Pi with every switch on; a place overrides or disables it. */
export const VeniceTools = venicePlugin.thing("tools", toolSwitches(VENICE_TOOLS, VENICE_TOOLS_NAME));
