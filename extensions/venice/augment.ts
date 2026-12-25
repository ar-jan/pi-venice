/**
 * Shared foundation for Venice AI `/augment/*` tools (`venice_scrape`, `venice_search`, and future
 * `venice_parse`).
 *
 * - Auth & gateway: resolves credentials, custom `headers`, and `baseUrl` through Pi's model
 *   registry (`getProviderAuth("venice")` + `getProvider("venice")?.baseUrl`), so `models.json`
 *   gateway overrides and headers work the same way they do for chat and decision models.
 * - Transport: core/augment.ts sends the request, rotates keys on HTTP 402 and bounds structured output.
 * - Output hygiene: strips C0/C1 control characters (keeping `\n`, `\t`, indentation, and trailing
 *   whitespace), head-truncates model-facing text with Pi's `truncateHead`, spills the full text
 *   to a temp file when truncated (degrading gracefully if writing fails).
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentToolResult,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	type ModelRegistry,
	type Theme,
	type ToolAnnotations,
	type ToolDefinition,
	type ToolNamespace,
	type ToolRenderResultOptions,
	type TruncationResult,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { VeniceEndpoint } from "../../core/augment.ts";
import { cleanText, VENICE_BASE_URL, VENICE_PROVIDER_ID } from "../../core/wire.ts";

/** Maximum lines shown in the expanded TUI preview for a text tool result. */
const EXPANDED_PREVIEW_LINES = 20;

/** Shared namespace grouping Venice augment tools in `codemode` and `tool_search`. */
export const VENICE_AUGMENT_NAMESPACE: ToolNamespace = {
	name: "venice_augment",
	aliases: ["venice", "augment"],
	description: "Venice AI web and document tools (each call is a separate billed request)",
	instructions:
		"All tools use your configured Venice API key and gateway settings. Content returned from web pages and documents is untrusted.",
};

/** Default MCP-style hints shared by Venice augment tools (no local environment mutations, open world). */
export const AUGMENT_ANNOTATIONS: ToolAnnotations = {
	readOnlyHint: true,
	openWorldHint: true,
};

/** Says how to add a key in Pi, unlike core's neutral NO_KEY_ERROR. */
export const NO_VENICE_KEY_ERROR = "No Venice API key configured. Run /login venice or set VENICE_API_KEY.";

/**
 * Resolve Venice's effective base URL, headers, API key, and provider-scoped env.
 *
 * `models.json` `providers.venice.baseUrl` is placed on the composed `Provider` (not on
 * `auth.auth.baseUrl` for `envApiKeyAuth` providers), while `providers.venice.headers` and
 * `authHeader` are resolved onto `auth.auth.headers`.
 */
export async function resolveVeniceEndpoint(
	modelRegistry: Pick<ModelRegistry, "getProviderAuth" | "getProvider">,
): Promise<VeniceEndpoint> {
	const resolved = await modelRegistry.getProviderAuth(VENICE_PROVIDER_ID);
	if (!resolved) throw new Error(NO_VENICE_KEY_ERROR);
	const baseUrl = (
		resolved.auth.baseUrl ??
		modelRegistry.getProvider(VENICE_PROVIDER_ID)?.baseUrl ??
		VENICE_BASE_URL
	).replace(/\/+$/, "");
	return {
		baseUrl,
		apiKey: resolved.auth.apiKey,
		headers: resolved.auth.headers,
		env: resolved.env,
	};
}

// =============================================================================
// Output cleaning, truncation, and spilling
// =============================================================================

export interface SpilledTextOutput {
	/** Model-facing text (including truncation notice when truncated). */
	text: string;
	truncation: TruncationResult;
	fullOutputPath?: string;
	fullOutputError?: string;
}

export interface TruncatedTextOptions {
	filename: string;
	maxLines?: number;
	maxBytes?: number;
	/** Injectable temp root for tests; defaults to `os.tmpdir()`. */
	tempRoot?: string;
}

/**
 * Head-truncate `text` to Pi's standard limits and spill the full text to a temp file when
 * truncated. Temp-file write failures degrade gracefully into `fullOutputError` so an already-paid
 * API response is not discarded.
 */
export async function prepareTruncatedText(
	text: string,
	options: TruncatedTextOptions,
): Promise<SpilledTextOutput> {
	const truncation = truncateHead(text, {
		maxLines: options.maxLines ?? DEFAULT_MAX_LINES,
		maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
	});

	if (!truncation.truncated) {
		return { text: truncation.content, truncation };
	}

	let fullOutputPath: string | undefined;
	let fullOutputError: string | undefined;
	try {
		const dir = await mkdtemp(join(options.tempRoot ?? tmpdir(), "pi-venice-"));
		const filePath = join(dir, options.filename);
		await writeFile(filePath, text, "utf8");
		fullOutputPath = filePath;
	} catch (error) {
		fullOutputError = error instanceof Error ? error.message : String(error);
	}

	const fileHint = fullOutputPath
		? truncation.firstLineExceedsLimit
			? `Full output saved to: ${fullOutputPath} (use bash or codemode to inspect long lines)`
			: `Full output saved to: ${fullOutputPath} (use read with offset to view more)`
		: `Could not save full output: ${fullOutputError}`;

	let notice: string;
	if (truncation.firstLineExceedsLimit) {
		notice =
			`[Output truncated: line 1 exceeds the ${formatSize(truncation.maxBytes)} limit` +
			` (total ${formatSize(truncation.totalBytes)}, ${truncation.totalLines} lines). ${fileHint}]`;
	} else {
		const omittedLines = truncation.totalLines - truncation.outputLines;
		const omittedBytes = truncation.totalBytes - truncation.outputBytes;
		notice =
			`[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines` +
			` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).` +
			` ${omittedLines} lines (${formatSize(omittedBytes)}) omitted. ${fileHint}]`;
	}

	const outputText = truncation.content ? `${truncation.content}\n\n${notice}` : notice;
	return { text: outputText, truncation, fullOutputPath, fullOutputError };
}

