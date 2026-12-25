/** Texts people see. */
import { venicePlugin } from "./plugin.ts";

export const messages = venicePlugin.messages({
	en: {
		title: "Venice AI",
		apiKey: "Venice API key",
		signIn: "Sign in again",
		finishSignIn: "Enter a Venice API key first.",
		keyInvalid: "That is not a Venice API key. Copy it again from venice.ai, without spaces.",
		personOnly: "Only a person can sign in to Venice.",
		needsKey: "Venice needs an API key. Open the provider's Settings and sign in again.",
		catalogFailed: "The Venice model list could not be loaded.",
	},
});
