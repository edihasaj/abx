---
summary: "Explicit production-only native CI and paused release workflows to bound Actions spend."
read_when:
  - Changing GitHub Actions runners or release triggers.
  - Requesting a production native build or investigating Actions charges.
---

# CI cost policy

Mac-capable workflows were manually disabled on October 14, 2026. Keep them
paused until Edi explicitly requests a production build. This includes mixed
workflows containing a Mac job: their Linux lanes are also paused while the
workflow is disabled. Unaffected portable workflows remain unchanged.

A branch push, tag push, production PR, schedule, or ordinary dispatch must not
allocate a paid Mac. Native job guards require an explicit dispatch of
`production` with the typed native opt-in enabled. The opt-in defaults to false.
Publication additionally requires its own affirmative publish input where
present; a diagnostic is never a substitute for release verification.

Promote the reviewed workflow changes to `production` before requesting a
build. Do not dispatch historical tags that contain old workflow definitions,
rerun old paid jobs, or enable a workflow merely to check its configuration.
Release/package workflows remain disabled after this change. Explicit native
builds still incur normal GitHub charges; this is not a zero-dollar account cap.

## Local release

`scripts/release-local <version> [--publish]` packages an existing tag on a
local Mac with the same commands as the workflow's `release` job, and with
`--publish` creates the GitHub release and updates `edihasaj/homebrew-abx`.
Version 0.1.16 was released this way on 9 December 2026: the workflow's `bump`
job created the tag, then GitHub cancelled the Mac job before it started with
"The configuration 'macos-14-arm64-us-default' is not supported". Prefer the
local script; the workflow's `runs-on: macos-14` is unchanged and unverified.


## Local verification

Run `ruby scripts/test-ci-cost-policy.rb`. It parses the actual workflow YAML,
rejects automatic/default or nonproduction native allocation, and exercises
existing production-tag identity checks when present. Keep the existing
repository-specific CI/signing contracts as well. Configuration verification
must not dispatch paid hosted jobs.
