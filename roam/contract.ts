/**
 * The plugin's kinds: the Venice model provider (one person's API key, shared through the place it is
 * made in), and the switches of the tools that work over it.
 */
import { arr, editor, type IdOf, method, obj, str, unknown, viewer } from "@earendil-works/pi-roam/v1";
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
	methods: {
		/** Its image models' whole definitions, with Venice's prices and options: Pi Roam's own lists leave those out. */
		imageModels: method(obj({}), arr(unknown())),
	},
	ticks: {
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
