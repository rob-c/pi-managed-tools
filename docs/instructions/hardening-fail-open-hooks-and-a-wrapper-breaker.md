---
title: "Hardening: fail-open hooks, a wrapper breaker, and what measurement said to leave alone"
kind: "instruction"
summary: "Harden by making both hooks fail-open, tripping a circuit breaker when the wrapper cannot execute, and writing the rg config once per process; measured the string pipeline at ~2 ms and left it alone."
tags: [hardening, stability, hooks, circuit-breaker, efficiency]
created: "2026-11-28T17:55:40.744Z"
updated: "2026-11-28T17:55:40.744Z"
---
Optimising this plugin for efficiency, hardening and stability came down to one measured conclusion and three changes: the per-result string work is already cheap (1–2 ms on a 133 KB result), so the wins are in *not breaking the session* — fail-open hooks, a wrapper circuit breaker, and one file write removed from every bash call.

```text
measured, left alone            parseTimeline 0.56 ms · summarizeTiming 0.50 ·
                                minimalStamps 0.45 · compactStamps 0.29 · resultNotes 0.07
                                (133 KB result, so ~2 ms total per call)
harden: fail-open               guardHook wraps tool_call + tool_result; an exception (sync or
                                async) is caught, counted, and the untouched result stands;
                                `managed_tools` status prints the count and last error
harden: circuit breaker         brokenWrapperNote spots a wrapped call whose wrapper never ran
                                (Killed: 9, or exit 137 with empty output); two in a row turn
                                the wrapper off for the session, with the codesign/reinstall fix
efficiency: one write less      the ripgrep config was rewritten on every bash call; now once
                                per process (rgConfigPath cache)
```

## Why fail-open is the main stability win

The plugin sits in front of every bash call and every result. Any exception escaping either hook is not a degraded feature, it is a session that stops working — and the failure would look like pi misbehaving, not the plugin. The guard converts that class into a counter and a note, and the testbench proves it: a handler that throws, one that rejects asynchronously, and a normal one that passes its value through.

## The breaker, and the day it would have saved

Replacing `~/.pi/agent/bin/busybox` under a live session produced `Killed: 9` for every command with no header and no explanation; the session looked broken rather than mis-installed. Two consecutive such results now disable wrapping (losing the timeline beats losing every command), the note names `codesign -f -s -` and `/managed-tools reinstall`, and status says so plainly. The detector is a pure function (`brokenWrapperNote`) so it is unit-tested against the codesign text, exit 137 with no output, a wrapper that did speak, and an unwrapped call.

## Two flaky tests to know about

`tests/jobs.test.ts` asserts shutdown under 2 s and `tests/extension.test.ts` has a startup-check scenario that can wait on a release check: both failed once during a full run on a loaded machine and passed immediately when re-run alone. When a single timing assertion fails in a busy full-suite run, re-run that file before believing it.
