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
import { ModelsRefreshedRow, ModelsRow } from "@earendil-works/pi-roam/v1/web/providers";
import { toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import { baseUrlOf } from "./base-url.ts";
import { VENICE_NAME, VENICE_TOOLS, VeniceProvider, VeniceTools } from "./contract.ts";
import { messages } from "./messages.ts";
import { TOOL_CARDS } from "./tool-cards.tsx";

const FLOW = flowOf(VeniceProvider);

export function VeniceMake({ onState, blocked }: MakeProps<InputOf<typeof VeniceProvider>>) {
	const { t } = useMessages(messages);
	const [attempt, setAttempt] = useState<AttemptId>();
	// Ignore prefill so an agent's make request cannot slip a gateway URL into a collapsed Advanced drawer.
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState("");
	const trimmed = draft.trim();
	let baseUrl = "";
	let invalid = false;
	if (trimmed !== "") {
		try {
			baseUrl = baseUrlOf(trimmed);
		} catch {
			invalid = true;
		}
	}
	useMakeState(
		onState,
		() => {
			if (invalid) return { kind: "missing", line: t("baseUrlInvalid") };
			if (attempt === undefined) return { kind: "missing", line: t("finishSignIn") };
			return {
				kind: "ready",
				input: baseUrl === "" ? { attempt } : { attempt, baseUrl },
				name: VENICE_NAME,
			};
		},
		[attempt, baseUrl, invalid, t],
	);
	return (
		<div data-venice-make inert={blocked}>
			<Stack align="stretch" gap="small">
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
				{baseUrl === "" ? null : <RowNote>{t("keyGoesTo", baseUrl)}</RowNote>}
				<Collapsible.Root open={open} onOpenChange={setOpen}>
					<Collapsible.Trigger
						data-venice-advanced
						render={<Button hierarchy="tertiary" iconEnd={open ? <ExpandLessIcon /> : <ExpandMoreIcon />} />}
					>
						{t("advanced")}
					</Collapsible.Trigger>
					<Collapsible.Panel keepMounted>
						<Stack align="stretch" gap="small">
							<RowList>
								<InputRow
									data={{ "data-venice-base-url-field": "" }}
									label={t("baseUrl")}
									onChange={setDraft}
									placeholder="http://127.0.0.1:8787/api/v1"
									value={draft}
								/>
							</RowList>
							<RowNote>{t("baseUrlMakeHint")}</RowNote>
							<ErrorLine text={invalid ? t("baseUrlInvalid") : undefined} />
						</Stack>
					</Collapsible.Panel>
				</Collapsible.Root>
			</Stack>
		</div>
	);
}

export const SETTINGS_READ = ["info", "models", "modelsRefreshedAt"] as const;

function Gateway({ configure }: { readonly configure: Access<typeof VeniceProvider.contract, "configure"> }) {
	const { t } = useMessages(messages);
	const saved = useWatch(configure.baseUrl);
	const [open, setOpen] = useState<boolean>();
	const [draft, setDraft] = useState<string>();
	const action = useAction(configure);
	if (saved === undefined) return null;
	const shown = draft ?? saved;
	const trimmed = shown.trim();
	let invalid = false;
	if (trimmed !== "") {
		try {
			baseUrlOf(trimmed);
		} catch {
			invalid = true;
		}
	}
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

function SignIn({ signIn }: { readonly signIn: Access<typeof VeniceProvider.contract, "signIn"> }) {
	const { t } = useMessages(messages);
	const baseUrl = useWatch(signIn.baseUrl);
	const signingIn = useAction(signIn);
	if (baseUrl === undefined) return null;
	return (
		<>
			{/* Remount via key={baseUrl} so a sign-in started for a previous gateway address cannot be reused here. */}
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
	held,
	readOnly,
}: ThingSettingsProps<typeof VeniceProvider, typeof SETTINGS_READ>) {
	const text = useMessageText();
	const manage = readOnly ? undefined : held.can.manage;
	const refreshing = useAction(manage);
	const { info, models, modelsRefreshedAt } = held.data;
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
