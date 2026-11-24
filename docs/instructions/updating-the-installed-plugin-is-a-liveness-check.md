---
title: "Updating the installed plugin is really a liveness check"
kind: "instruction"
summary: "Local-path install: the tree is the install, so \"update\" means restart and verify with a marker only the new commit emits — `rg` without line numbers, dense `[out]` stamps, `managed_tools status` build line."
tags: [install, local-path, liveness, restart, release-markers]
created: "2026-11-24T13:45:35.368Z"
updated: "2026-11-24T18:13:33.068Z"
---
"Update the installed plugin" is a no-op for this package: `~/.pi/agent/settings.json` lists it as the local path `../../src/pi-managed-tools`, so the working tree *is* the installed code — there is no copy to refresh and `pi update --extensions` prints "Packages are already up to date" for it. What actually needs checking is whether a fresh process loads the current files, and whether the running session is stale.

```text
installed source   jq -r '.packages[]' ~/.pi/agent/settings.json | rg pi-managed
                   → ../../src/pi-managed-tools     (local path: tree == install)
shadowing copy     ls ~/.pi/agent/npm/node_modules/@rob-c/     → empty, nothing stale
liveness proof     cd /tmp && pi --no-session --mode json -p "<one command>"
                   then read the tool_execution_end text for a marker only the new
                   commit can produce
health             npx tsc -p . --noEmit   +   node --test tests/*.test.ts
```

## Markers that prove which code a local install runs

| Release | Ask the model to run | New-only evidence |
|---|---|---|
| 0.24.0 | `rg TODO file` | `TODO one` — no `1:` line number (the package's `RIPGREP_CONFIG_PATH`) |
| 0.25.0 | `seq 1 20` | `[0.012s] [out] 1` then `[out] 2` — the dense form; 20 lines in ~339 bytes |
| 0.25.0 | `rg TODO file` | still no line numbers, and `~/.pi/agent/.rg-pipe.config` exists |
| any | `managed_tools status` | `this build: ns stamps, silence watchdog (…), log queries` |

A single-line result keeps a full stamp (`stamped < 2` never minimises), so `rg` output is a poor dense-form marker — use a listing.

## Why the marker trick, not `pi list`

`pi list` shows configured packages, not loaded code, and a model transcript can agree with a prompt rule for the wrong reason. A string that only the new commit can emit is proof the new code ran. Pick it by looking at what the commit changed: prompt text, a tool description, or status output are three different surfaces, and a change in *when something arms* may appear in none of them.

## The stale-session trap

An already-running pi keeps whatever it loaded at startup: edits to `src/` do not reach that process, and its behaviour is evidence about the *old* code. After a release, restart the interactive session; verify with a fresh `pi --mode json` process.

## Switching the source instead

To follow the published package rather than the checkout: `pi remove ../../src/pi-managed-tools` then `pi install npm:@rob-c/pi-managed-tools` (add `-l` to scope it to a project). After the switch, edits in `src/` are no longer live, and `pi update --extensions` becomes meaningful — it lists nothing when installed == registry.
