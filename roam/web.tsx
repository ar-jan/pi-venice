/** The plugin's pages: signing in to make a provider, its Settings, the tools' switches and their transcript lines. */
import { defineFacet, type InputOf, Translations } from "@earendil-works/pi-roam/v1";
import { type AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import {
	CheckRow,
	ErrorLine,
	type MakeProps,
	NeurologyIcon,
	PublicIcon,
	RefreshIcon,
	RowList,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMakeState,
	useMessages,
	useMessageText,
} from "@earendil-works/pi-roam/v1/web";
import { SignInForm, SignInResume } from "@earendil-works/pi-roam/v1/web/auth";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { ModelsRefreshedRow, ModelsRow, PromptCacheSettings } from "@earendil-works/pi-roam/v1/web/providers";
import { toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import { VENICE_NAME, VENICE_TOOLS, VeniceProvider, VeniceTools } from "./contract.ts";
import { messages } from "./messages.ts";
import { TOOL_CARDS } from "./tool-cards.tsx";

const FLOW = flowOf(VeniceProvider);

export function VeniceMake({ onState, blocked }: MakeProps<InputOf<typeof VeniceProvider>>) {
	const { t } = useMessages(messages);
	const [attempt, setAttempt] = useState<AttemptId>();
	useMakeState(
		onState,
		() =>
			attempt === undefined
				? { kind: "missing", line: t("finishSignIn") }
				: { kind: "ready", input: { attempt }, name: VENICE_NAME },
		[attempt, t],
	);
	return (
		<div data-venice-make inert={blocked}>
			{/* A sign-in finished in another form was not for this provider. */}
			<SignInResume value="started-here">
				<SignInForm
					flow={FLOW}
					name={VENICE_NAME}
					onDone={setAttempt}
					onUndone={() => setAttempt(undefined)}
					press="choices"
				/>
			</SignInResume>
		</div>
	);
}

export const SETTINGS_READ = ["info", "models", "modelsRefreshedAt", "promptCache"] as const;

export function VeniceSettings({
	thing,
	held,
	readOnly,
}: ThingSettingsProps<typeof VeniceProvider, typeof SETTINGS_READ>) {
	const { t } = useMessages(messages);
	const text = useMessageText();
	const manage = readOnly ? undefined : held.can.manage;
	const refreshing = useAction(manage);
	const signingIn = useAction(manage);
	const { info, models, modelsRefreshedAt, promptCache } = held.data;
	return (
		<>
			<RowList data={{ "data-venice-settings": "" }}>
				<ModelsRow models={models.rows} providerName={VENICE_NAME} />
				<ModelsRefreshedRow
					refreshedAt={modelsRefreshedAt}
					refresh={
						manage === undefined
							? undefined
							: {
									run: () => void refreshing.run((ctx) => manage.refreshModels({}, ctx)),
									pending: refreshing.pending,
								}
					}
				/>
			</RowList>
			<ErrorLine
				text={refreshing.error ?? (info.catalog.kind === "failed" ? text(info.catalog.message) : undefined)}
			/>
			{manage === undefined ? null : (
				<>
					<SignInForm
						flow={FLOW}
						Icon={RefreshIcon}
						label={t("signIn")}
						name={VENICE_NAME}
						onDone={(attempt) => void signingIn.run((ctx) => manage.signInAgain({ attempt }, ctx))}
						press="row"
					/>
					<ErrorLine text={signingIn.error} />
				</>
			)}
			<PromptCacheSettings promptCache={promptCache} provider={thing} set={manage?.setPromptCache} />
		</>
	);
}

export default defineFacet((_host, self) => {
	thingPage(self, VeniceProvider, {
		title: messages.message("title"),
		icon: NeurologyIcon,
		views: [],
		configuration: true,
		make: { component: VeniceMake },
		settings: { component: VeniceSettings, read: SETTINGS_READ },
	});
	switchesPage(self, VeniceTools, {
		title: messages.message("toolsTitle"),
		icon: PublicIcon,
		makeRow: CheckRow,
		switches: VENICE_TOOLS,
		note: messages.message("toolsNote"),
		hiddenLine: messages.message("toolsHidden"),
		labels: {
			search: { label: messages.message("toolSearch") },
			scrape: { label: messages.message("toolScrape") },
			image: { label: messages.message("toolImage"), line: messages.message("toolImageLine") },
			image_models: { label: messages.message("toolImageModels") },
		},
	});
	for (const { tool, card } of TOOL_CARDS) toolCard(self, tool, card);
	self.contribute(Translations, messages.translations);
});
