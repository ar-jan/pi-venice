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
		noProvider: "These tools need a Venice AI model provider that this session may use.",
		tickImages: "See its image models' prices and options",
		// The tools' Settings.
		toolsTitle: "Venice tools",
		toolsNote: "Agents use the nearest Venice AI provider's key. Venice bills every call to it.",
		toolsHidden: "Disabled here: agents here and below get no Venice tools.",
		toolSearch: "Search the web",
		toolScrape: "Read web pages",
		toolImage: "Generate and edit images",
		toolImageLine: "With Venice's own options, such as a cheaper quality.",
		toolImageModels: "List image models with their prices",
		// A call's line in the transcript, while it runs and after.
		cardSearching: (query: string) => `Searching the web for ${query}`,
		cardSearched: (query: string) => `Searched the web for ${query}`,
		cardSearchingNothing: "Searching the web",
		cardSearchedNothing: "Searched the web",
		cardReading: (url: string) => `Reading ${url}`,
		cardRead: (url: string) => `Read ${url}`,
		cardReadingNothing: "Reading a web page",
		cardReadNothing: "Read a web page",
		cardGenerating: (model: string) => `Generating images with ${model}`,
		cardGenerated: (model: string) => `Generated images with ${model}`,
		cardGeneratingNothing: "Generating images",
		cardGeneratedNothing: "Generated images",
		cardListing: (query: string) => `Listing Venice image models for ${query}`,
		cardListed: (query: string) => `Listed Venice image models for ${query}`,
		cardListingNothing: "Listing Venice image models",
		cardListedNothing: "Listed Venice image models",
		imageMade: "Generated with Venice",
	},
});
