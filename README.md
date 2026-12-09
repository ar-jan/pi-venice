# pi-venice

[Venice AI](https://venice.ai) provider for [Pi](https://github.com/earendil-works/pi).

## Install

Requires Pi 1.9.0 or later.

```bash
pi install git:github.com/ar-jan/pi-venice
```

## Auth

Run `/login venice` in Pi to save a primary key in Pi's active credential store, or set
`VENICE_API_KEY`:

```bash
export VENICE_API_KEY=<key>
```

## Update

```bash
pi update --extensions
```

Then run `/reload` in Pi (or start a new session).

## Refresh models

Run `/venice-refresh-models` in Pi to fetch Venice's model catalog immediately (for example after an
update), or run it headlessly from the shell:

```bash
pi -p /venice-refresh-models
```

## Docs

- [Key rotation](docs/key-rotation.md) — fallback keys, HTTP 402 failover, and `/venice-key`
- [Models](docs/models.md) — catalog discovery, refresh and cache behavior, gateway `baseUrl`, decision models, and TEE models
- [Thinking](docs/thinking.md) — thinking levels, `off` support, and verified model lists
- [Venice parameters](docs/venice-parameters.md) — per-model `venice_parameters` in `models.json`
- [Requests](docs/requests.md) — prompt caching, Claude cache breakpoints, billed cost, image limits, and message handling
- [Tools](docs/tools.md) — opt-in Venice Augment tools (`venice_scrape`, `venice_search`) and `codemode` structured output

## Development

```bash
pi -ne -e .           # one run with only this checkout loaded
pi install .          # or install the working copy in place
npm test              # unit and integration tests (Node 22.6+)
npm run typecheck     # tsc --noEmit
npm run check         # both
```

The integration tests (`test/integration.test.ts`) run the provider's request pipeline through pi's
real OpenAI-completions adapter against a local mock of Venice's chat endpoint; they make no network
requests. The dev dependencies pin the pi packages the tests and typecheck run against; keep them at
the pi release you target (`npm install -D @earendil-works/pi-ai@latest @earendil-works/pi-coding-agent@latest`).
