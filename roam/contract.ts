/** The Venice model provider kind: one person's API key, shared through the place it is made in. */
import { editor, type IdOf, obj, str } from "@earendil-works/pi-roam/v1";
import { AttemptId } from "@earendil-works/pi-roam/v1/auth";
import { ModelProvider, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { venicePlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

export const VENICE_NAME = "Venice AI";
export const VENICE_PROVIDER_TYPE = "venice" as ProviderTypeId;

export const VeniceProvider = venicePlugin.thing("provider", {
	implements: ModelProvider,
	version: 1,
	// A key is a person's decision; an agent asks for it.
	make: { atLeast: editor, for: "people" },
	ticks: {},
	input: obj({ attempt: AttemptId }),
});

export type VeniceProviderId = IdOf<typeof VeniceProvider>;
export const VeniceProviderId = str<VeniceProviderId>();
