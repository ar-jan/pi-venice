# Models

## Model catalog

Chat models are fetched from Venice's live catalog (`GET /models?type=text`) and limited to models
that support tool calling. Chat, decision and image models are cached in `models-store.json`.

- Every model name is marked `(private)` or `(anonymized)` after Venice's privacy tier, plus `TEE`
  for models that run in an attested enclave and `deprecated YYYY-MM-DD` when scheduled for removal,
  e.g. `GLM 5.3 Flash (private, TEE)`.
- Venice's E2EE-capable models are included and run in TEE-only mode (see [TEE models](#tee-models)).
- One catalog model is left out because its tool calling fails on every request:
  `e2ee-qwen3-vl-30b-a3b-p` (see [TEE models](#tee-models)).
- Contradictory catalog limits (max output at or above the context window) are clamped so an
  unknown output cap cannot consume the whole window; current Venice models are unaffected.

## Refreshing and caching

Model details derived from the catalog, such as which thinking levels a model offers, are cached in
`models-store.json`, and pi selects the thinking level against that cache. Interactive pi re-fetches
the Venice catalog in the background on startup (and when `/model` opens) but keeps the model it
already selected, so an update to these details otherwise applies from the next start. Run
`/venice-refresh-models` after updating to apply it right away. Until then, a level the cached entry
lacks (for example `off`) is clamped to the nearest supported one.

`/venice-refresh-models` fetches Venice's catalog now, saves it to `models-store.json`, and reports
the model count and which models were added, removed, or updated. If the current model is a Venice
model whose entry changed, the session switches to the refreshed entry right away. Its thinking
level is kept, except that a configured level the old entry could not offer (for example a default
of `off`) now takes effect. If the refresh fails, the cached models stay in use and the error is
shown. A response with no usable chat models cannot replace a previously populated chat catalog.

Pi refreshes catalogs in the background only in interactive and RPC mode: print mode (`pi -p`)
reads the cache, and `pi update --models` does not refresh extension catalogs. The command also
works headlessly, printing its report to stderr:

```bash
pi -p /venice-refresh-models
```

Like `pi update --models`, it fetches even with `--offline` or `PI_OFFLINE` set, since it is an
explicit request.

## Custom gateway

For a Venice-compatible gateway, set `providers.venice.baseUrl` in `~/.pi/agent/models.json`:

```json
{
  "providers": {
    "venice": { "baseUrl": "https://gateway.example/venice/v1" }
  }
}
```

Pi uses that base URL for chat, decision and image requests, all four catalog lists and
[Venice tools](tools.md). Image requests also honor provider and per-model headers.

## Image models

[Generate and edit images](images.md) through codemode or an extension. Venice's `image` and
`inpaint` catalogs are both registered as Pi `image` models, separate from chat and decision models.
`/venice-refresh-models` includes them in its counts. Each optional catalog (decision, image
generation, image edit) refreshes independently alongside chat. If a list times out, fails or
returns no usable entries, its cached models are kept. Explicit refreshes report these fallbacks;
background refreshes stay quiet.

## Decision models

Venice's decision models (e.g. `jev-latest`, `clef-api`) are discovered from `GET /models?type=decision`
and registered as Pi `classifier` models using Venice's `POST /systemone` endpoint. Like other
decision models in Pi, they do not appear in `/model`; call them through codemode
`models.classify()` or from extensions via `ctx.modelRegistry.classify()`.

Key rotation on HTTP 402 applies to decision requests the same way it does to chat requests (see
[Key rotation](key-rotation.md)).

Venice accepts PNG and JPEG images only (no WebP) for decision models: `jev-*` models take images as
System One `assets`, while `clef-api` and other decision models take them in `images` (up to 4).
To override a discovered decision model's settings (such as `inputLimits`), use
`providers.venice.classifierModelOverrides` in `~/.pi/agent/models.json`.
Decision models are beta on Venice; if the decision catalog request fails during a refresh, chat
models still refresh normally and previously cached decision models stay in place.
`/venice-refresh-models` reports this fallback; background refreshes stay quiet.

## TEE models

Venice's `e2ee-*` models run inside a Trusted Execution Environment (Intel TDX, NVIDIA confidential
computing) with remote attestation. The same model ID serves two modes: E2EE, where the client
encrypts its messages to the enclave and sends Venice's `X-Venice-TEE-*` headers, and TEE-only, an
ordinary request. This extension does not implement the E2EE protocol, so it always uses TEE-only
mode: inference runs in the enclave, but prompts reach the Venice API as plaintext, as with any other
model. The names are therefore tagged `TEE`, never `E2EE`; the IDs keep Venice's `e2ee-` prefix. The
extension does not check the enclave's attestation itself (Venice serves it at
`GET /tee/attestation`); the tag reflects Venice's catalog.

Measured against the live API, two exceptions apply:

- `e2ee-qwen3-vl-30b-a3b-p` is not listed. Its backend rejects every request that carries tools
  (HTTP 400, `"auto" tool choice requires --enable-auto-tool-choice ...`), and pi sends its tools
  with every agent request.
- `off` is not offered on TEE models even where Venice lists a `"none"` effort (`e2ee-glm-5-2-p`,
  `e2ee-glm-5-3-p`, `e2ee-kimi-k3-p`): every way of disabling reasoning fails there with HTTP 400
  ("reasoning.max_tokens must be positive"), while each listed effort level works. Selecting `off`
  falls back to the lowest offered level.

TEE models can be slower than their regular counterparts and sometimes run out of capacity (HTTP
429 or 504); pi retries those errors.
