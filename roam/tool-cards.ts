/** What the transcript says of a Venice tool's call. */
import { agentTool, type MessageData } from "@earendil-works/pi-roam/v1";
import type { CardCall, Label, ToolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { VeniceTools } from "./contract.ts";
import { messages } from "./messages.ts";

type Verb = "Searching" | "Searched" | "Reading" | "Read";

/** A card placing the call's argument `argument`; without words for one, since arguments are the model's, unchecked. */
function card(argument: string, running: Verb, done: Verb): ToolCard {
	const label = (call: CardCall, verb: Verb): Label => {
		const value = call.args.kind === "object" ? call.args.value[argument] : undefined;
		if (typeof value !== "string") return { kind: "tool", verb: messages.message(`card${verb}Nothing`) };
		const placed: MessageData = messages.message(`card${verb}`, value);
		return { kind: "tool", verb: placed, object: value };
	};
	return { describe: (call) => label(call, done), running: (call) => label(call, running) };
}

export const TOOL_CARDS: readonly { readonly tool: string; readonly card: ToolCard }[] = [
	{ tool: agentTool(VeniceTools.name, "search"), card: card("query", "Searching", "Searched") },
	{ tool: agentTool(VeniceTools.name, "scrape"), card: card("url", "Reading", "Read") },
];
