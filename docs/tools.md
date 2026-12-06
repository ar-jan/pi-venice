# Tools

`pi-venice` registers optional agent tools backed by Venice AI's `/augment/*` endpoints. Tools are
registered **inactive by default** (`defaultActive: false`) so they do not spend credits or send
URLs outside your machine unless you opt in.

They work with any active model in Pi (Venice or otherwise) as long as a Venice API key is
configured.

## Enabling tools

Add the tools you want to `defaultTools` in `~/.pi/agent/settings.json` (or a project's
`.pi/settings.json`):

```json
{
  "defaultTools": ["+venice_scrape"]
}
```

Or enable them for a single run with `--tools`:

```bash
pi --tools +venice_scrape
```

You can also use an explicit allowlist with a glob, for example:

```bash
pi --tools 'read,bash,edit,write,venice_*'
```

## `venice_scrape`

Fetches a public web page through Venice's [`POST /augment/scrape`](https://docs.venice.ai/api-reference/endpoint/augment/scrape)
endpoint and returns its content as markdown.

- **Input:** `{ url }` — an absolute `http://` or `https://` URL. Invalid URLs are rejected locally
  before any request is sent to Venice.
- **Output:** Plain markdown preceded by a `Scraped <url> (untrusted web content)` header. Control
  characters other than newlines and tabs are removed, while indentation is preserved.
- **Truncation:** Model-facing output is truncated with Pi's `truncateHead` to 2,000 lines or 50 KB
  (whichever is hit first). When truncated, the full cleaned markdown is written to a temp `page.md`
  file and its path is included so the model can read further with `read` (or `bash`/`codemode` when
  a single line exceeds 50 KB).
- **Sites that block scraping:** Some sites (such as X/Twitter and Reddit) are refused immediately
  with HTTP 400; unreachable or unscrapable pages fail with HTTP 502. Non-402 errors are never
  retried automatically.
- **Annotations:** Marked `{ readOnlyHint: true, openWorldHint: true }` for permission extensions.
- **Billing & privacy:** Each call sends the URL to Venice and is a separate billed request (Venice
  currently lists `/augment/scrape` as experimental at $0.01 per request). Unlike chat completions,
  Venice does not currently return a `cost` field on `/augment/scrape` responses; if Venice adds one,
  Pi's session cost totals will include it automatically.

Compared with setting `venice_parameters.enable_web_scraping: true` in `models.json` (see
[Venice parameters](venice-parameters.md)), `venice_scrape` lets the model choose when to fetch
URLs, keeps the scraped markdown in the transcript (and temp file when truncated), and works with
non-Venice chat models.

## Codemode

Once enabled, `venice_scrape` is also callable from Pi's `codemode` scripts as
`tools.venice_scrape({ url })`, grouped under the `venice_augment` namespace (aliases `venice`,
`augment`).

In `codemode`, `tools.venice_scrape({ url })` resolves to typed structured output instead of raw
formatted text:

```ts
{
  url: string;
  content: string;           // cleaned markdown, capped at 1 MiB
  truncated: boolean;
  full_output_path?: string; // temp page.md path when truncated
  full_output_error?: string;
}
```

When `venice_scrape` is inactive (the default), it is not callable from `codemode` scripts either.

## Auth, key rotation, and custom gateways

Tools resolve authentication through Pi's `venice` provider configuration:

- **Key selection and failover:** Shares the active key from `/venice-key` and rotates to fallback
  keys (`VENICE_API_KEY_2`, ...) on HTTP 402 (see [Key rotation](key-rotation.md)).
- **Custom gateway:** Honors `providers.venice.baseUrl` and `providers.venice.headers` from
  `~/.pi/agent/models.json` (see [Models](models.md#custom-gateway)). If `models.json` supplies an
  external `Authorization` header, it is forwarded unchanged and never rotated.
