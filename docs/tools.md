# Tools

`pi-venice` registers optional agent tools for Venice AI's web search, scraping and image endpoints.
Tools are registered **inactive by default** (`defaultActive: false`) so they do not spend credits or send
URLs, queries, prompts or images outside your machine unless you opt in.

They work with any active model in Pi (Venice or otherwise) as long as a Venice API key is
configured.

## Enabling tools

Add the tools you want to `defaultTools` in `~/.pi/agent/settings.json` (or a project's
`.pi/settings.json`):

```json
{
  "defaultTools": ["+venice_search", "+venice_scrape", "+venice_image", "+venice_image_models"]
}
```

Or enable them for a single run with `--tools`:

```bash
pi --tools +venice_search,+venice_scrape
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

## `venice_search`

Searches the web through Venice's [`POST /augment/search`](https://docs.venice.ai/api-reference/endpoint/augment/search)
endpoint and returns structured results (title, URL, snippet, and date).

- **Input:** `{ query, limit?, search_provider? }`
  - `query` — required search query (1–400 characters after trimming).
  - `limit` — optional integer from 1 to 20 (Venice defaults to 10; ignored by `google`, which
    always returns 5 results).
  - `search_provider` — optional `"brave"` (default), `"google"`, or `"exa"`.
  Invalid inputs are rejected locally before any request is sent to Venice.
- **Choosing a provider:** All three cost the same per search, but return different content (see
  Venice's [Web Search and Scraping](https://docs.venice.ai/guides/tools/web-retrieval) and
  [Benchmarking Web Search Providers](https://docs.venice.ai/learn/search-provider-benchmark)
  guides):

  | Provider | Privacy | Returned content | Good fit |
  | --- | --- | --- | --- |
  | `exa` | Zero Data Retention (ZDR) | Up to `limit` concise, query-matched passages | Coding, release notes, APIs/identifiers, and technical research |
  | `brave` *(default)* | Zero Data Retention (ZDR) | Concise, query-matched extracts | News, everyday lookups, and finding official URLs to scrape |
  | `google` | Anonymized (proxied via Venice) | Always 5 results, mostly full page text from the top of each page (or a short snippet when scraping is blocked) | Reading page text without a separate scrape (slower and ~3.6× more tokens) |
- **Output:** A numbered markdown list preceded by a
  `Search results for "<query>" (<count> results, untrusted web content)` header. Control characters
  other than newlines and tabs are removed.
- **Truncation:** Model-facing output is truncated with Pi's `truncateHead` to 2,000 lines or 50 KB
  (whichever is hit first). When truncated, the full formatted results are written to a temp
  `search-results.md` file and its path is included so the model can read further with `read`.
- **Errors:** Non-402 HTTP errors (such as 400, 429, or 500) are surfaced directly and never retried
  automatically.
- **Annotations:** Marked `{ readOnlyHint: true, openWorldHint: true }` for permission extensions.
- **Billing & privacy:** Each call sends the query to Venice and is a separate billed request
  (Venice currently lists `/augment/search` as experimental at $0.01 per request). Unlike chat
  completions, Venice does not currently return a `cost` field on `/augment/search` responses; if
  Venice adds one, Pi's session cost totals will include it automatically.

Compared with setting `venice_parameters.enable_web_search` in `models.json` (see
[Venice parameters](venice-parameters.md)), `venice_search` lets the model choose the query, result
limit, and search provider explicitly, keeps the search results in the transcript, and works with
non-Venice chat models.

## `venice_image`

Generates or edits an image, saves it to a file and shows it. It works without codemode. Enable
`venice_image_models` with it so the model can look up IDs, prices and supported options.

- **Model:** defaults to `z-image-turbo` ($0.01, private). Edits need an explicit edit model.
- **Input images:** `images` are file paths, sent at full size (under 25 MB each). The first is the
  base and the rest are references.
- **Output:** `output_path` must be a new `.webp`, `.png` or `.jpg` file and sets the format. Existing
  files are never overwritten. Without it, the image goes to a temp file. Several variants are saved
  as `name-1.webp`, `name-2.webp`, and so on.

| Options | Apply to |
| --- | --- |
| `aspect_ratio`, `resolution`, `quality`, `format`, `transparent_background`, `safe_mode`, `enhance_prompt`, `disable_prompt_optimization_thinking` | Generation and edits |
| `width`, `height`, `variants` (1–4), `negative_prompt`, `seed`, `steps`, `cfg_scale`, `style_preset`, `lora_strength`, `style_references`, `enable_web_search`, `hide_watermark`, `embed_exif_metadata` | Generation only |

**Set `quality` on models that have it.** They default to an expensive level: `gpt-image-2` at 1K
costs $0.26 by default and $0.02 at `low`.

Options are checked against the catalog, and unsupported ones are rejected before any charge. The
catalog does not say which models honor `negative_prompt`, `seed`, `cfg_scale`, `style_preset`,
`lora_strength` or `disable_prompt_optimization_thinking`; Venice may ignore those. Style names are
listed at [`GET /image/styles`](https://docs.venice.ai/api-reference/endpoint/image/styles).

Each variant is charged. Costs are catalog estimates, and failed requests can still be billed; see
[Sizing and cost](images.md#sizing-and-cost). The tool is not marked read-only, so permission
extensions can ask before it runs.

## `venice_image_models`

Lists the cached image models with prices. It is free and sends nothing to Venice.

- **Input:** `{ operation?, query? }`. `operation` is `"generate"` or `"edit"`. All words in `query`
  must match the ID, name (which includes the privacy tier) or features: `quality`, `transparent`,
  `styles`, `web`.
- **Output:** one line per model. When five or fewer match, it adds ratios, resolutions, limits and
  the price of each quality.

## Codemode

Run `return await api("venice")` in a `codemode` script to see descriptions and
TypeScript signatures for the enabled tools in the `venice_augment` namespace (aliases `venice`,
`augment`). The image tools are in the `venice_images` namespace. These lookups do not send a request
to Venice.

Tool calls resolve to structured output instead of raw formatted text:

`tools.venice_scrape({ url })`:

```ts
{
  url: string;
  content: string;           // cleaned markdown, capped at 1 MiB
  truncated: boolean;
  full_output_path?: string; // temp page.md path when truncated
  full_output_error?: string;
}
```

`tools.venice_search({ query, limit?, search_provider? })`:

```ts
{
  query: string;
  results: Array<{
    title: string;
    url: string;
    content: string;
    date: string;            // empty string when unavailable
  }>;                        // capped at 1 MiB serialized JSON
  truncated: boolean;
  full_output_path?: string; // temp search-results.md path when truncated
  full_output_error?: string;
}
```

`tools.venice_image({ prompt, ... })` returns file paths rather than image data. To show an image,
pass the result of `tools.read({ path })` to `image()`:

```ts
{
  model: string;
  images: Array<{ path?: string; mime_type: string; width?: number; height?: number }>;
  notices: string[];
  estimated_cost_usd?: number;
}
```

`tools.venice_image_models({ operation?, query? })` returns
`{ models: Array<{ id, name, max_input_images?, venice? }> }`, with the metadata described in
[Choose a model](images.md#choose-a-model).

When a tool is inactive (the default), it is not callable from `codemode` scripts either.

## Auth, key rotation, and custom gateways

Tools resolve authentication through Pi's `venice` provider configuration:

- **Key selection and failover:** Shares the active key from `/venice-key` and rotates to fallback
  keys (`VENICE_API_KEY_2`, ...) on HTTP 402 (see [Key rotation](key-rotation.md)).
- **Custom gateway:** Honors `providers.venice.baseUrl` and `providers.venice.headers` from
  `~/.pi/agent/models.json` (see [Models](models.md#custom-gateway)). If `models.json` supplies an
  external `Authorization` header, it is forwarded unchanged and never rotated.