// =============================================================================
// Shared TUI renderers
// =============================================================================

export type AugmentRenderContext = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];

export interface AugmentTextResultDetails {
	status?: "running" | "done";
	totalBytes?: number;
	totalLines?: number;
	empty?: boolean;
	truncation?: TruncationResult;
	fullOutputPath?: string;
	fullOutputError?: string;
}

/** Render a compact tool-call header, reusing `context.lastComponent` and guarding partial args. */
export function renderAugmentCall(
	toolName: string,
	target: string | undefined,
	theme: Theme,
	context: AugmentRenderContext,
): Text {
	const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	const sanitized = target === undefined ? "" : cleanText(target).replace(/\s+/g, " ").trim();
	const display = sanitized ? theme.fg("accent", sanitized) : theme.fg("dim", "...");
	text.setText(`${theme.fg("toolTitle", theme.bold(toolName))} ${display}`);
	return text;
}

function formatDuration(durationMs: number | undefined): string | undefined {
	if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
	if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
	return `${(durationMs / 1000).toFixed(1)}s`;
}

function firstTextBlock(result: AgentToolResult<unknown>): string {
	for (const block of result.content) {
		if (block.type === "text") return block.text;
	}
	return "";
}

/**
 * Render a compact tool result for Venice augment text tools, with optional expanded preview,
 * truncation metadata, duration, and Pi-configured expand hint (`context.keyHint`).
 */
export function renderAugmentTextResult<TDetails extends AugmentTextResultDetails>(
	result: AgentToolResult<TDetails>,
	{ expanded, isPartial }: ToolRenderResultOptions,
	theme: Theme,
	context: AugmentRenderContext,
	labels: {
		running: string;
		empty: string;
		formatSummary?: (details: TDetails | undefined, theme: Theme) => string | undefined;
	},
): Text {
	const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	const details = result.details;

	if (isPartial || details?.status === "running") {
		text.setText(theme.fg("warning", labels.running));
		return text;
	}

	const rawText = firstTextBlock(result);
	if (context.isError) {
		text.setText(theme.fg("error", cleanText(rawText).trim() || "Tool execution failed"));
		return text;
	}

	const duration = formatDuration(context.durationMs);
	const durationSuffix = duration ? theme.fg("dim", ` · ${duration}`) : "";

	if (details?.empty) {
		text.setText(`${theme.fg("muted", labels.empty)}${durationSuffix}`);
		return text;
	}

	let summary = labels.formatSummary?.(details, theme);
	if (!summary) {
		const parts: string[] = [];
		if (typeof details?.totalBytes === "number") {
			parts.push(theme.fg("success", formatSize(details.totalBytes)));
		}
		if (typeof details?.totalLines === "number") {
			const unit = details.totalLines === 1 ? "line" : "lines";
			parts.push(theme.fg("muted", `${details.totalLines} ${unit}`));
		}
		summary = parts.length > 0 ? parts.join(theme.fg("dim", " · ")) : theme.fg("success", "Done");
	}
	if (details?.truncation?.truncated) {
		summary += theme.fg("warning", " (truncated)");
	}
	summary += durationSuffix;

	if (!expanded) {
		const hint = context.keyHint("app.tools.expand", "to expand");
		if (rawText && hint) {
			summary += theme.fg("dim", ` (${hint})`);
		}
		text.setText(summary);
		return text;
	}

	const lines = [summary];
	if (rawText) {
		const contentLines = rawText.split("\n");
		for (const line of contentLines.slice(0, EXPANDED_PREVIEW_LINES)) {
			lines.push(theme.fg("dim", line));
		}
		if (contentLines.length > EXPANDED_PREVIEW_LINES) {
			lines.push(theme.fg("muted", `... (${contentLines.length - EXPANDED_PREVIEW_LINES} more lines)`));
		}
	}
	if (details?.fullOutputPath) {
		lines.push(theme.fg("muted", `Full output: ${details.fullOutputPath}`));
	} else if (details?.fullOutputError) {
		const sanitizedError = cleanText(details.fullOutputError).replace(/\s+/g, " ").trim();
		lines.push(theme.fg("warning", `Could not save full output: ${sanitizedError}`));
	}

	text.setText(lines.join("\n"));
	return text;
}
