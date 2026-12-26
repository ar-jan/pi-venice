/** What the transcript shows of a Venice tool's call: a line, and for an image each file it made. */
import { FileCard, Stack } from "@earendil-works/elanor-react";
import { agentTool, type JsonValue, lastName } from "@earendil-works/pi-roam/v1";
import { ImageIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import {
	type CardCall,
	type ItemCall,
	type Label,
	PathChip,
	type ToolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { VeniceTools } from "./contract.ts";
import { messages } from "./messages.ts";

type Verb = "Searching" | "Searched" | "Reading" | "Read" | "Generating" | "Generated" | "Listing" | "Listed";

/**
 * Build a transcript card using `call.args[argument]` when present and non-empty
 * (falls back to a generic label since model arguments are untrusted).
 */
function card(argument: string, running: Verb, done: Verb): ToolCard {
	const label = (call: CardCall, verb: Verb): Label => {
		const value = call.args.kind === "object" ? call.args.value[argument] : undefined;
		return typeof value === "string" && value.trim() !== ""
			? { kind: "tool", verb: messages.message(`card${verb}`, value), object: value }
			: { kind: "tool", verb: messages.message(`card${verb}Nothing`) };
	};
	return { describe: (call) => label(call, done), running: (call) => label(call, running) };
}

/** The saved paths in a call's subject (settled script) or live output (running script). */
function imagesOf(call: ItemCall): string[] {
	if (call.subject?.images !== undefined) return pathsOf(call.subject.images);
	if (call.output === undefined || call.output === "") return [];
	try {
		const answer: unknown = JSON.parse(call.output);
		return answer !== null && typeof answer === "object" && "images" in answer
			? pathsOf((answer as { images?: JsonValue }).images)
			: [];
	} catch {
		return [];
	}
}

/** The `path` of each `{ path }` in `images` (stored data: checked). */
function pathsOf(images: JsonValue | undefined): string[] {
	if (!Array.isArray(images)) return [];
	return images.flatMap((image) =>
		image !== null && typeof image === "object" && !Array.isArray(image) && typeof image.path === "string"
			? [image.path]
			: [],
	);
}

export function MadeImages({ call }: { readonly call: ItemCall }) {
	const { t } = useMessages(messages);
	const paths = imagesOf(call);
	if (paths.length === 0) return null;
	return (
		<Stack align="stretch" gap="xxSmall">
			{paths.map((path) => (
				<FileCard.Root data-venice-image={path} key={path}>
					<FileCard.Icon>
						<ImageIcon />
					</FileCard.Icon>
					<FileCard.Title>
						<PathChip label={lastName(path)} path={path} />
					</FileCard.Title>
					<FileCard.Description>{t("imageMade")}</FileCard.Description>
				</FileCard.Root>
			))}
		</Stack>
	);
}

export const TOOL_CARDS: readonly { readonly tool: string; readonly card: ToolCard }[] = [
	{ tool: agentTool(VeniceTools.name, "search"), card: card("query", "Searching", "Searched") },
	{ tool: agentTool(VeniceTools.name, "scrape"), card: card("url", "Reading", "Read") },
	{
		tool: agentTool(VeniceTools.name, "image"),
		card: { ...card("model", "Generating", "Generated"), standalone: true, item: MadeImages },
	},
	{ tool: agentTool(VeniceTools.name, "image-models"), card: card("query", "Listing", "Listed") },
];
