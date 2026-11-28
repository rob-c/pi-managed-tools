---
title: "Three plugin defects a 24h signal scan found — and the pattern behind them"
kind: "discovery"
summary: "24h signal scan: job path refused what bash allows (7), the 120s default cut real suites (53), and AMBIGUOUS_MATCH cost a retry (12) — all three fixed, each a disagreement between two paths or two sources of truth."
tags: [logs, deadline, jobs, busybox_replace, guards, signals]
created: "2026-11-28T17:12:06.527Z"
updated: "2026-11-28T17:12:06.527Z"
---
A scan of 24 hours of session logs for plugin-specific signals (refusals, tool errors, TIMEOUT/IDLE notices, hints) found three real defects, each fixed with a test: the job path disagreed with the bash path, the default deadline was cutting real work, and an ambiguous replace cost a second turn.

```text
signal (24 h)                                   diagnosis → fix
53  TIMEOUT at 120 s                            real work cut (pytest, git stash push,
                                                  heredoc append) → 600 s baseline for known
                                                  runners + per-session doubling after a kill
12  busybox_replace AMBIGUOUS_MATCH             line numbers without text → the tool now reads
                                                  and shows the candidate lines + `expect: N`
 7  busybox_job refused `… 2>&1 | tail -40`     job path had its own merge check → one verdict
                                                  function shared with bash
 4  view_unparsable (upstream JSON bug)         known; the plugin's salvage path already covers it
 3  applet not found (bb-0.4.0, bb-test, zip)   not this package: busybox has no `zip` applet, the
                                                  other two were paths typed as commands
  2  capture_incomplete (64 MiB quota)          by design, and it says so
```

## Why the deadline change is the important one

The 120 s default exists to stop hangs, but 24 hours of logs show it stopping suites and large `git` operations — the same default punishing exactly the work a coding session does. Two mechanisms were added, both visible: a command naming a runner starts at ten minutes, and a *kill* doubles the session's default (capped at ten minutes) with a line on the next result. Nothing is silent, `timeout` on a call still wins, and the base stays configurable.

## The pattern behind all three

Every one was a *disagreement between two paths or two sources of truth*: bash vs `busybox_job` for a merge verdict, the global default vs the work a session actually does, and the applet's error vs what the model needs to act on it. When this package grows a second entry point, the guard verdicts must be shared rather than re-implemented — the job path's private `detectTailMerge` call is what caused the 7 refusals.

## Verification

`tests/jobs.test.ts` asserts the job and bash verdicts agree (search pipeline allowed, bare merge and tool-name refused); `tests/wrap.test.ts` pins the 600 s baseline table (six runners in, four non-runners out); `tests/tools.test.ts` asserts the ambiguous-match hint names the line text and the `expect` fix. Full suite 469 tests, testbench 245/245 over 26 scenarios.
