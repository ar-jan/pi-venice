/** How the Venice tools reach a provider: the nearest one the session's agents may use. */
import { PluginError } from "@earendil-works/pi-roam/v1";
import type { HeldThing } from "@earendil-works/pi-roam/v1/worker/harness";
import type { VeniceProvider } from "./contract.ts";
import { messages } from "./messages.ts";
import { venicePlugin } from "./plugin.ts";

export type HeldProvider = HeldThing<typeof VeniceProvider>;
export type NearestProvider = () => HeldProvider | undefined;

export function noProvider(): PluginError {
	return new PluginError(
		venicePlugin.id("no-provider"),
		"venice: no Venice AI model provider here that this session may use; ask a person to add one in the place's Settings",
		{ message: messages.message("noProvider") },
	);
}
