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
import { failModelLists, fakeVenice, lastKey, makeAs, makeByOther, modelBases } from "./pages.node.ts";

/** Named here: a test loads a page facet by itself only from its own plugin's folder. */
const WEB = [{ name: "pi-venice", facet: veniceWeb }];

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
	const provider = await makeAs(page.person, page.team, input);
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

	it("switches one Venice tool off, all on at first", async () => {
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
		const settled = { subject: { images: [{ path: "/work/art/dot.png" }, { mimeType: "image/png" }] } };
		page.render(<MadeImages call={settled as unknown as ItemCall} />);
		await page.screen.findByText("dot.png");
		await page.screen.findByText("Generated with Venice");
		assert.equal(document.querySelectorAll("[data-venice-image]").length, 1);
		const live = { output: JSON.stringify({ images: [{ path: "/work/art/live.png", mimeType: "image/png" }] }) };
		page.render(<MadeImages call={live as unknown as ItemCall} />);
		await page.screen.findByText("live.png");
	});

	it("sets a gateway address, which drops the key until someone signs in again", async () => {
		await fakeVenice();
		const page = await componentPage({ as: "admin", facets: WEB });
		await settings(page);
		await page.loaded();
		await page.user.click(await page.screen.findByRole("button", { name: "Advanced" }));
		const field = await waitFor(() => {
			const found = document.querySelector<HTMLInputElement>('input[placeholder="http://127.0.0.1:8787/api/v1"]');
			assert.ok(found !== null, "the address field");
			return found;
		});
		await page.user.click(field);
		await page.user.type(field, "http://127.0.0.1:8787/api/v1");
		await page.user.click(document.querySelector<HTMLElement>("[data-venice-save-base-url]")!);
		await waitFor(() =>
			assert.ok(
				document.querySelector('[data-venice-base-url="http://127.0.0.1:8787/api/v1"]') !== null,
				"the saved address shows",
			),
		);
		assert.deepEqual(
			page.calls.log.filter(({ method }) => method === "setBaseUrl").map(({ args }) => args[0]),
			[{ baseUrl: "http://127.0.0.1:8787/api/v1" }],
		);
		// Its key belonged to Venice's own address: the list goes with it.
		await waitFor(() => assert.match(document.body.textContent ?? "", /Models\s*0/));

		// The next key is for the address shown beside the sign-in.
		await page.screen.findByText(/the key you enter is sent to http:\/\/127\.0\.0\.1:8787\/api\/v1/);
		await page.user.click(await page.screen.findByRole("button", { name: /Sign in again/ }));
		await typeKey(page, "gateway-key");
		await waitFor(async () => assert.equal(await lastKey(), "gateway-key"));
		await waitFor(() => assert.match(document.body.textContent ?? "", /Models\s*1/));
	});

	it("lets someone set a gateway address under Advanced when making a provider, and ignores prefill", async () => {
		await fakeVenice();
		const page = await componentPage({ as: "admin", facets: WEB });
		let state: MakeState<Input> | undefined;
		page.render(
			<VeniceMake
				blocked={false}
				onState={(next) => {
					state = next;
				}}
				prefill={{ baseUrl: "http://untrusted.example/v1" }}
				workspace={page.team}
			/>,
		);
		await typeKey(page, "make-gateway-key");
		await waitFor(() => assert.equal(state?.kind, "ready"));
		assert.equal((state as Extract<MakeState<Input>, { kind: "ready" }>).input.baseUrl, undefined);

		await page.user.click(await page.screen.findByRole("button", { name: "Advanced" }));
		const field = await waitFor(() => {
			const found = document.querySelector<HTMLInputElement>('input[placeholder="http://127.0.0.1:8787/api/v1"]');
			assert.ok(found !== null, "the address field");
			return found;
		});
		assert.equal(field.value, "");
		await page.user.click(field);
		await page.user.type(field, "not-a-url");
		await waitFor(() => assert.equal(state?.kind, "missing"));
		await page.screen.findByText(/The address must be an http:\/\/ or https:\/\/ URL/);

		await page.user.clear(field);
		await page.user.type(field, "http://127.0.0.1:8787/api/v1/");
		await page.screen.findByText(/the key you enter is sent to http:\/\/127\.0\.0\.1:8787\/api\/v1/);
		await waitFor(() =>
			assert.equal(
				state?.kind === "ready" ? state.input.baseUrl : undefined,
				"http://127.0.0.1:8787/api/v1",
			),
		);
		const input = (state as Extract<MakeState<Input>, { kind: "ready" }>).input;
		const provider = await makeAs(page.person, page.team, input);
		page.render(<ThingPart part="Settings" thing={provider} workspace={page.team} />);
		await waitFor(() => assert.match(document.body.textContent ?? "", /Models\s*1/));
		assert.equal(await lastKey(), "make-gateway-key");
		const bases = await modelBases();
		assert.ok(bases.length > 0 && bases.every((base) => base === "http://127.0.0.1:8787/api/v1"));
		await page.user.click(await page.screen.findByRole("button", { name: "Advanced" }));
		await waitFor(() =>
			assert.ok(
				document.querySelector('[data-venice-base-url="http://127.0.0.1:8787/api/v1"]') !== null,
				"the gateway address is saved in Settings",
			),
		);
	});

	it("shows a viewer no gateway address and no sign-in", async () => {
		await fakeVenice();
		const page = await componentPage({ as: "viewer", facets: WEB });
		page.render(<ThingPart part="Settings" thing={await makeByOther(page.team)} workspace={page.team} />);
		await waitFor(() => assert.match(document.body.textContent ?? "", /Models\s*1/));
		assert.equal(document.querySelector("[data-venice-advanced]"), null);
		assert.equal(page.screen.queryByRole("button", { name: /Sign in again/ }), null);
	});
});
