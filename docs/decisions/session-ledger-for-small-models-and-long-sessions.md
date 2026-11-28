---
title: "A session ledger: repeat a fix into every turn, and say when the code is stale"
kind: "decision"
summary: "A per-session ledger counts repeated mistakes and re-injects the exact fix into every turn (max 3 lines, from the second occurrence), plus a stale-source signal so a long session knows its plugin code is old."
tags: [ledger, small-models, compaction, staleness, stability, long-sessions]
created: "2026-11-28T18:19:36.046Z"
updated: "2026-11-28T18:19:36.046Z"
---
Long sessions and small models fail in a way guidelines cannot fix: the model repeats a mistake it was just refused for, and loses the lesson at compaction. The plugin now counts the mistakes per session and puts a copyable instruction back into the prompt **every turn** — `promptGuidelines` is the only text a compaction cannot erase.

```text
ledger.ts      counts: blocked-wait, blocked-merge, blocked-tool-command, timeout, idle,
               missing-command, stale-code
               speaks at the SECOND occurrence, most frequent first, max 3 lines:
               "2× refused for waiting: never `sleep` to wait. Call the `busybox_job` tool
                with {"action":"start","shell":"<command>"}, then {"action":"status",...}"
               one slip = no prompt cost; reset on a new session
stale code     src/*.ts stamped at load, compared every ~20 s of tool activity; a change
               under a running session is said once ("/reload applies it") and then rides
               the ledger, so "the guard didn't fire" becomes "the guard isn't loaded"
```

## Why the ledger beats more prose

Every previous fix was a longer instruction, which competes for the same context and decays with distance from the prompt. The ledger inverts it: the plugin watches what actually went wrong, so the instruction that appears is *about this session*, arrives after the mistake, and is repeated. It also self-limits — a kind of mistake that happened once costs nothing, so the block stays under four lines even in a bad session.

## Tested as behaviour, not text

`tests/ledger.test.ts` pins the three rules (silent on one slip; exact call on a repeat; three-line cap, most frequent first; `stale-code` outranks nothing but appears once). The testbench `ledger` scenario drives the real hooks: one blocked `sleep 300` produces no guideline, the second produces `2× refused for waiting` with `{"action":"start",...}`, the line survives the next turn, and two merge refusals add their own line.

## The load-flakiness lesson

Two suite failures were timing bounds, not regressions: `tests/jobs.test.ts` asserted shutdown under a fixed 2 s while the stop grace is 5 s, and `tests/benchmark-runner.test.ts` gave the harness 400 ms — less than a process start on a loaded machine. Both now assert against the real contract (`STOP_GRACE_MS`, a 2 s limit). If a *single* timing assertion fails in a busy full run, re-run that file alone before believing it; if it fails alone too, the bound is wrong rather than the code.
