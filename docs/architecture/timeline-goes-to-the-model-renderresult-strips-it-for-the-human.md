---
title: "Split the timeline: model keeps it, renderResult strips it for the human"
kind: "architecture"
summary: "Override the built-in bash tool and strip the timeline in renderResult so the model keeps the offsets while the TUI/HTML export shows the command's own lines."
tags: [pi, renderer, timeline, bash]
created: "2026-11-22T20:55:33.334Z"
updated: "2026-11-22T20:55:33.334Z"
---
Timestamps belong to the model reading the output, not to the human watching the terminal, and pi gives exactly one place to split them: a tool can override the built-in `bash` and supply `renderResult`, so the *result* keeps the timeline while the *rendering* strips it.

```mermaid
flowchart LR
  A["tool_call hook"] -->|wrap command| B["busybox run --timestamps"]
  B --> C["bash tool result<br/>(model + session)"]
  C --> D[renderResult]
  D -->|stripped| E["TUI / HTML export"]
  C -->|untouched| F["model context"]
```

## The mechanism

- `createBashToolDefinition(cwd)` from `@earendil-works/pi-coding-agent`, re-registered with the same name — the documented built-in override. Execution, truncation, temp files and process-tree killing stay pi's.
- `renderResult(result, { isPartial }, theme)` returns `new Text(stripTimeline(text), 0, 0)`. The `tool_result` hook cannot be used for this: it mutates the one result both the model and the UI see.
- `@earendil-works/pi-tui` is a dependency of the coding agent and resolves from an extension; the test harness needs a stub for it, like the `typebox` and pi stubs it already creates.

## What the strip must keep

Only the wrapper's own decoration goes: the `run=R… exit_code=…` header, `timeline_lines=`, `--- timeline ---`, artifact paths, `[brief] …`, and the `[   0.012345 out] ` prefix. The command's bytes stay — indentation, blank lines, ANSI it printed, and a truncated view's `... [N bytes] ...` marker — plus pi's `(full output: …)` hint from `details.fullOutputPath`.

## How it was verified

Print mode (`--mode json`) shows the model-facing result, so the timeline is checkable there. The rendering is not: `--mode json` has no TUI and `pi --export` does not include tool blocks in this version. Driving the interactive TUI through `script -q /dev/null` and stripping ANSI showed the command's lines with no `[ 0.…]` prefix, which is the end-to-end proof.
