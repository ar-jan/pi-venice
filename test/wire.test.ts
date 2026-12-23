import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleanText, parseVeniceError } from "../extensions/venice/wire.ts";

describe("Venice wire helpers", () => {
	it("normalizes line endings and strips control characters while preserving indentation", () => {
		const raw = "  \tline 1  \r\n\u0000\u001b[31mline\u0007 2\r\t  line 3\u007f\u0085";
		assert.equal(cleanText(raw), "  \tline 1  \n[31mline 2\n\t  line 3");
	});

	it("keeps structured fields alongside the sanitized detail", () => {
		const body = { error: "Rejected", credits_refunded: false, inference_request_id: "req-1" };
		assert.deepEqual(parseVeniceError(JSON.stringify(body)), { detail: "Rejected", body });
	});

	it("formats standard and detailed errors, including nested field paths", () => {
		const detail = (body: object) => parseVeniceError(JSON.stringify(body)).detail;
		assert.equal(detail({ error: "Reddit blocks automated access." }), "Reddit blocks automated access.");
		assert.equal(detail({ message: "Gateway error" }), "Gateway error");
		assert.equal(
			detail({ error: "Invalid request parameters", details: { url: { _errors: ["Must be a valid URL"] } } }),
			"Invalid request parameters (url: Must be a valid URL)",
		);
		assert.equal(
			detail({ error: "Bad\u001b[31m\u0000\ninput", details: { url: { _errors: ["bad\u0007\r\nvalue"] } } }),
			"Bad[31m input (url: bad value)",
		);
		assert.equal(detail({ error: "x".repeat(400) }), "x".repeat(300) + "...");
	});

	it("falls back to bounded, single-line text for non-object responses", () => {
		assert.deepEqual(parseVeniceError("<html>\n  502 Bad Gateway\n</html>"), { detail: "<html> 502 Bad Gateway </html>" });
		assert.deepEqual(parseVeniceError("  "), { detail: "" });
		assert.deepEqual(parseVeniceError("null"), { detail: "null" });
		assert.deepEqual(parseVeniceError("x".repeat(400)), { detail: "x".repeat(300) + "..." });
	});
});
