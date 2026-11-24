---
title: "`!` commands through the wrapper — quietly"
kind: "instruction"
summary: "Wrap the human's `!` commands via pi's user_bash hook: `-q --pty-split` passthrough (live bytes, artifacts, no timeline, no deadline), `command` escape and PI_MANAGED_TOOLS_USER_WRAP=off both fall through."
tags: [user-bash, wrapper, pi-integration, passthrough, busybox-run]
created: "2026-11-24T01:06:22.005Z"
updated: "2026-11-24T01:06:22.005Z"
---
> **Corrected by [user-bash-stdin-and-live-output](user-bash-stdin-and-live-output.md):** "live streamed output" below was never true of `run -q` — it prints when the command exits — and stdin was closed, so a prompt could not be answered. Both are fixed there; this note still describes `PI_MANAGED_TOOLS_USER_STDIN=off`.

The human's `!` commands now run through the busybox wrapper too, via pi's `user_bash` hook — the contract's "option 2": hand back `createLocalBashOperations()` with the command wrapped inside, so pi's own local backend (streaming, signals, cwd) stays in charge and only the command text changes.

```text
model's bash calls : busybox run --timestamps --max-bytes N --pty-split --prune 20 [--timeout N-1]
the human's ! cmds : busybox run -q --pty-split --prune 20                    (no deadline)
                     -q = no run header, no section markers, no timeline prefixes
what the human gets: live streamed output, unbuffered env, artifacts for `busybox log`
escapes           : `command <cmd>` falls through; PI_MANAGED_TOOLS_USER_WRAP=off disables
```

## Why `-q` and no timeline for the human

The `user_bash` operations path streams raw bytes straight to the TUI through `onData` — there is no result step where prefixes could be stripped, so `--timestamps` would put `[   0.012345 out]` in front of every line a person reads. `run -q` (tested live before choosing it) prints only the command's own bytes while still writing the run directory, so a person gets clean live output and keeps `busybox log` re-reads. No `--timeout`: a `!tail -f` belongs to its owner, Ctrl-C included — parity with today. The timeline stays a model-facing fact; teaching it to the human was never the point of this path.

## The two traps in the implementation

1. **The unit-test stub**: `tests/extension.test.ts` mocks `@earendil-works/pi-coding-agent` with a stub module inside a JS template literal; the extension's new `createLocalBashOperations` import needed a matching stub export, and a `\n` inside the template literal became a *real newline* in the generated stub (SyntaxError in 29 scenarios). Escape for two levels, or avoid the escape entirely.
2. **`JSON.stringify(undefined).slice()`** in testbench detail arguments throws before the check runs — assert-undefined cases need `?? "fell through"` (bit us twice now: guard and user-wrap scenarios).

Verification: testbench `user-wrap` scenario (8/8) — the hook intercepts, `operations.exec` streams the command's own bytes with no prefixes and no `run=R` header through the real local backend, the escape and the off-switch both fall through. 121/121 testbench, 205/205 unit, typecheck clean.
