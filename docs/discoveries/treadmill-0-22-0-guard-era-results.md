---
title: "Treadmill results: the guard era caught the reflex, and the model rewrote"
kind: "discovery"
summary: "13-session treadmill of the 0.22.0 plugin: zero executed tail merges (one blocked, rewritten, recovered), zero escapes, waitfor reached for, all fits accurate; remaining failures are provider crashes at machine load ~70, not commands."
tags: [treadmill, benchmark, guard, assessment, pi-time]
created: "2026-11-24T02:11:35.105Z"
updated: "2026-11-24T02:11:35.105Z"
---
> **Correction, 2026-11-24.** The "provider crashes" below were not the provider. The benchmark script buffered each session through a 1 MiB pipe and killed any session whose event stream passed it (`ENOBUFS`, then status 143 or 1, no `agent_end`); every kept transcript over 1,048,576 bytes ended that way. See [the harness was killing its own sessions](the-benchmark-harness-was-killing-sessions-at-1-mib.md). The merge and escape counts stand; the pass rates and the "pi crashed" row do not.

Treadmill assessment of the 0.22.0 plugin (guard + ns stamps + run metadata + taught replacements), 13 fresh pi sessions over the six benchmark tasks. The install is verified-current by construction: live pi loads this repo directly (`~/.pi/agent/settings.json` packages includes `../../src/pi-managed-tools`), and every treadmill session booted the current source — the guard block in the transcript proves which code ran.

```text
                         Nov 23 (pre-guard)   Nov 24 (this run)
sessions                 12                   13 (two invocations)
task passed (machine)    6/12                 8/13
failures: pi crashed     4 (provider)         5 (provider: status 1 / 143 SIGTERM)
failures: command/plug-n 2 (merge lies ran)   0
2>&1 attempts            6 across 4 runs      3 total
  …tail-reflex, executed   all 6              0
  …tail-reflex, blocked     —                 1 → model rewrote and recovered
  …mid-script, executed      —                 2 (the guard's by-design out-of-scope zone)
`command` escapes        0 (after rewording)  0
waitfor used             0                    1 (serve task, first time ever)
timeouts / hangs          0                   0
```

## The one event that proves the whole chain

`ls -la && echo "---" && node --version 2>&1 | head -1` — a merge at the tail of an `&&` chain, the exact reflex zone. The guard refused it before running; the model's next call was `ls -la; echo "---node---"; node --version; echo "---which---"; which node deno bun 2>/dev/null; true` — no merge, streams separate, work continued. Block → guidance → rewrite → recovery, in the wild. (The model even added `; true`, the failure-mask idiom the result notes flag — the habits are real, the guard catches the ones that lie about streams.)

## The honest confounder

The machine ran at load ~70 both days; five sessions died mid-turn from the provider (status 1/143, no `agent_end`), same as four on Nov 23. So "8/13 vs 6/12 passed" is direction, not effect size — the clean comparison is the failure *kinds*: merge-lie failures went from 2 to 0, and every remaining failure is the environment, not the plugin. All four data fits were machine-graded accurate (parameters within tolerance), the serve task backgrounded and `waitfor`-polled its server, and no session ever escaped the wrapper.

## Benchmark script notes

`benchmark-pi.mjs` now scores the guard era: `merge attempts: N (blocked: B, ran: R)` per run, hard-fail only on merges that executed, and a recovery check (a later wrapped exit-0 call after a block). A first draft crashed the run at session 11 by referencing `pass` before initialization inside the per-run loop — debug prints that borrow loop state belong after the state exists.
