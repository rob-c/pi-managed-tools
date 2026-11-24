---
title: "The 120s silence watchdog: idle=true is a hang, not slow work"
kind: "instruction"
summary: "Adopt `run -W` at a 120s default with every deadline: idle=true is the hang signature, IDLE is a notice distinct from TIMEOUT, PI_MANAGED_TOOLS_IDLE overrides, busybox_run infers it from exit -1 until the JSON payload gains the field."
tags: [idle-timeout, watchdog, w, hang, timeout, pi-time]
created: "2026-11-24T02:45:56.802Z"
updated: "2026-11-24T02:45:56.802Z"
---
The silence watchdog is adopted at a **120s default**, riding with every deadline the wrapper applies (`run -W 120` next to `--timeout`). A command producing no output at all is killed and reported `idle=true` — a *hang*, not slow work — even when the deadline was raised. That last clause is the point: with the watchdog inert at/below the default deadline, its value shows up exactly when a caller gives `timeout: 600` and the command dies silently at second one — before, the model waited ten minutes for a `TIMEOUT`; now it gets `IDLE` in two.

```text
bash path   wrapped: --timestamps --stamp-ns … --timeout <N> -W 120
            kill header: timed_out=false cancelled=false idle=true  (exit 3)
            notice: "IDLE — not a failure of the command and not a timeout: the 120s
            silence watchdog killed it … a hang, not slow work. Most common cause under
            this harness: a command reading stdin gets no EOF (stdin is a pty)…"
busybox_run  same -W 120; this build's JSON payload does NOT report `idle` (text header
            only — BUSYBOX-CONTRACT gap), so the tool detects the signature: stopped,
            no exit code, no timeout → the IDLE note + isError
knob         PI_MANAGED_TOOLS_IDLE=<seconds>; 0/off disables (readIdleTimeout)
no deadline  → no watchdog: `!` passthrough and fully-escaped calls stay untouched
budget       same honesty as the deadline notice: a number is cited only when the run's
            duration_ms proves that number fired
```

## Implementation map

`DEFAULT_IDLE_TIMEOUT_SECONDS`/`readIdleTimeout` in `src/wrap.ts`; `-W` emitted in `wrapCommand` only in the timestamps branch (passthrough never gets it); `WrapSettings.idleSeconds` flows from `wrapBashCommand` (with the caller's deadline, never without); `runArgs` takes `idle_s` with the `>0` guard (the `args()` helper would happily emit `-W 0` — falsy is not filtered there); `describeIdle`/the idle branch of `outcomeNotice` in `src/timing.ts`; the tool-path signature in `formatRun` + `isError` in `src/agenttools.ts`.

## Testbench

Scenario `idle` (9/9): `PI_MANAGED_TOOLS_IDLE=2` + `TIMEOUT=30` → wrapped `-T 30 -W 2`, a silent `sleep 30` killed at ~2s with `idle=true` and the IDLE notice citing "the 2s silence watchdog", no orphans, and `PI_MANAGED_TOOLS_IDLE=0` removes the flag. Note learned the hard way (twice): the default-timeout knob is *not* pre-empted — only caller-supplied deadlines get the N-1 takeover; and the testbench has no `check.doesNotMatch`. Two more patches were lost to the tail-merge guard blocking whole calls mid-batch — always re-verify that a multi-step patch actually landed before building on it.
