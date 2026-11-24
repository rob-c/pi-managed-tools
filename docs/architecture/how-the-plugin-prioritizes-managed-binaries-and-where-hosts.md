---
title: "How the plugin prioritizes managed binaries — and where hosts still win"
kind: "architecture"
summary: "Five surfaces — PATH rewrite, tool_call rewrite, prompt section, three model tools over the busybox agent applets, and getToolPath — plus why process.env.PATH is mutated rather than extended."
tags: []
created: "2026-11-21T13:39:35.603Z"
updated: "2026-11-22T13:34:02.076Z"
---
The extension reaches the model and the shell through five surfaces: a `session_start` PATH rewrite to `<agent dir>/bin : <agent dir>/busybox-applets : the rest`, a `tool_call` hook that rewrites absolute host paths to bare names, `before_agent_start` guidelines plus a `managed_tools_environment` section, three model tools over the busybox agent applets, and pi's own `getToolPath()` which prefers the bin directory for `fd`/`rg`.

## Why PATH is rewritten rather than extended

`getShellEnv()` (dist/utils/shell.js) recomputes `PATH` on every spawn and prepends `<agent dir>/bin` **only when it is absent**; it has no notion of a second directory. So the extension mutates its own `process.env.PATH`, which `getShellEnv()` then re-reads and leaves alone because the entry is already there. `ensurePathOrder()` in `src/tools.ts` strips any earlier occurrence of both entries first, so repeated session starts cannot stack duplicates and a shell rc that *appended* the agent bin no longer defeats the order for `bash`.

```mermaid
flowchart LR
  A[session_start] --> B[integrateBusybox]
  B --> C[busybox --list]
  C --> D["symlink applet names"]
  D --> E["PATH = bin : applets : rest"]
  E --> F[getShellEnv per bash spawn] --> G[order preserved]
  H[tool_call] --> I[rewriteToolPaths] --> J["/usr/bin/jq -> jq"]
  K[before_agent_start] --> L[guidelines + env section]
  M["busybox_peek / _replace / _run"] --> N[src/agentops.ts] --> O["spawn busybox <applet> --format json"]
```

## The tool layer

`src/agentops.ts` spawns the binary and formats its JSON; it never re-implements a guarantee. The three tools are cut by the property the matching built-in lacks (`read`, `edit`, `bash` stay the defaults). `runApplet()` collects stdout/stderr with a 4 MiB leak stop, sends TERM then KILL on abort, and hard-stops 3 s later even if a grandchild holds the pipes, so a cancelled tool call always returns.

## Boundaries

- Absolute paths: deterministic via `rewriteToolPaths()`; command-position tokens only, `HOST_BIN_DIRS` + the two own directories, managed names plus linked applet names.
- Bare names: deterministic for every `bash` call through the PATH rewrite; pi's `grep`/`find` still resolve via `getToolPath()`.
- Multi-step shell: a guideline only — the model must write `busybox sh -c '...'`.

## Next steps if this needs hardening

A session-start divergence warn (spawn `command -v` per managed name, compare with `managedBinaryPath()`); widening `HOST_BIN_DIRS` to Nix/snap/Windows store paths; a `/managed-tools doctor` printing `PATH[0]` plus per-tool resolution. `/managed-tools status` already reports the applet link count, the rewritten-path count and `busybox --caps`.
