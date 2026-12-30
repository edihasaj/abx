# Set up abx — instructions for your AI agent

You are setting up [abx](https://github.com/edihasaj/abx) for the user. Do the steps below, then verify. Do not explain the tool back to the user unless they ask — install it, verify it, and report the result.

abx is a fast headless browser CLI for AI coding agents: a persistent daemon over Playwright Chromium, driven by a terse CLI (`goto`, `text`, `snapshot`, `click`, `screenshot`, …). State persists between calls via a detached background server.

## Decide which path

| Situation | Path |
|---|---|
| macOS or Linux, Homebrew available (recommended) | Homebrew, then `abx install-browser` |
| No Homebrew, or a machine where you prefer a source build | Build from source with Bun |
| Windows | Build from source with Bun and Node.js installed first |
| Only an existing Chrome/Chromium is available and no browser download is wanted | Install abx, then set `ABX_CHROMIUM_PATH` (see below) |

## Prerequisites

- macOS or Linux for the Homebrew path. Windows only via the source build.
- Homebrew path: `brew` only. No Node or Bun is required if `abx install-browser` succeeds; if it reports the vendored Playwright CLI is unavailable, install Bun (`brew install bun`) and re-run it, or use `ABX_CHROMIUM_PATH`.
- Source build: [Bun](https://bun.sh) (and Node.js first on Windows).

## Install

Homebrew (recommended — universal binary, auto-updates with `brew upgrade`):

```sh
brew install edihasaj/abx/abx
# fetch the Chromium build abx drives (one-time)
abx install-browser
```

From source:

```sh
git clone https://github.com/edihasaj/abx && cd abx
bun install && bun run build      # → dist/abx
```

On Windows, install Bun and Node.js first, then build `dist/abx.exe`, `dist/abx-server.js`, and `dist/live.mjs` with the same build command.

If there is no Node/Bun and no browser download is wanted, point abx at an existing browser instead:

```sh
export ABX_CHROMIUM_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
```

`ABX_CHROMIUM_PATH` is an escape hatch only — prefer `abx install-browser` when possible.

## Configuration

No config file. Environment variables only:

- `ABX_CHROMIUM_PATH` — launch a specific Chromium/Chrome binary instead of Playwright's download.
- `PLAYWRIGHT_BROWSERS_PATH` — where the Chromium build lives (Playwright default).
- `ABX_SESSION` — session name for this caller's own tabs (see below); `off` or empty uses the shared tabs. `--session <name>` overrides it per call.
- `ABX_LIVE_CDP_URL` — Chrome DevTools endpoint for `abx live` (default `http://127.0.0.1:9222`).
- `ABX_LIVE_TAB` — tab id for `abx live` commands, like `--tab`.
- `ABX_SESSION_IDLE_MINUTES` (default 120; 0 never drops) and `ABX_MAX_SESSIONS` (default 16) — read by the daemon when it starts.

Sessions: abx auto-names a session from the agent process that runs the command, so concurrent agents do not move each other's pages. A call from a plain terminal uses the shared active tab. Do not set `ABX_SESSION=off` unless the user explicitly wants to share the tab they opened themselves.

No MCP server is shipped with abx. Use it as a CLI: run `abx --help` for the full command surface, `abx --version` for the build.

## Permissions and safety

- abx drives a headless browser by default; it does not need OS permission prompts for that.
- `abx live` drives the user's real, logged-in Chrome over CDP (`:9222`). Only do this when the user asks. Starting Chrome with remote debugging and granting access to logged-in state is the user's decision — never bypass an OS or browser permission prompt, and never ask the user for passwords or secrets in chat.

## Verify

```sh
abx --version
abx goto https://example.com
abx text
abx snapshot -i
abx stop
```

`abx goto` starts the daemon on first call; `abx text` should print the Example Domain page text, and `abx stop` shuts the daemon down. If `abx install-browser` failed and no `ABX_CHROMIUM_PATH` is set, stop and report that — do not silently fall back to a different browser.

## Read next

- [README](https://github.com/edihasaj/abx/blob/main/README.md) — commands, sessions, live Chrome, configuration
- [CI cost policy](https://github.com/edihasaj/abx/blob/main/docs/ci-cost-policy.md)
