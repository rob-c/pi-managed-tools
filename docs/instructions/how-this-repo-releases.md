---
title: "How this repo releases: gates, one commit, one tag, one browser"
kind: "instruction"
summary: "Release = four gates, one release commit per precedent, an annotated tag, then npm publish behind a human's browser login (EOTP or 404-on-expired-auth); local-path installs get the release from the commit itself."
tags: [release, publish, npm, tag, commit, gates]
created: "2026-11-24T12:07:09.669Z"
updated: "2026-11-24T12:07:09.669Z"
---
Releasing this package is four gates, one commit, one tag, and a publish that always ends in a browser. Measured on the 0.22.0 release (2026-11-24), which also published the repo's first git tag.

## The sequence that works

```text
gates     npx tsc -p . --noEmit && npm test        (212 tests at 0.22.0)
          node scripts/testbench.mjs               (131/131, 21 scenarios)
tarball   npm pack --dry-run                        (17 files; note: docs/ is NOT shipped,
                                                     by design — files: src/, skills/, 3 md)
version   package.json + USER_AGENT in src/extension.ts must agree (both 0.22.0)
commit    ONE release commit per repo precedent: "Publish as @rob-c/pi-managed-tools X"
          (0.22.0 was d945aa6, 58 files, +9378/−239, six changelog versions in one jump)
tag       annotated tag vX.Y.Z — v0.22.0 was the first tag in the repo; re-point it if
          a follow-up commit lands before publishing (git tag -d && git tag -a again)
publish   npm publish --access public               (scoped: --access public is mandatory)
verify    npm view @rob-c/pi-managed-tools --json | jq '{versions, time}'
          and compare dist.shasum against the pack --dry-run shasum
```

## The auth reality

npm here is `auth-type=web`, `otp=null`: every publish needs a human's browser. Two failure shapes, both documented in the EOTP gotcha now: **EOTP + browser URL** means the flow started (the publish can land once the browser auth completes, and a retry failing with "cannot publish over the previously published versions" is the *confirmation*); **instant E404 on PUT** with `npm whoami` → 401 means the web session has *expired* — no browser prompt appears at all, and the fix is `npm login` first, then publish. An agent cannot click either one; plan the release so the human is present for the publish step.

## Not published ≠ not released

The live pi loads this repo as a local-path package (`~/.pi/agent/settings.json` → `../../src/pi-managed-tools`), so the commit *is* the release for the local machine the moment it lands; the npm publish only matters for the gallery and other machines. Don't gate local work on the publish.
