---
title: "The README install section: where it belongs and what it must answer"
kind: "instruction"
summary: "README install section moved to line 7 with npm/checkout installs, first-session behaviour, a liveness check and a symptom table; every CLI flag verified first, and stage only your own paths when another session edits the repo."
tags: [readme, install, pi-cli, documentation, concurrent-sessions]
created: "2026-11-24T15:21:37.357Z"
updated: "2026-11-24T15:21:37.357Z"
---
The README now opens with a full `## Install` section (line 7, right after the title paragraph) instead of a three-line stub 570 lines down after the internals. It covers requirements, npm install (global and `-l` project-local), the checkout install for development, what the first session downloads, how to prove the extension actually loaded, upgrading, uninstalling, and a symptom table.

```text
## Install
  Requires pi + Node ≥22.19 (package.json engines); no npm runtime deps to resolve
  From npm          pi install npm:@rob-c/pi-managed-tools        (+ -l for .pi/settings.json)
                    pi list  → under "User packages"
  From a checkout    git clone … && pi install ./pi-managed-tools  (tree == installed code)
  First session      downloads missing binaries into <agent dir>/bin, records
                     <agent dir>/bin/.pi-managed-tools.json, re-checks every 12h
  Verify             /managed-tools …   |   the system prompt sentence
                     "Commands run under pi's own shell, with …/.pi/agent/bin first on PATH"
  Upgrade            pi update --extension npm:@rob-c/pi-managed-tools
  Uninstall          pi remove npm:@rob-c/pi-managed-tools    (binaries stay in bin/)
```

## Every command in it was checked against the CLI first

`pi install --help` and `pi remove --help` give the `-l/--local` flag (project `.pi/settings.json`, otherwise the user's settings); `pi update --help` gives `--extension <source>` for one package and `--extensions` for all; `pi list` prints the resolved directory per package, which is what makes it a real check rather than a configured-list check. The liveness claim is not a guess either: `src/extension.ts:515` emits "Commands run under pi's own shell, with ${BIN_DIR} first on PATH", and `src/extension.ts:271` is where a missing `busybox` returns `undefined` from `wrapBashCommand` — so "no timeline" with `busybox` absent degrades rather than failing, which is what the symptom table says.

## Two things the first draft got wrong

`npm test` in this repo is `node --test …` only — typecheck is a separate `npm run typecheck` — so the checkout recipe now says `npm run typecheck && npm test`. And it named a test count (391), which drifts every week; counts belong in the changelog, not in install instructions.

## Concurrent sessions: stage your own paths

This repo is edited by more than one pi session at once. `git add -A` sweeps their in-flight work into your commit; `git add README.md` (the path you actually touched) does not. When `git status` shows paths you did not edit — during this change, `scripts/gauntlet.mjs`, `tests/trap.test.ts` and new `scripts/gauntlet/` files appeared — leave them out and say so.
