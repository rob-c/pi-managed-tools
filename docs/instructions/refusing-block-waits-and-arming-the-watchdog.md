---
title: "Refusing block-waits, and keeping the watchdog armed for one"
kind: "instruction"
summary: "`sleep ≥60s` is refused with a job-based rewrite, `# pitime-safe` declares one, and the silence watchdog stays armed for a wait even under a longer deadline; heredoc file rewrites earn a note."
tags: [guard, sleep, waitfor, busybox_job, watchdog, skills]
created: "2026-11-26T19:04:30.597Z"
updated: "2026-11-26T19:04:30.597Z"
---
Block-waiting is now refused and the watchdog no longer disarms on the calls that most need it. Built from the 48 h log analysis (508 `sleep ≥100 s` calls, median 300 s, longest 3,304 s), commit `50ea83e`; gates 464 unit tests, 238/238 testbench over 25 scenarios.

```text
guard.ts    detectBlockingWait / waitVerdict   sleep >= 60 s → refused before running
            exempt: sleep N &, sleep 5, heredoc bodies, quotes, comments, # pitime-safe
            refusal cites the measurement and the rewrite (busybox_job + wait_for,
            waitfor -f PATH | -x CMD | -t host:port)
wrap.ts     idleSecondsFor({ …, looksLikeWait }) → -W stays armed for a wait
timing.ts   TIMEOUT/IDLE recovery: job rewrite, "raising a timeout buys time for a
            command that is progressing", "never wait with sleep"
guard.ts    heredoc that rewrites files → note pointing at edit / busybox_replace
skills      "never wait inside a call" + three instead-of rows (sleep, heredoc edit,
            block read → read/busybox_peek); the reference documents the wait guard
```

## What the logs justified, in one line each

508 blocking waits (median 5 min, p90 25 min) against 32 uses of `waitfor`; 639 heredoc file rewrites with one at 80 minutes; 3,700+ calls asking for deadlines above 120 s, every one of which ran with the watchdog disarmed (`asked=300|900|1800 → no -W`, verified by calling `idleSecondsFor`). The Esc events clustered on exactly those calls.

## Verification, and a trap worth remembering

Unit table (12 cases) plus a testbench scenario that drives the real `tool_call` hook: blocked `sleep 300; tail`, allowed `sleep 5` / `sleep 300 &` / `# pitime-safe`, and a 2 s-window proof that a *declared* `sleep 200` under a 600 s deadline is killed by the watchdog (`-W 2`, IDLE) in two seconds rather than 200. Fixtures that intentionally sleep past a deadline (the timeout/cancel scenarios' `sleep 31337`) now carry `# pitime-safe`.

The trap: `pi` on this machine now loads `npm:@rob-c/pi-managed-tools` (0.25.0), not the local path — so a fresh `pi` process runs the *published* code, and an end-to-end check of an unreleased change looks like the change did not work (the notice still said "raise `timeout`"). Check `jq -r '.packages[]' ~/.pi/agent/settings.json` before concluding anything from a fresh session; either switch the source back to the checkout or ship a release.
