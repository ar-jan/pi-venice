// Making a Venice provider and its Settings, in a real browser on a real server.
// roam-test: server test/roam/page-server.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { InputOf } from "@earendil-works/pi-roam/v1";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { type MakeState, ThingPart } from "@earendil-works/pi-roam/v1/web";
import type { ItemCall } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import { VENICE_TOOLS, type VeniceProvider, type VeniceProviderId, VeniceTools } from "../../roam/contract.ts";
import { MadeImages } from "../../roam/tool-cards.tsx";
import veniceWeb, { VeniceMake } from "../../roam/web.tsx";
import { failModelLists, fakeVenice, lastKey, makeAs } from "./pages.node.ts";

/** Named here: a test loads a page facet by itself only from its own plugin's folder. */
const WEB = [{ name: "arjan.venice", facet: veniceWeb }];

type Input = InputOf<typeof VeniceProvider>;

/** Fills in the make form as a person does; the input it hands over. */
async function signedIn(page: ComponentPage, key: string): Promise<Input> {
	let state: MakeState<Input> | undefined;
	page.render(
		<VeniceMake
			blocked={false}
			onState={(next) => {
				state = next;
			}}
			workspace={page.team}
		/>,
	);
	await typeKey(page, key);
	await waitFor(() => assert.equal(state?.kind, "ready"));
	return (state as Extract<MakeState<Input>, { kind: "ready" }>).input;
}

async function typeKey(page: ComponentPage, key: string): Promise<void> {
	const field = await waitFor(() => {
		const found = document.querySelector<HTMLInputElement>('input[type="password"]');
		assert.ok(found !== null, "a masked field for the key");
		return found;
	});
	await page.user.type(field, key);
	await page.user.click(await page.screen.findByRole("button", { name: "Continue" }));
}

async function settings(page: ComponentPage): Promise<VeniceProviderId> {
	const input = await signedIn(page, "first-key");
	const provider = await makeAs(page.person, page.team, input.attempt);
	page.render(<ThingPart part="Settings" thing={provider} workspace={page.team} />);
	return provider;
}

describe("the Venice provider's pages", () => {
	it("makes a provider from a typed key, then shows its models and takes another key", async () => {
		await fakeVenice();
		const page = await componentPage({ as: "admin", facets: WEB });
		await settings(page);
		await waitFor(() => assert.match(document.body.textContent ?? "", /Models\s*1/));
		assert.equal(await lastKey(), "first-key");
		await page.user.click(await page.screen.findByRole("button", { name: /Sign in again/ }));
		await typeKey(page, "second-key");
		await waitFor(async () => assert.equal(await lastKey(), "second-key"));
	});

	it("says that the model list could not be loaded", async () => {
		await fakeVenice();
		await failModelLists();
		const page = await componentPage({ as: "admin", facets: WEB, expectErrors: "the refresh fails" });
		await settings(page);
		await page.screen.findByText("The Venice model list could not be loaded.");
	});

	it("switches one Venice tool off, both on at first", async () => {
		await fakeVenice();
		const page = await componentPage({ as: "admin", facets: WEB });
		const tools = await page.make(VeniceTools, { name: "Venice tools", input: { disabled: [] } });
		page.render(<ThingPart part="Settings" thing={tools} workspace={page.team} />);
		const shown = () =>
			[...document.querySelectorAll<HTMLElement>("[data-switch]")].map((row) => [
				row.dataset.switch,
				row.hasAttribute("data-checked"),
			]);
		const rows = (scrape: boolean) => [...VENICE_TOOLS, "manage"].map((name) => [name, name !== "scrape" || scrape]);
		await waitFor(() => assert.deepEqual(shown(), rows(true)));
		await page.user.click(document.querySelector<HTMLElement>('[data-switch="scrape"]')!);
		await waitFor(() => assert.deepEqual(shown(), rows(false)));
	});

	it("shows the files an image call saved", async () => {
		const page = await componentPage({ as: "viewer", facets: WEB });
		const call = { subject: { images: [{ path: "/work/art/dot.png" }, { mimeType: "image/png" }] } };
		page.render(<MadeImages call={call as unknown as ItemCall} />);
		await page.screen.findByText("dot.png");
		await page.screen.findByText("Generated with Venice");
		assert.equal(document.querySelectorAll("[data-venice-image]").length, 1);
	});
});
