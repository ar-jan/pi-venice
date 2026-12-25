# pi-venice

[Venice AI](https://venice.ai) provider for [Pi](https://github.com/earendil-works/pi) and Pi Roam.

The rest of this page is about Pi. For Pi Roam, see [below](#pi-roam).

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

## Pi Roam

The same repository is a Pi Roam plugin (Pi Roam 1.12.0 or later):

```bash
pi-roam plugin install git:github.com/ar-jan/pi-venice
```

Then add **Venice AI** in a place's Settings with an API key. Chat models appear in the model picker; image and
decision models work through Pi Roam's own model tools. Agents also get web search, scraping and an image tool with
Venice's own options, which start **on** and are billed per call; switch them off under **Venice tools**. See the
[plugin's README](roam/README.md).

It shares no configuration with Pi: keys, `models.json` settings and `VENICE_API_KEY` variables are not read, and key
rotation and per-model `venice_parameters` are not available there. A provider has its own **gateway address** under
Advanced in its Settings: any http(s) base, such as a local proxy at `http://127.0.0.1:8787/api/v1`, gets the model
list, chat, images and the Venice tools. A new address needs its own key: saving one drops the key stored for the old
address, and someone signs in again.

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
npm run check:roam       # the Pi Roam plugin: types, manifest and tests (Node 26.15.1+, and Chrome or Chromium)
```

`core/` holds the code that talks to Venice: catalog, requests, key rotation, usage, images, search and
scraping. It has no runtime dependency on Pi, so that the Pi Roam plugin can share it; Pi's functions are
passed in through `setHost()`. `extensions/venice/` holds what is specific to Pi: login, commands, tools
and their rendering. `roam/` is the Pi Roam plugin.

The integration tests use a local chat endpoint and mocked Venice responses, including when
running tools through Pi's codemode sandbox. They require no Venice API key.

CI runs `npm run check` against the minimum supported Pi version and the version in the lockfile.
A non-blocking job also checks the latest release, and another runs `npm run check:roam`. To update the development target:

```bash
npm install -D @earendil-works/pi-ai@latest @earendil-works/pi-coding-agent@latest @earendil-works/pi-tui@latest
npm install -DE @earendil-works/pi-roam@latest  # pins the same pi-ai version: update both together
```
