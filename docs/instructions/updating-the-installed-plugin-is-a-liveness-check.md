---
title: "Updating the installed plugin is really a liveness check"
kind: "instruction"
summary: "Local-path install: the tree is the install, so verify liveness with a fresh `pi --mode json` run and a string only the new source emits; a running session keeps old code until restarted."
tags: [install, local-path, liveness, restart, version]
created: "2026-11-24T13:45:35.368Z"
updated: "2026-11-24T13:45:35.368Z"
---
"Update the installed plugin" is a no-op for this package: `~/.pi/agent/settings.json` lists it as the local path `../../src/pi-managed-tools`, so the working tree *is* the installed code — there is no copy to refresh and `pi update --extensions` prints nothing for it. What actually needs checking is whether a fresh process loads the current files, and whether the running session is stale.

```text
installed source   jq -r '.packages[]' ~/.pi/agent/settings.json | rg pi-managed
                   → ../../src/pi-managed-tools     (local path: tree == install)
shadowing copy     ls ~/.pi/agent/npm/node_modules/@rob-c/     → empty, nothing stale
liveness proof     cd /tmp && pi --no-session --mode json -p "Reply with exactly: ok"
                   > /tmp/live-check.jsonl, then grep the role=system message for a
                   string that exists only in the uncommitted tree — 2026-11-24 knew
                   "stdin is empty here" (new) vs "no EOF here" (0.22.0 release text)
health             npx tsc -p . --noEmit   +   node --test tests/jobs.test.ts tests/userstdin.test.ts
                   → clean / 67 pass
```

## Why the marker trick, not `pi list`

`pi list` shows configured packages, not loaded code, and a model transcript can agree with a prompt rule for the wrong reason. A guidelines sentence that changed between the release commit and the working tree is a fact only the current source can emit, so its presence in a fresh `role=system` message is proof the new code ran. Pick any string that differs across the two states — a guideline, an env-section phrase, a tool name (`jobs` appeared with the new module).

## The stale-session trap

An already-running pi keeps whatever it loaded at startup: edits to `src/` do not reach that process, and its behaviour is evidence about the *old* code — this session's own timeline showed older wrapper flags until restarted. When verifying "is the new version live", always use a fresh `pi --mode json` process, and tell the user to restart for their interactive session.

## Don't re-version other sessions' work

The tree at the time of writing carried 2,442 uncommitted insertions past HEAD (`extension.ts` +544, `guard.ts` +323, `wrap.ts` +348, new `jobs.ts`/`userstdin.ts`/`build.ts`/`context.ts`) while `package.json` still said 0.22.0 — code newer than the version. Committing or bumping on another session's behalf can capture half-finished state; ask first, and follow docs/instructions/how-this-repo-releases.md when the answer is yes.
