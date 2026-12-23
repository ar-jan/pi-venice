# Requests

## Prompt caching

Requests carry a per-session `prompt_cache_key` so Venice can route to servers holding the cached
prefix (omitted when prompt caching is set to `none`, or when a `modelOverrides` entry sets
`compat.promptCacheKeyMode` to `"disabled"`).

Venice reports cache writes as `cache_creation_input_tokens`, which Pi's OpenAI-completions adapter
does not read. The streamed usage is corrected before Pi sees it: written tokens move from `input`
to `cacheWrite` and the cost is recomputed, so cache reads and Claude's cache-write premium are
reported accurately.

### Claude prompt caching

Claude only caches up to cache breakpoints, which Venice places itself. Since November 2026 its
placement covers the whole prompt, including a `developer` message and the newest tool result, so
each turn is written to the cache once and read back by the next request.

Before that, Venice's breakpoints stopped at the second-to-last user turn (tool results count as
user turns): every tool result was billed as uncached input on the request that sent it, then
written to the cache on the next request. A `developer` message, which pi uses for reasoning models,
got none, so the first request of a session cached nothing.

For `claude-*` models the extension still adds two breakpoints of its own: on the system prompt and
on the last turn, in the form Venice honored for each role (on the message itself for a tool result,
on the last text part for a user message; Venice ignores breakpoints on images). Against Venice's
old placement this cut the cost of an 8-turn tool chain in pi by 31% on Claude Haiku 5.5 and 36% on
Claude Opus 5.5. Against the current placement they change nothing Venice bills; they are kept so
caching stays intact if Venice's placement regresses. The final turn of a conversation is written to
the cache at Claude's write premium even if no request reads it back.

No breakpoints are added when prompt caching is set to `none`. Other models cache automatically and
are unaffected.

## Cost

Venice reports the billed cost of every chat request at the end of the response stream, split into a USD
and a DIEM part. Pi shows their sum as the request's cost (`usage.cost.total`, marked
`totalFromProvider`), the same way it reports OpenRouter's billed cost. Venice prices DIEM one to one
with USD, so the sum is in the same dollars as the catalog prices.

A token-based estimate misses Venice's other charges. With `enable_web_search` on, Venice bills about
$0.01 per search: a measured search turn cost $0.0105, where its tokens came to $0.0005. The
per-category amounts (input, output, cache read, cache write) remain catalog estimates, so with such
charges they add up to less than the total. A request that ends without Venice's report, for example
when it is aborted, keeps the catalog estimate.

## Images

These limits apply to chat inputs. For generation, editing and per-image pricing, see
[Image generation and editing](images.md).

For a single message, the extension uses the model's [advertised image limit](https://docs.venice.ai/guides/features/vision)
(`capabilities.maxImages`, usually 10, or 1 for single-image models). If you attach too many
images to a new message, the request stops locally and tells you the limit. Send fewer images or
switch models. For earlier messages and tool images grouped into a single message by Pi, the
extension replaces excess images with placeholders, keeping the newest ones.

Across conversation history, Venice has accepted more than the advertised count, up to 64 images
in one request. Pi replays the whole transcript with every request, so every image read with
`read` or attached by the user stays in later requests. Once the history holds 65 images, Venice
rejects the request with HTTP 400 `invalid_media: Request exceeds media count limit` (a follow-up
reports `Too many images: 65 (max 64)`), and the session stays stuck because the same history is
sent again.

After applying the per-message limit, the extension replaces the oldest images over the cap with
`(image omitted: Venice accepts at most 64 images per request)` before sending. It omits them in
blocks of 32 rather than one at a time: the same images stay omitted until the next block is
needed, so the request prefix stays the same and the prompt cache keeps hitting. Dropping only the
overflow would change an early message on every new image and miss the cache for nearly the whole
request each time. Between 33 and 64 of the newest images are sent. The session itself keeps every
image, so the transcript and UI are unchanged.

To keep images out of a long session, have a subagent do screenshot-heavy work and report back in
text, or run `/compact`, which summarizes older messages as text.

## Messages

- Reasoning models send the system prompt with the OpenAI `developer` role, which Venice supports.
- Venice's own system prompt is disabled by default
  (`venice_parameters.include_venice_system_prompt: false`; see
  [Venice parameters](venice-parameters.md)).
- NUL bytes are stripped from outgoing messages. Venice rejects any message containing U+0000 with
  HTTP 400, so a tool result carrying binary bytes would otherwise break the session from then on:
  both reading a binary file and a program printing decoded bytes end up in the transcript that Pi
  replays with every request.
