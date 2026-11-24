---
title: "Re-cutting an unpublished release: three-place bump, gates, one commit, one tag"
kind: "instruction"
summary: "Delete the stale tag, bump version in package.json + USER_AGENT + the changelog heading, run the three gates, commit, retag; npm publish then needs the human's login (401/E404 until then)."
tags: [release, tag, version-bump, npm, publish, tests]
created: "2026-11-24T13:58:48.632Z"
updated: "2026-11-24T13:58:48.632Z"
---
Re-cutting a release that was never published is a four-step edit plus the gates: delete the stale tag, bump the version in **three** places, rename the changelog's `[Unreleased]` heading, then commit/tag. Done for 0.23.0 on 2026-11-24, whose registry state showed only `0.16.0` — both 0.22.0 and 0.23.0 are local-only because npm auth has expired.

```text
tags        git tag -l                      → v0.22.0 (only local; `git ls-remote --tags origin`
                                              returned nothing, so no remote tag to delete)
            git tag -d v0.22.0              → delete before cutting the new one
version     package.json  "version"
            src/extension.ts  USER_AGENT = `@rob-c/pi-managed-tools/X.Y.Z …`
            CHANGELOG.md  "## [Unreleased]" → "## [X.Y.Z]"   (other sessions write the body)
gates       npx tsc -p . --noEmit
            npm test                        → 391 pass (5 new suites since 0.22.0)
            node scripts/testbench.mjs      → 194/194, 22 scenarios
commit      one release commit, body summarising the sessions' work (git add -A first:
            the tree carries other sessions' edits and new modules)
tag         git tag -a vX.Y.Z -m "pi-managed-tools X.Y.Z"
publish     npm publish --access public     → blocked: E404 on PUT + `npm whoami` 401
verify      npm view @rob-c/pi-managed-tools versions --json  → ["0.0.0-stage", "0.16.0"]
```

## The three-place bump

Miss `USER_AGENT` and the release announces the wrong version to every registry it talks to (it is the string GitHub and the release API see); miss the changelog heading and pi shows no changelog for the new version. `npm pack --dry-run` is the cheap proof of what ships (21 files at 0.23.0, including `src/jobs.ts`, `src/userstdin.ts`, `src/build.ts`, `src/context.ts`).

## A test that only passed outside pi

`tests/benchmark-runner.test.ts` asserted `run.env` deep-equals exactly the three variables the test passed. The fake session reports only `PI_*` and `FAKE_MODE`, and the runner inherits `process.env`, so inside a pi session the inherited `PI_SESSION_FILE`, `PI_MODEL`, `PI_PROVIDER`… appeared and the assertion failed — 390/391. The invariant worth keeping is narrower: the asked-for values arrive unchanged, and nothing appears that this process did not already have. Any test asserting deep equality on a child's inherited environment must be written for the inside-pi case, because that is where `npm test` runs when an agent runs it.

## Publishing is the human's step

`npm whoami` → 401 and the publish → **E404 on PUT** (expired web session; see the EOTP gotcha). Nothing about the commit, tag or package is wrong — the registry simply has no credentials. Until `npm login` happens, the live pi still runs the repo as a local path (`../../src/pi-managed-tools`), so the code is deployed on this machine regardless; npm matters for the gallery and other machines.
