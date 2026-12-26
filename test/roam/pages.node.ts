/** What the page tests do in the test's own process: stand in for Venice, and read what it was asked. */
import { BACKGROUND_CONTEXT as context, type InputOf, type PersonId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { caseServer, person as makePerson } from "@earendil-works/pi-roam/v1/testing";
import { VeniceProvider, type VeniceProviderId } from "../../roam/contract.ts";
import { FakeVenice, json, makeProvider } from "./world.ts";

let venice: FakeVenice | undefined;

export async function fakeVenice(): Promise<void> {
	venice ??= new FakeVenice();
	venice.at("http://127.0.0.1:8787/api/v1");
	venice.requests.length = 0;
	venice.answer = () => undefined;
}

export async function failModelLists(): Promise<void> {
	venice!.answer = ({ path }) => (path.startsWith("models") ? json({ error: "down" }, 503) : undefined);
}

export async function lastKey(): Promise<string | null | undefined> {
	return venice!.last("models")?.key;
}

export async function modelBases(): Promise<readonly string[]> {
	return venice!.requests.filter(({ path }) => path.startsWith("models")).map(({ base }) => base);
}

/** Makes the provider as `person` with the make form's input, as the page's Make does. */
export async function makeAs(
	person: PersonId,
	workspace: WorkspaceId,
	input: InputOf<typeof VeniceProvider>,
): Promise<VeniceProviderId> {
	const made = { workspace, name: "Venice", input, by: { kind: "person", person } } as const;
	return caseServer().host.root(
		async (ctx) => (await makeThing(await ctx.get(Things, {}), VeniceProvider, made, ctx)).thing,
		context,
	);
}

/** Makes a provider as someone else than the page's person. */
export async function makeByOther(workspace: WorkspaceId): Promise<VeniceProviderId> {
	const server = caseServer();
	return makeProvider(server, workspace, await makePerson(server, { name: "Other", in: [workspace], role: "admin" }, context));
}
