---
title: "48h of logs: the model waits by blocking, and the watchdog is off exactly then"
kind: "discovery"
summary: "48h of logs: 508 `sleep ≥100s` polls (median 300s, max 3304s) and 639 python heredoc writes, with the idle watchdog disarmed on every call that asked for a long deadline — block-waiting, not the tools, is what humans Esc."
tags: [logs, esc, sleep, waitfor, busybox_job, watchdog, skills]
created: "2026-11-26T18:13:23.673Z"
updated: "2026-11-26T18:13:23.673Z"
---
Forty-eight hours of pi session logs on this machine (8 sessions, 18,851 tool calls) show the Esc events and the timeouts share one cause: **the model waits by blocking**. The tooling to wait properly exists and is barely used, and the silence watchdog is disarmed exactly on the calls where it would help.

```text
bash calls                16,882   (89.6% of all tool calls)
busybox_run / peek / replace  6 / 3 / 2      ← the flagship tools, effectively unused
busybox_job                 280     busybox_job is adopted; waitfor in commands: 32

`sleep >=100 s` polls        508     median 300 s, p90 1501 s, max 3304 s, 259 over 5 min
python heredoc file writes   639     median 1.5 s, p90 65 s, 18 over 5 min, max 4808 s
requested timeouts     900s x939  300s x788  600s x678  1800s x521
aborted turns 34 · Esc on a bash call 17 · provider `stopReason:error` 98
```

## The mechanism, verified rather than inferred

`idleSecondsFor` disarms the watchdog whenever the caller asked for a deadline longer than the window, on any busybox build without the upstream `idle-cpu` feature — and this build (`busybox --caps` → no `idle-cpu`) has none. Measured: `asked=undefined → -W 120`, `asked=120 → -W 120`, `asked=300/900/1800 → no -W`. So the 508 sleep-polls and the 900-1800 s calls ran with no silence protection, which is why a `sleep 1500` could block for 17 minutes and a heredoc edit for 80.

## What tooling could have prevented

1. **A wait that cannot be misused.** The model's idiom is `sleep 300; tail -2 log`. `busybox_job` + `wait_for`, and `waitfor -x CMD` / `-f PATH`, do the same job without blocking. A guard that refuses `sleep N` for N ≥ 60 with that rewrite is the highest-value change available today, and the merge guard already proves the pattern works.
2. **The watchdog must survive a raised deadline.** Until the `idle-cpu` build ships, arm `-W` anyway when the command text is a wait (`^\s*sleep`, `sleep ≥60` anywhere) — that is not silent work, it is waiting, and killing it is correct.
3. **`docs_record` should validate before submitting.** 44 rejections ("over 1200 characters", "requirement is empty", "evidence names nothing a stranger could check") each cost a turn; the constraints belong in the tool description, not in the error.
4. **File writes are not a python problem.** 639 `python3 - <<'PY' … open(…,'w')` calls where `edit` (median 1.5 s) or `busybox_replace` (atomic, version-guarded) would do — one of them hung for 80 minutes.

## Skill wording that follows from the numbers

- "Genuinely long work? Raise `timeout` … or background it and poll with `waitfor`" reads as *raise the timeout first*. Replace with a ban: never wait inside a bash call; start it with `busybox_job`, wait for a line, or `waitfor -x`. Raising a deadline cannot make a hang finish — say that in the TIMEOUT and IDLE notices too.
- Give the instead-of table three rows the data supports: `sleep 300; tail log` → `busybox_job` + `wait_for`; `python3 - <<'PY' … open(…,'w')` → `edit`/`busybox_replace`; `cat`/`sed -n` for reading → `read`/`busybox_peek` (66 `read` calls against 16.8 k bash calls says the model reads through bash).
- Name the posting tools where they pay: `busybox_run` when output may need re-reading (`run_id`, `match`, `stream`), `busybox_peek` when the file's version matters for a later guarded edit.
