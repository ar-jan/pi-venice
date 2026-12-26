/** Venice reasoning levels and the verified exceptions to catalog-advertised off support. */
import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { VeniceCapabilities } from "./catalog.ts";

const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

// Models that list no "none" effort but were verified against the live API to actually stop
// reasoning when Venice is asked to disable thinking: with `venice_parameters.disable_thinking`
// their completion tokens drop to the answer alone (or Venice reports reasoning_tokens 0).
// On every other such model Venice only strips the reasoning text while still generating and
// billing it, so offering "off" there would promise something the request does not deliver.
// Models that instead write their reasoning into the visible answer once thinking is off
// (claude-opus-4-5, claude-sonnet-4-6) are left out too: "off" would not shorten the reply.
// Re-verify when Venice changes these models or moves them to another backend.
const DISABLE_THINKING_MODELS = new Set([
	"abliteration-abliterated-model-large-flash",
	"claude-opus-4-6",
	"claude-opus-4-7",
	"claude-opus-4-8",
	"gemini-3-5-flash-lite",
	"grok-4-20",
	"minimax-m3-1-flash",
	"minimax-m3-preview",
	"nvidia-nemotron-3-5-super-vl-120b-a12b",
	"qwen-3-6-plus",
	"qwen-3-7-max",
	"qwen-3-7-plus",
	"qwen-3-8-flash",
	"qwen3-6-35b-a3b",
	"qwen3-235b-a22b-thinking-2507",
	"seed-2-1-turbo",
	"zai-org-glm-4.6",
	"zai-org-glm-4.7",
]);

// Models with effort control that do not list "none" but were verified against the live API to
// stop reasoning when sent `reasoning_effort: "none"` anyway, while `disable_thinking` only hides
// their reasoning (kimi-k2-7-code keeps billing about 190 reasoning tokens with it). "off" maps to
// "none" there, which pi sends itself. Left out: minimax-m25, which with "none" sometimes reasons in
// the visible answer until the token limit. Re-verify when Venice changes these models.
const NONE_EFFORT_MODELS = new Set(["kimi-k2-7-code"]);

/**
 * Whether a listed "none" effort really turns reasoning off. Not on E2EE-capable models, which this
 * provider runs in TEE-only mode: verified against the live API on every such model that lists
 * "none" (e2ee-glm-5-2-p, e2ee-glm-5-3-p, e2ee-kimi-k3-p), each way of disabling reasoning
 * (`reasoning_effort: "none"`, `reasoning.enabled: false`, `venice_parameters.disable_thinking`)
 * fails with HTTP 400 "reasoning.max_tokens must be positive", while every listed effort level works.
 * Offering "off" there would fail each request, so it stays unavailable. Re-verify when Venice
 * changes these models.
 */
function honorsNoneEffort(caps: VeniceCapabilities): boolean {
	return caps.supportsE2EE !== true;
}

export function thinkingConfig(id: string, caps: VeniceCapabilities): Pick<Model<Api>, "reasoning" | "thinkingLevelMap"> & {
	supportsReasoningEffort: boolean;
} {
	if (caps.supportsReasoning !== true) {
		return { reasoning: false, supportsReasoningEffort: false };
	}
	const options = caps.supportsReasoningEffort === true && Array.isArray(caps.reasoningEffortOptions)
		? caps.reasoningEffortOptions
		: [];
	const hasEffort = EFFORT_LEVELS.some((level) => options.includes(level));
	// "none" is an effort Venice accepts itself (except in TEE-only mode, see honorsNoneEffort), and
	// on NONE_EFFORT_MODELS even unlisted; pi only sends an effort where the model has effort control.
	// Otherwise "off" is offered only for verified models, and without a map value: pi then sends no
	// reasoning_effort, and the request layer adds venice_parameters.disable_thinking (see
	// request.ts). null keeps it unsupported everywhere else.
	const acceptsNone =
		(options.includes("none") && honorsNoneEffort(caps)) ||
		(hasEffort && NONE_EFFORT_MODELS.has(id));
	// Omit an unset toggle rather than emitting off: undefined, so a JSON cache round trip
	// leaves the model structurally unchanged when a refresh compares them.
	const map: ThinkingLevelMap = {};
	if (acceptsNone) map.off = "none";
	else if (!DISABLE_THINKING_MODELS.has(id)) map.off = null;
	if (!hasEffort && !acceptsNone) {
		// Missing, unknown or unusable efforts (e.g. only "none" in TEE mode): keep the
		// model default selectable, without asking Venice for an unsupported wire value.
		return {
			reasoning: true,
			supportsReasoningEffort: false,
			thinkingLevelMap: { ...map, minimal: null, low: null, high: null },
		};
	}
	for (const level of EFFORT_LEVELS) {
		map[level] = options.includes(level) ? level : null;
	}
	return { reasoning: true, supportsReasoningEffort: true, thinkingLevelMap: map };
}
