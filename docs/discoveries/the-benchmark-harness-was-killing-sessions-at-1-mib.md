---
title: "The benchmark harness was killing its own sessions at 1 MiB"
kind: "discovery"
summary: "benchmark-pi.mjs buffered each pi session through spawnSync's default 1 MiB pipe: every session whose event stream passed that was killed mid-turn (ENOBUFS, status 143 or 1, no agent_end) and scored as a provider crash; 8 of 8 kept transcripts over 1 MiB, 7 of them with finished work on disk."
tags: [benchmark, treadmill, spawnSync, maxBuffer, ENOBUFS, correction]
created: "2026-11-24T14:30:00.000Z"
updated: "2026-11-24T14:30:00.000Z"
---
The "provider crashes" in the treadmill notes were the benchmark script. `spawnSync("pi", …, { encoding: "utf-8" })` with no `maxBuffer` means node's default, 1 MiB; when a session's `--mode json` stream passes it, node kills the child (`error.code === "ENOBUFS"`) and returns what it had. The script never looked at `result.error`, so it reported "pi itself failed (status 143)".

## The evidence

```text
kept transcripts before the fix (11 runs, 32 sessions)
  over 1,048,576 bytes        8    with agent_end: 0    stop 136 … 65,536 bytes past the limit
  at or under                24    with agent_end: 23   (the one without is a different failure)

by task        sessions  over 1 MiB
  site-gallery     5         4
  site-plot        5         3
  site-serve       9         1
  fit-exp/-poly   10         0
  site-landing     4         0

the 8 killed sessions, graded now from their kept work directories
  work on disk passes the task's own check   7
  incomplete (styles.css not yet written)    1
```

Reproduced with a stand-in that prints N bytes of JSON events and then `agent_end`: 1,048,000 bytes → status 0, whole; 1,060,000 → `ENOBUFS`, no `agent_end`; 3,000,000 → `ENOBUFS`, status 1, capture stops at 1,060,488. The two exit statuses in the notes are both this: 143 when pi's SIGTERM handler ran, 1 when it died writing to the closed pipe (with "Error" on stderr).

Why those tasks: a `message_update` event carries the whole message so far, and one `turn_end` carries the history — single lines of 300 KB. A chatty session reaches 1 MiB in a dozen turns.

## The fix

`runSession` in `scripts/benchmark-pi.mjs` opens the transcript file and hands pi the descriptor (`stdio: ["pipe", out, err]`): no buffer of ours, no limit, and a transcript that can be read while the session runs. `describeFailure` says who ended a session — the harness (`ETIMEDOUT`) or pi.

## What changed for a session, measured

```text
below the limit, old spawn vs runSession (0 B … 1 MiB − 4 KB)   bytes, status, stderr identical (sha256)
3 MiB, 16 MiB, single events of 400 KB                          whole, status 0, ends with agent_end
what the session sees                                           same argv, cwd, environment; stdin an empty
                                                                pipe at EOF; no stream a terminal — only
                                                                stdout/stderr are files instead of pipes
the real pi binary, no model behind it, 3 rounds each way       same status, same output, ~250 ms both
```

And one standard run after the fix (6 tasks × 2, deepseek-4.1-flash): **8/12 passed, 12/12 reached `agent_end`**. Four sessions passed 1 MiB — `site-plot` 4.8 MB twice, `site-gallery` 6.0 MB twice — and all four finished and were graded on their work (one passed; three failed on stream merges that ran or on the task's check). Before, those four would have been four "crashes".

So the earlier "6/12" and "8/13" are not comparable with anything after: their failures were a mix of real ones and the harness's own. What stands from those notes is what was counted per command — merges attempted, blocked and executed, escapes — in the sessions that did finish.

## Traps

1. **`spawnSync` reports a buffer overflow as a normal-looking result.** `status` is set, `stdout` is a truncated string, and only `error.code` says `ENOBUFS`. Read `result.error` before `result.status`.
2. **With pipes, `spawnSync`'s `timeout` is not a deadline** if a grandchild keeps the pipe open; with files it is.
3. **A transcript that ends mid-line just past a power of two is a capture limit**, not a crash.
