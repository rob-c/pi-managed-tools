---
title: "Releasing from a concurrently-edited repo: two Unreleased sections, 2FA, local proof"
kind: "instruction"
summary: "0.24.0's release: merge multiple [Unreleased] sections rather than assuming duplicates, gate the whole tree, publish via a background job for 2FA, and prove a local-path install with a string only the new commit has."
tags: [release, changelog, publish, local-path, concurrent-sessions, watchdog]
created: "2026-11-24T16:19:35.148Z"
updated: "2026-11-24T16:19:35.148Z"
---
Cutting 0.24.0 showed what a release of a concurrently-edited repo looks like: the CHANGELOG held **two** `## [Unreleased]` sections carrying complementary halves of the work, 33 paths were dirty from another pi session still mid-edit, and the publish needed the browser-2FA handoff. Each has a repeatable answer.

```text
state      git status (expect another session's paths), git tag -l, npm whoami
gates      npx tsc -p . --noEmit && npm test (456 passed) && node scripts/testbench.mjs (220/23)
changelog  merge every "## [Unreleased]" into ONE "## [X.Y.Z]" — they are not duplicates
bump       package.json "version", src/extension.ts USER_AGENT, the changelog heading
commit     git add -A (a release commit is the whole tree), one body per section
tag        git tag -a vX.Y.Z -m "pi-managed-tools X.Y.Z"
publish    busybox_job start "npm publish --access public"; wait_for "npmjs.com/auth/cli/";
           hand the human the URL; wait_for "+ @rob-c/pi-managed-tools@X.Y.Z"
verify     npm view …@X.Y.Z dist.shasum --prefer-online == npm pack --dry-run shasum
local      pi update --extensions → "already up to date"; then prove the code by a string
           only the new commit contains
```

## Merging two Unreleased sections without losing either half

`grep -n "^## \[" CHANGELOG.md` found `[Unreleased]` twice. They were **not** duplicates: the first carried the "forty reproduced defects" block with its eight sub-bullets, the second carried `erasableSyntaxOnly`, the 1 MiB benchmark fix, `gauntlet.mjs` and the testbench scrub — both sharing the same opening three bullets. Diffing the blocks (`diff <(sed -n '3,83p' CHANGELOG.md) <(sed -n '84,131p' CHANGELOG.md)`) made that visible; the merge took the second block's body plus the first block's bug-hunt tail, then asserted one `## [0.24.0]` heading and that all three marker strings survived.

## Proving a local-path install runs the new commit

`pi update --extensions` answers "Packages are already up to date" — correct and useless, since a local path has nothing to download. What proved it: the `managed_tools_environment` section existing at all (the extension loaded), the 0.23-era wording being *absent* (`Prefix a command`, `no EOF here`), and a string shipped only in this commit appearing — `checked together as a dry run, so an edit that would not apply stops` from the `busybox_replace` description added in `bc5fda1`. Absence alone is weak; a new string plus the old wording's disappearance is proof.

## Two of my own commands tripped my own features

`sleep 120` between registry polls was killed by the 120s silence watchdog — a command that prints nothing for two minutes is exactly the case `-W` exists for; poll with something that prints, or use `busybox_job wait_for`. And a wrapped `npm publish` dies at the same watchdog while awaiting 2FA, which is why publishing runs as a background job: it printed its auth URL within 1.7 s and finished when the human clicked.
