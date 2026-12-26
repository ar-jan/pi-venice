import type { AssistantMessageEvent, AssistantMessageEventStream } from "@earendil-works/pi-ai";

export type TerminalEvent = Extract<AssistantMessageEvent, { type: "done" | "error" }>;

/** Forward partial events immediately, leaving the terminal event to the caller (e.g. for a retry). */
export async function forwardToTerminal(
	stream: AssistantMessageEventStream,
	forward: (event: AssistantMessageEvent) => void,
): Promise<TerminalEvent> {
	for await (const event of stream) {
		if (event.type === "done" || event.type === "error") return event;
		forward(event);
	}

	// Pi's end(message) settles result() before closing the iterator, but a bare end() leaves
	// result() pending forever. Only take an already-settled result; never wait for a closed stream.
	const message = await Promise.race([stream.result(), undefined]);
	if (!message || message.stopReason === "pending") throw new Error("Venice stream ended without a final message");
	const reason = message.stopReason;
	return reason === "error" || reason === "aborted"
		? { type: "error", reason, error: message }
		: { type: "done", reason, message };
}
