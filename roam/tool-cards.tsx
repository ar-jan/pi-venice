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

/** A card placing the call's argument `argument`; without words for one, since arguments are the model's, unchecked. */
function card(argument: string, running: Verb, done: Verb): ToolCard {
	const label = (call: CardCall, verb: Verb): Label => {
		const value = call.args.kind === "object" ? call.args.value[argument] : undefined;
		return typeof value === "string"
			? { kind: "tool", verb: messages.message(`card${verb}`, value), object: value }
			: { kind: "tool", verb: messages.message(`card${verb}Nothing`) };
	};
	return { describe: (call) => label(call, done), running: (call) => label(call, running) };
}

/** The saved paths in a call's subject, all that a settled script keeps of it (stored data: checked). */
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
	const paths = pathsOf(call.subject?.images);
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
