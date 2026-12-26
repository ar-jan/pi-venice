/** What a session's requests send to Venice, through Pi Roam's own provider plumbing and model tools. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { builtInPlugin, ids, ROOT_CONVERSATION, within } from "@earendil-works/pi-roam/v1/testing";
import { SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import type { VeniceProviderId } from "../../roam/contract.ts";
import { withoutKey } from "../../roam/redact.ts";
import { json, KEY, machineWorld, makeProvider, ONE_PIXEL_PNG, ready, type VeniceRequest, type World } from "./world.ts";

function chatStream(cost: number): Response {
	const chunk = (body: object) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", ...body })}\n\n`;
	return new Response(
		[
			chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "hello" } }] }),
			chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
			chunk({
				choices: [],
				usage: {
					prompt_tokens: 100,
					completion_tokens: 5,
					total_tokens: 105,
					prompt_tokens_details: { cache_creation_input_tokens: 40 },
				},
				cost: { usd: cost },
			}),
			"data: [DONE]\n\n",
		].join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

describe("requests to Venice from a session", () => {
	let w: World;
	let provider: VeniceProviderId;
	const savedKey = process.env.VENICE_API_KEY_2;

	before(async () => {
		process.env.VENICE_API_KEY_2 = "server-owners-key";
		w = await machineWorld({ beside: [builtInPlugin("model-tools")], settings: "agent thing" });
		provider = await makeProvider(w.server, w.harness.workspace, w.maker);
		await ready(w, provider);
	});
	after(async () => {
		await w?.close();
		if (savedKey === undefined) delete process.env.VENICE_API_KEY_2;
		else process.env.VENICE_API_KEY_2 = savedKey;
	});

	const answering = async (answer: (request: VeniceRequest) => Response | undefined, run: () => Promise<void>) => {
		w.venice.answer = answer;
		try {
			await run();
		} finally {
			w.venice.answer = () => undefined;
		}
	};
	const generate = (args: string) =>
		`const r = await tools.pi__model_tools__tools__generate_images({ provider: "${provider}", ${args} }); ` +
		"return { stop: r.stopReason, error: r.errorMessage, images: r.images };";

	it("lists the image and decision models for the model tools", async () => {
		const list = (type: string) =>
			`const rows = await tools.pi__model_tools__tools__models({ type: "${type}" }); ` +
			`return rows.find((row) => row.provider === "${provider}")?.models.map((m) => m.model) ?? [];`;
		assert.deepEqual(await w.script(list("image")), ["fancy-image", "z-image-turbo", "fancy-edit"]);
		assert.deepEqual(await w.script(list("classifier")), ["jev-test"]);
	});

	it("generates an image with the built-in tool and saves it on the session's machine", async () => {
		await answering(
			({ path }) =>
				path === "image/generate" ? new Response(ONE_PIXEL_PNG, { headers: { "content-type": "image/png" } }) : undefined,
			async () => {
				const made = await w.script(
					generate('model: "z-image-turbo", input: [{ type: "text", text: "a dot" }], aspectRatio: "16:9"'),
				);
				assert.equal(made.stop, "stop", made.error);
				assert.deepEqual(await readFile(made.images[0].path), ONE_PIXEL_PNG);
				const { body, key } = w.venice.last("image/generate")!;
				assert.equal(key, KEY);
				assert.deepEqual([body.model, body.width, body.height], ["z-image-turbo", 1280, 720]);
			},
		);
	});

	it("edits an image a script passes on", async () => {
		await answering(
			({ path }) =>
				path === "image/edit" ? new Response(ONE_PIXEL_PNG, { headers: { "content-type": "image/png" } }) : undefined,
			async () => {
				const input = `[{ type: "image", mimeType: "image/png", data: "${ONE_PIXEL_PNG.toString("base64")}" }, { type: "text", text: "redder" }]`;
				const made = await w.script(generate(`model: "fancy-edit", input: ${input}`));
				assert.equal(made.stop, "stop", made.error);
				assert.equal(w.venice.last("image/edit")!.body.image, `data:image/png;base64,${ONE_PIXEL_PNG.toString("base64")}`);
			},
		);
	});

	it("asks a decision model", async () => {
		await answering(
			({ path }) =>
				path === "systemone"
					? json({ answers: { ok: { type: "noul", noul: 0.75 } }, usage: { input_tokens: 10, output_tokens: 0 } })
					: undefined,
			async () => {
				const asked = await w.script(
					`return await tools.pi__model_tools__tools__classify({ provider: "${provider}", model: "jev-test", ` +
						'state: { text: "hi" }, questions: { ok: { type: "bool", instructions: "Fine?", criteria: { true: "yes", false: "no" } } } });',
				);
				assert.equal(asked.stopReason, "stop", asked.errorMessage);
				assert.deepEqual(asked.answers.ok, { type: "bool", probability: 0.75 });
				assert.equal(w.venice.last("systemone")!.key, KEY);
			},
		);
	});

	it("prices a replacement image model using this provider's saved catalog", async () => {
		const tool = "pi__model_tools__tools__generate_images";
		const spent = async () =>
			(await (await w.harness.harness(context)).durable.usage(context)).tools[tool]?.cost.total ?? 0;
		const before = await spent();
		await answering(
			({ path }) =>
				path === "image/generate"
					? new Response(ONE_PIXEL_PNG, {
							headers: {
								"content-type": "image/png",
								"x-venice-model-id": "fancy-image",
							},
						})
					: undefined,
			async () => {
				const made = await w.script(
					generate('model: "z-image-turbo", input: [{ type: "text", text: "a dot" }]'),
				);
				assert.equal(made.stop, "stop", made.error);
			},
		);
		// fancy-image's default 1K/high tier is $0.26 (z-image-turbo was $0.01).
		assert.equal(((await spent()) - before).toFixed(4), "0.2600");
	});

	it("never moves on to the server owner's key, and keeps the key out of the error", async () => {
		const from = w.venice.requests.length;
		await answering(
			({ path, key }) => (path === "image/generate" ? json({ error: `No balance for ${key}` }, 402) : undefined),
			async () => {
				const failed = await w.script(generate('model: "z-image-turbo", input: [{ type: "text", text: "a dot" }]'));
				assert.equal(failed.stop, "error");
				assert.match(failed.error, /HTTP 402: No balance for \[redacted\]/);
			},
		);
		assert.deepEqual(w.venice.requests.slice(from).map(({ key }) => key), [KEY]);
	});

	describe("a chat turn", () => {
		before(async () => {
			const { objects } = await w.harness.harness(context);
			const model = { provider, model: ids.model("claude-test"), thinking: "off" } as const;
			await objects!.agent.setModel!({ conversation: ROOT_CONVERSATION, model }, context);
			const settings = await w.harness.host.registry(SessionSettings, context);
			await until(
				settings,
				(now) => now?.known === true && now.conversations.get(ROOT_CONVERSATION)?.model?.provider === provider,
				within("the model chosen", context),
			);
		});

		it("sends Venice's defaults and counts what Venice billed", async () => {
			await answering(
				({ path }) => (path === "chat/completions" ? chatStream(0.0123) : undefined),
				async () => {
					assert.equal((await w.harness.ask("hi", context)).status, "done");
				},
			);
			const { body, key } = w.venice.last("chat/completions")!;
			assert.equal(key, KEY);
			assert.equal(body.model, "claude-test");
			assert.equal(body.venice_parameters.include_venice_system_prompt, false);
			assert.equal(typeof body.prompt_cache_key, "string");
			assert.deepEqual(body.messages[0].content.at(-1).cache_control, { type: "ephemeral" });
			const { models } = await (await w.harness.harness(context)).durable.usage(context);
			const usage = models["venice/claude-test"]!;
			assert.deepEqual([usage.input, usage.cacheWrite, usage.cost.total], [60, 40, 0.0123]);
		});

		it("keeps the key out of a failed answer", async () => {
			await answering(
				({ path, key }) =>
					path === "chat/completions" ? json({ error: { message: `Bad key ${key}` } }, 401) : undefined,
				async () => {
					const failed = await w.harness.ask("again", context);
					assert.equal(failed.status, "unanswered");
					assert.match(JSON.stringify(failed), /Bad key \[redacted\]/);
				},
			);
		});
	});
});

it("takes a key out of nested error details", () => {
	assert.deepEqual(withoutKey({ a: ["x k3y", 1, null], b: { c: "k3y" } }, "k3y"), {
		a: ["x [redacted]", 1, null],
		b: { c: "[redacted]" },
	});
	assert.equal(withoutKey("text", ""), "text");
});
