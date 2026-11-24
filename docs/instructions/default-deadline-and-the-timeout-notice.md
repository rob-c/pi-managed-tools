---
title: "The 120s default deadline, and what a timeout result must say"
kind: "instruction"
summary: "Every wrapped command gets a 120s default deadline; on timeout the result must say TIMEOUT, explain exit_code=-1, point at busybox log, and name recovery. The N-1 grace is subtracted once, in the extension."
tags: [timeout, wrapper, recovery, busybox, wrap]
created: "2026-11-23T14:12:32.922Z"
updated: "2026-11-23T14:12:32.922Z"
---
Every wrapped bash command now has a default 120s deadline, and when it fires the model-visible result opens with `TIMEOUT — not a failure of the command` instead of the old `exit_code=-1 … Command exited with code 3`, which read like a command failure and invited a debugging detour instead of a retry. The feature proved itself in a live session the day it landed: a slow test spawn under heavy load was killed at 120s, and the notice that came back named the recovery move — re-run with a raised `timeout` — which is exactly what worked.

```mermaid
flowchart LR
    A[caller timeout?] -->|"yes: N"| B["wrap at N-1<br/>(applet owns the kill)"]
    A -->|"no"| C["default 120s<br/>(PI_MANAGED_TOOLS_TIMEOUT=0 disables)"]
    B --> D["run --timeout ..."]
    C --> D
    D -->|"killed at deadline"| E["exit 3, timed_out=true"]
    E --> F["tool_result hook appends<br/>TIMEOUT notice + busybox log pointer"]
```

## Why the caller's deadline is taken over one second early

When the applet's own `--timeout` fires it cancels the child's process group and still prints the timeline; pi's SIGKILL would print nothing and leave orphans. The pre-emption (N-1) lives in `src/extension.ts` (`wrapBashCommand`); `wrapCommand` in `src/wrap.ts` emits the number verbatim.

## The bug the testbench caught: the grace was subtracted twice

The N-1 subtraction briefly lived in both the extension and `wrapCommand`, so pi's 3s deadline became `--timeout 1` (N-2). The testbench's `timeout-default` scenario caught it by asserting the emitted flag, and the rule since then: **`wrap.ts` is a formatter — a number in is the same number out; deadline policy belongs to the caller** (`tests/wrap.test.ts` enforces this).

## What the notice must say, and why

A timeout result is `isError: true` (the host decides that; the plugin cannot change it), so the words have to undo the failure reading: name it a TIMEOUT, explain that `exit_code=-1` and "Command exited with code 3" are the kill status, point at `busybox log <R>` for the partial capture (it is complete — the kill happens after flushing), and name the three recovery moves: raise `timeout` on the call, narrow the command, or background it and poll with `waitfor`. Cancellation gets a separate `CANCELLED` notice so a user abort is not mistaken for a deadline. `describeTimeout`/`describeCancellation`/`outcomeNotice` live in `src/timing.ts`; the `tool_result` hook applies them to bash results, and `formatRun` in `src/agentops.ts` applies them to `busybox_run`'s own text.

## Knob and constants

`DEFAULT_TIMEOUT_SECONDS = 120` in `src/wrap.ts`; `PI_MANAGED_TOOLS_TIMEOUT=<seconds>` overrides for a session, `0`/`off`/`false`/`no`/`none` disables. `busybox_run`'s `timeout_s` shares the same constant. Under heavy machine load a legitimate long command can hit the default — the notice is designed to make that recovery cheap (it happened to this session's own test run).
