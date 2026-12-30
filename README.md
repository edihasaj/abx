# abx

For paused native builds and explicit production requests, see [CI cost policy](docs/ci-cost-policy.md).

**Fast headless browser for AI coding agents.** A persistent [Bun](https://bun.sh)
daemon over [Playwright](https://playwright.dev) Chromium, driven by a terse
CLI — navigate, read, click, snapshot, screenshot, and replay, with state held
across calls so each command is a single fast round-trip.

abx is one corner of an agent fleet alongside
[**vmlab**](https://github.com/edihasaj/vmlab) (cross-OS orchestrator) and
[**guiport**](https://github.com/edihasaj/guiport) (native desktop driver).
vmlab's `abx` transport drives this for web verification.

## Set up with your AI agent

Prefer an AI agent to do the install? Paste this into your AI agent:

```text
Set me up on abx: https://raw.githubusercontent.com/edihasaj/abx/main/agent-ready.md
```

Full agent instructions: [agent-ready.md](https://raw.githubusercontent.com/edihasaj/abx/main/agent-ready.md)

## CI and explicit releases

Development pushes and pull requests validate on hosted Linux. Paid native Mac
packaging is available only through the manual `Release` workflow on `production`,
with both typed `run_native` and `publish` checkboxes enabled. The checkbox defaults off; a default
dispatch neither bumps a version nor allocates a Mac nor publishes anything.
An affirmative dispatch retains the existing version, tag, universal binaries,
GitHub release and Homebrew update steps.

```sh
gh workflow run release.yml -R edihasaj/abx --ref production -f run_native=true -f publish=true
```

`scripts/release-local <version>` repeats the workflow's Mac packaging on a
local Mac from an existing tag, at no Actions cost. It tests, builds the
universal binary and writes the tarball; rerun it with `--publish` to create
the GitHub release and update the Homebrew tap.

## Installation

```sh
# Homebrew (recommended) — universal binary, auto-updates with `brew upgrade`
brew install edihasaj/abx/abx

# fetch the Chromium build abx drives (one-time)
abx install-browser
```

`install-browser` first runs the Playwright CLI vendored with abx, so it downloads
the exact Chromium revision the daemon uses. If that CLI is unavailable it pins
the `bunx`/`npx` fallback to abx's Playwright version, and only reports success
after Playwright's headless executable exists. `ABX_CHROMIUM_PATH` remains an
escape hatch for an existing Chrome or Chromium executable.
No Node/Bun on the machine? Either install one (`brew install bun`) and re-run,
or point abx at an existing browser:

```sh
export ABX_CHROMIUM_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
```

From source:

```sh
git clone https://github.com/edihasaj/abx && cd abx
bun install && bun run build      # → dist/abx
bun test                         # unit tests and isolated daemon lifecycle checks
```

On Windows, install Bun and Node.js first, then build `dist/abx.exe`,
`dist/abx-server.js`, and `dist/live.mjs`. The CLI launches the server bundle
through Bun in a detached process so browser state survives the invoking shell.

## Quickstart

```sh
abx goto https://example.com      # navigate (server starts on first call)
abx text                          # page text
abx snapshot -i                   # interactive elements with @ref handles
abx click @e3                     # act on a ref
abx screenshot shot.png           # capture
abx stop                          # shut the daemon down
```

State (current page, cookies, tabs) persists between calls via the detached background
server, even after the invoking command exits, so multi-step flows do not relaunch
the browser each time.

`abx stop` stops only the recorded daemon. When none is running, it succeeds
without launching a browser. Shutdown can close the HTTP connection before
replying; the CLI checks that the daemon exited and never restarts it.

## Commands

| Group | Commands |
|---|---|
| Navigation | `goto <url>` · `back` · `forward` · `reload` · `url` |
| Content | `text` · `html [sel]` · `links` · `forms` · `accessibility` |
| Interaction | `click` · `fill` · `select` · `hover` · `type` · `press` · `scroll` · `wait` · `viewport` · `upload` |
| Inspection | `js` · `eval` · `css` · `attrs` · `console` · `network` · `dialog` · `cookies` · `storage` · `perf` · `is` |
| Visual | `screenshot` · `pdf` · `responsive` |
| Snapshot | `snapshot [-i] [-c] [-d N] [-s sel] [-D] [-a] [-C]` · `diff <url1> <url2>` |
| Tabs | `tabs` · `tab <id>` · `newtab [url]` · `closetab [id]` · `--session <name>` for a caller's own tabs |
| Live Chrome | `live <cmd>` — drive your real Chrome over CDP (`:9222`) |
| Server | `status` · `stop` · `restart` · `useragent` · `header` · `cookie` |

Run `abx --help` for the full surface, or `abx --version` for the build.

After `snapshot`, elements get `@e1`, `@e2`… handles usable as selectors
(`click @e3`, `fill @e4 "value"`). `-C` surfaces non-ARIA clickables as `@c1`…

## Sessions

Several agents can share one daemon without moving each other's pages. A call
that names a session works on that session's own tabs:

```sh
abx goto https://example.com --session review   # opens a tab for "review"
abx text --session review                       # reads that tab
ABX_SESSION=build abx goto https://example.org  # a second, separate session
abx tabs                                        # no session: every tab, with owners
```

The session name comes from the first of these that is set:

1. `--session <name>`, before or after the command.
2. The `ABX_SESSION` environment variable.
3. The agent that runs the command. Under Claude Code, Codex, Cursor's agent,
   Gemini CLI, opencode, Amp or Droid, abx names the session after the nearest
   such agent process among the caller's ancestors (`agent-<pid>`), so every
   agent process gets its own tabs with no setup. A wrapper such as `timeout`,
   `make` or a script between the agent and abx does not change the name. This
   detection works on macOS and Linux.

`--session off` or `ABX_SESSION=off` (or an empty value) turns sessions off for
that call. `--tab-id <n>` and `BROWSE_TAB` still pick one exact tab and take
precedence over any session. A call that resolves to no session, such as one
from your own terminal, uses the shared active tab exactly as before.

Because detection is automatic, an agent no longer reads the shared tab by
default. An agent that should work on the page a person opened there has to
pass `--session off`. Agents that run inside one process, such as the subagents
of one Claude Code session, share that process's session.

Inside a session:

- The first command opens a new, blank tab for the session, so a read before
  the first `goto` returns an empty page. abx reports the new tab on stderr,
  and stdout stays the command's own output.
- `goto`, `text`, `click`, `chain` and every other page command act on the
  session's active tab. The shared active tab does not move.
- `tabs` lists the session's own tabs. `newtab` adds one and makes it the
  session's active tab. `tab <id>` and `closetab [id]` accept only the
  session's own tabs.
- If the session's tab is gone, the next command fails and names the page it
  was on instead of silently reading a new blank tab. `goto` or `newtab`
  continues on a new tab.
- `skill run` started from a session runs the skill on the session's active
  tab.

Sessions separate tabs only. Cookies, storage, the user agent, the viewport and
dialogs stay shared by the whole browser, and browser-wide commands such as
`state load` and `useragent` still affect every session: `state load` replaces
every tab, and while `useragent` or `viewport --scale` rebuilds the browser
context a command from another session can fail and need a retry.

The daemon drops a session that has not run a command for 120 minutes and keeps
at most 16 sessions. A new session beyond that replaces the one used least
recently; if every session is in the middle of a command, the new one is
refused and can retry. Dropping a session closes its tabs. In headed mode the
tabs stay open and become shared tabs, because a person may be looking at them.

## Live Chrome

`abx live <cmd>` drives your real, logged-in Chrome over the DevTools protocol
(port 9222) instead of the headless Chromium — useful for authenticated
sessions. Start Chrome with remote debugging first (see `scripts/`).

When attaching, live mode asks Playwright for no context defaults, preserving
your profile's download behaviour and viewport settings. Explicit live commands
still act on the selected tabs. This uses the pinned Playwright 1.63 runtime,
which supports that attachment option over CDP.

Run `ABX_TEST_CDP_URL=http://127.0.0.1:9223 bun test src/live.test.ts` against the
dedicated agent Chrome to check the attach itself; it opens no tabs and disconnects
afterwards.

Tabs have ids from Chrome that stay the same while the tab is open; Chrome's tab
order changes between calls, so live mode never relies on it. `abx live newtab
[url]` prints the new tab's id, and later live commands act on that tab until it
closes. `abx live tabs` lists ids (`--json` for scripts), `abx live tab <id>`
switches to another tab, and `abx live closetab [id]` closes one. For a single
command, `abx live --tab <id> <cmd>` (or `ABX_LIVE_TAB`) picks the tab; four or
more leading characters of an id are enough when they are unique.

Live Back and Forward also handle cached documents that do not emit another load
event, while waiting for deferred page initialization on fresh history loads.
Run `ABX_TEST_CDP_URL=http://127.0.0.1:9223 bun test src/live-history.test.ts`
against the dedicated agent Chrome to verify both paths. The tests close only
the tabs and private browser they create.

Forms work too: `abx live upload <selector>
<file>...` sets files on a file input (hidden inputs included), `abx live select
<selector> <value-or-label>` picks an option, and `abx live wait <selector>
[timeout-ms]` waits for an element. `abx live screenshot --full <path>` captures the
whole page.

## Configuration

- `ABX_CHROMIUM_PATH` — launch a specific Chromium/Chrome binary instead of
  Playwright's download.
- `PLAYWRIGHT_BROWSERS_PATH` — where the Chromium build lives (Playwright default).
- `ABX_LIVE_CDP_URL` — Chrome DevTools endpoint for `abx live` (default
  `http://127.0.0.1:9222`).
- `ABX_LIVE_TAB` — tab id for `abx live` commands, like `--tab`.
- `ABX_SESSION` — session name for this caller's own tabs, like `--session`
  (see [Sessions](#sessions)); `off` or empty uses the shared tabs.
- `ABX_SESSION_IDLE_MINUTES` — minutes before the daemon drops an unused
  session (default 120; 0 never drops). Read by the daemon when it starts.
- `ABX_MAX_SESSIONS` — most sessions the daemon keeps at once (default 16).
  Read by the daemon when it starts.
- `ABX_NODE` — Node binary that runs `abx live`. Homebrew installs link
  Homebrew's current `node` for it, so you rarely need this; otherwise `node` from PATH.
- `--proxy <url>` / `--headed` / `--session <name>` — per-invocation global flags.

## License

MIT. See [LICENSE](LICENSE). Parts of abx derive from gstack's `browse` tool;
see [NOTICE.md](NOTICE.md).

Author: [Edi Hasaj](https://edihasaj.com).
