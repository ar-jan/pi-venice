// Making a Venice provider and its Settings, in a real browser on a real server.
// roam-test: server test/roam/page-server.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { InputOf } from "@earendil-works/pi-roam/v1";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { type MakeState, ThingPart } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import type { VeniceProvider, VeniceProviderId } from "../../roam/contract.ts";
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
});
