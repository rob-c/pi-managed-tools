---
title: "The testbench found five silent bugs, starting with an empty busybox"
kind: "gotcha"
summary: "Five silent bugs — empty busybox silencing every command, zip installs resolving the applet unzip, a truncated view with no retrieval pointer, run-tool gaps, unbounded artifacts — found by running the real engine."
tags: [testbench, busybox, unzip, artifacts, verification]
created: "2026-11-23T06:47:32.931Z"
updated: "2026-11-23T06:47:32.931Z"
---
The plugin had five bugs that only a real run could show, found by `scripts/testbench.mjs` (17 scenarios, 92 checks) driving the installed extension through pi's real bash engine and the real busybox with no model in the loop. The three that matter most were silent: commands returning nothing, installs failing, and a truncated view the model could not follow up on.

```text
empty busybox  -> every bash call wrapped in a binary that cannot exec -> "(no output)"
applet unzip   -> plugin's own spawnSync("unzip") hit busybox unzip -d -> extracted nothing
truncated view -> budget below pi's limit -> pi never truncates -> no temp file, no pointer
```

## The bugs

1. **An empty busybox silenced everything.** `busyboxAvailable()` checked existence only. A zero-length binary got wrapped around every command, could not execute, and every bash call returned nothing. Now: non-empty + executable bit. (`src/agenttools.ts`)
2. **The plugin's own zip installer resolved `unzip` through the PATH it rewrites** — `<agent dir>/busybox-applets` links `unzip`, whose `-d DIR` exits 0 having extracted nothing, so ast-grep/ninja/gh installs failed. Extraction now uses absolute system paths, then bsdtar, then the packaged busybox by absolute path. (`src/tools.ts`)
3. **A truncated wrapper view named no way back.** The wrapper's 48 KB budget is below pi's 50 KB, so pi never truncates and never offers its temp file. The `tool_result` digest now says `busybox log R123 --lines 4960:5000`. (`src/timing.ts`)
4. **`busybox_run` recorded no timeline and searched stdout only for a match.** It now always passes `--timestamps`, and a `match` with no stream falls back to stderr. (`src/agentops.ts`, `src/agenttools.ts`)
5. **Run artifacts grew without bound** because `run --prune` is ignored under `--timestamps` (measured 5 vs 30 directories). The extension sweeps the root itself: newest 20, `R<number>` only, symlinks untouched. (`src/agentops.ts: sweepRunArtifacts`)

## Running it

`npm run testbench`, `-- --only <name>`, `-- --list`, `-- --keep`, `-- --verbose`. Each scenario gets its own process, its own scratch agent dir (with a space in the path on purpose) and its own `TMPDIR`, so quoting, applet symlinks and artifact retention are exercised as a real install exercises them. Assertions read tool results and exit codes, never model prose.

## Two traps when building this

- `PI_MANAGED_TOOLS=off` in the child env is required, or session start downloads all 24 binaries into the scratch bin dir (one run took 936 s before that was noticed).
- The child must `process.exit(0)` after emitting results: pi's bash tool leaves spawned children and kill timers on the event loop, so two scenarios hung past their assertions and looked like failures.
