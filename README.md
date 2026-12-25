# pi-venice

[Venice AI](https://venice.ai) provider for [Pi](https://github.com/earendil-works/pi).

## Install

Requires Pi 1.11.0 or later.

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
- [Image generation and editing](docs/images.md) — choosing models, codemode examples, sizing and estimated cost
- [Thinking](docs/thinking.md) — thinking levels, `off` support, and verified model lists
- [Venice parameters](docs/venice-parameters.md) — per-model `venice_parameters` in `models.json`
- [Requests](docs/requests.md) — prompt caching, Claude cache breakpoints, billed cost, image limits, and message handling
- [Tools](docs/tools.md) — opt-in `venice_scrape`, `venice_search`, `venice_image` and `venice_image_models`, and `codemode` structured output

## Development

```bash
pi -ne -e .              # one run with only this checkout loaded
pi install .             # or install the working copy in place
npm ci --ignore-scripts  # install development dependencies (Node 22.19.0+)
npm test                 # unit and integration tests
npm run typecheck        # tsc --noEmit
npm run check            # both
```

`core/` holds the code that talks to Venice: catalog, requests, key rotation, usage, images, search and
scraping. It has no runtime dependency on Pi, so that a Pi Roam plugin can share it; Pi's functions are
passed in through `setHost()`. `extensions/venice/` holds what is specific to Pi: login, commands, tools
and their rendering.

The integration tests use a local chat endpoint and mocked Venice responses, including when
running tools through Pi's codemode sandbox. They require no Venice API key.

CI runs `npm run check` against the minimum supported Pi version and the version in the lockfile.
A non-blocking job also checks the latest release. To update the development target:

```bash
npm install -D @earendil-works/pi-ai@latest @earendil-works/pi-coding-agent@latest @earendil-works/pi-tui@latest
```
