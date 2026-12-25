/** The plugin's pages: signing in to make a provider, its Settings, the tools' switches and their transcript lines. */
import { defineFacet, type InputOf, Translations } from "@earendil-works/pi-roam/v1";
import { type AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import { Button, Collapsible, Form, Stack } from "@earendil-works/elanor-react";
import {
	type Access,
	CheckRow,
	ErrorLine,
	ExpandLessIcon,
	ExpandMoreIcon,
	InputRow,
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
	RowNote,
	useMessageText,
	useWatch,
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

/** The gateway address, for whoever may set it (a person with Admin). */
function Gateway({ configure }: { readonly configure: Access<typeof VeniceProvider.contract, "configure"> }) {
	const { t } = useMessages(messages);
	const saved = useWatch(configure.baseUrl);
	const [open, setOpen] = useState<boolean>();
	const [draft, setDraft] = useState<string>();
	const action = useAction(configure);
	if (saved === undefined) return null;
	const shown = draft ?? saved;
	const trimmed = shown.trim();
	const invalid = trimmed !== "" && !validAddress(trimmed);
	const dirty = trimmed !== saved;
	const save = async () => {
		if (!dirty || invalid || action.pending) return;
		const done = await action.run((ctx) => configure.setBaseUrl({ baseUrl: trimmed === "" ? null : trimmed }, ctx));
		if (done.kind === "done") setDraft(undefined);
	};
	return (
		<Collapsible.Root open={open ?? false} onOpenChange={setOpen}>
			<Collapsible.Trigger
				data-venice-advanced
				render={<Button hierarchy="tertiary" iconEnd={open ? <ExpandLessIcon /> : <ExpandMoreIcon />} />}
			>
				{t("advanced")}
			</Collapsible.Trigger>
			<Collapsible.Panel keepMounted>
				<Form aria-label={t("baseUrl")} onFormSubmit={() => void save()}>
					<Stack align="stretch" gap="small">
						<div inert={action.pending}>
							<RowList>
								<InputRow
									data={{ "data-venice-base-url": saved, "data-venice-base-url-field": "" }}
									label={t("baseUrl")}
									onChange={setDraft}
									placeholder="http://127.0.0.1:8787/api/v1"
									value={shown}
								/>
							</RowList>
						</div>
						<RowNote>{t("baseUrlHint")}</RowNote>
						<ErrorLine text={invalid ? t("baseUrlInvalid") : action.error} />
						<Stack align="end">
							<Button data-venice-save-base-url disabled={!dirty || invalid} pending={action.pending} type="submit">
								{t("save")}
							</Button>
						</Stack>
					</Stack>
				</Form>
			</Collapsible.Panel>
		</Collapsible.Root>
	);
}

/** Something that can be a gateway address: http(s), no spaces and no user name. The server checks it whole. */
function validAddress(value: string): boolean {
	if (/\s/.test(value)) return false;
	try {
		const url = new URL(value);
		return (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === "";
	} catch {
		return false;
	}
}

/** Enters another key, for the address shown as it is entered. */
function SignIn({ signIn }: { readonly signIn: Access<typeof VeniceProvider.contract, "signIn"> }) {
	const { t } = useMessages(messages);
	const baseUrl = useWatch(signIn.baseUrl);
	const signingIn = useAction(signIn);
	if (baseUrl === undefined) return null;
	return (
		<>
			{/* A key entered elsewhere, or before the address changed (hence the key), was not for this address. */}
			<SignInResume value="started-here">
				<SignInForm
					key={baseUrl}
					flow={FLOW}
					Icon={RefreshIcon}
					label={t("signIn")}
					name={VENICE_NAME}
					onDone={(attempt) => void signingIn.run((ctx) => signIn.signInAt({ attempt, baseUrl }, ctx))}
					press="row"
				/>
			</SignInResume>
			{baseUrl === "" ? null : <RowNote>{t("keyGoesTo", baseUrl)}</RowNote>}
			<ErrorLine text={signingIn.error} />
		</>
	);
}

export function VeniceSettings({
	thing,
	held,
	readOnly,
}: ThingSettingsProps<typeof VeniceProvider, typeof SETTINGS_READ>) {
	const text = useMessageText();
	const manage = readOnly ? undefined : held.can.manage;
	const refreshing = useAction(manage);
	const { info, models, modelsRefreshedAt, promptCache } = held.data;
	const configure = readOnly ? undefined : held.can.configure;
	const signIn = readOnly ? undefined : held.can.signIn;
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
			{signIn === undefined ? null : <SignIn signIn={signIn} />}
			<PromptCacheSettings promptCache={promptCache} provider={thing} set={manage?.setPromptCache} />
			{configure === undefined ? null : <Gateway configure={configure} />}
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
