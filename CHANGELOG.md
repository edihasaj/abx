# Changelog

## Unreleased

- Live mode attaches to a running Chrome again. Chrome refused the download-behaviour default that Playwright applies on attach (`Browser.setDownloadBehavior: Browser context management is not supported`), so every `abx live` command in 0.1.15 failed with "Cannot reach Chrome".
- Add `NOTICE.md`, which credits gstack's `browse` tool, the MIT-licensed project abx was forked from, and reproduces its copyright notice.
- Browser setup now installs and verifies the Chromium revision used by the bundled Playwright runtime.
- Headless sessions survive the invoking command, and live history navigation handles cached pages and deferred initialization.
- Thanks to Edi Hasaj for reporting the browser reliability problems.
