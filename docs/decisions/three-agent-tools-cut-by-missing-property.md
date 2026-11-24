---
title: "Three agent tools, cut by the property the built-in lacks"
kind: "decision"
summary: "Wrap peek/replace/run as three model tools cut by the one property each pi built-in lacks, keep read/edit/bash as defaults, and resolve a peek version prefix before replace sees it."
tags: [tools, pi, busybox, design]
created: "2026-11-22T13:33:53.302Z"
updated: "2026-11-22T13:33:53.302Z"
---
Three tools — `busybox_peek`, `busybox_replace`, `busybox_run` — wrap the packaged binary's agent applets. Each exists because the pi built-in it resembles lacks exactly one property, and each keeps that built-in as the default: `read`, `edit` and `bash` stay preferred for ordinary work.

```mermaid
flowchart LR
  A["busybox_peek<br/>lines + sha256"] --> B["busybox_replace<br/>sha256 precondition"]
  A --> C["read"]
  B --> D["edit"]
  E["busybox_run<br/>capture + run_id"] --> F["bash"]
  D -.->|no version guard| B
```

## Why not one tool per applet, and why not none

The upstream brief says "do not expose every applet as a separate model tool". One per applet would put six descriptions in the system prompt every turn and invite `busybox_log` with no run to read. None at all would leave the contract unreachable: a model will not discover `busybox peek --format json` on its own.

| tool | property the built-in lacks |
|---|---|
| `busybox_peek` | the file's `sha256`, from the bytes that were printed, plus `--from-byte` so a truncated read never silently skips |
| `busybox_replace` | a `sha256` precondition checked under `flock` before writing, so stale input leaves the file byte-identical; `dry_run` returns a diff |
| `busybox_run` | stdout/stderr captured to artifacts, so `run_id` retrieves what the bounded view left out; a nonzero `exit_code` is the command's status, not a tool failure |

## Rejected alternatives

- **Re-implement the guarantees in TypeScript** (atomic write, byte budgets, process-group cleanup): two implementations of one contract drift, and only the binary can hash the bytes it printed.
- **Replace `read`/`edit`/`bash`**: those work, and replacing them changes tool-result shapes for anyone relying on them.
- **Trust the short version `peek` prints**: a model copies the 12-hex prefix back, so `busybox_replace` resolves a prefix against the current contents (`resolveVersion()`) while the applet still compares the full hash under its lock. Without this the first live run wasted a call on `STALE_INPUT`.
