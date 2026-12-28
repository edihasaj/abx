# Changelog

## Unreleased

- Add sessions, so several agents can share one daemon without moving or closing each other's tabs. A session name comes from `--session <name>`, then `ABX_SESSION`, then automatic detection of the calling agent process on macOS and Linux. Each session has its own tabs and its own active tab; `tabs`, `tab`, `newtab`, `closetab` and every page command act only on them. The daemon drops a session after 120 idle minutes and keeps at most 16. Ported from gstack's `browse` tool.
- Agents that abx recognises (Claude Code, Codex, Cursor's agent, Gemini CLI, opencode, Amp, Droid) now get a session automatically, so their commands run in a tab of their own instead of the shared active tab. Set `ABX_SESSION=off` or pass `--session off` to keep using the shared tabs. An agent's first command therefore runs on a new blank tab, not on the page open in the shared tab. Calls made outside those agents, such as from your own terminal, and calls with `--tab-id` or `BROWSE_TAB`, behave as before.
- A retried command keeps its `--tab-id` after the daemon restarts or its token changes; the retry used to fall back to the active tab.
- Live mode attaches to a running Chrome again. Chrome refused the download-behaviour default that Playwright applies on attach (`Browser.setDownloadBehavior: Browser context management is not supported`), so every `abx live` command in 0.1.15 failed with "Cannot reach Chrome".
- Add `NOTICE.md`, which credits gstack's `browse` tool, the MIT-licensed project abx was forked from, and reproduces its copyright notice.
- Browser setup now installs and verifies the Chromium revision used by the bundled Playwright runtime.
- Headless sessions survive the invoking command, and live history navigation handles cached pages and deferred initialization.
- Thanks to Edi Hasaj for reporting the browser reliability problems.
