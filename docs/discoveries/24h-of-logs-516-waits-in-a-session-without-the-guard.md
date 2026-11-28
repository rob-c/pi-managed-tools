---
title: "24h of logs: 516 long waits in a session without the guard, 84% over-refusal where it was"
kind: "discovery"
summary: "24h: 516 `sleep ≥60s` calls in a session with zero wait refusals, and 46 of 55 refusals were commands today's rule allows — ship the release, signal stale sessions, make an Esc teach the model."
tags: [logs, esc, deployment, guard, staleness, network-hang]
created: "2026-11-28T03:26:44.259Z"
updated: "2026-11-28T03:26:44.259Z"
---
Twenty-four hours of logs (4 sessions, 17,881 tool calls, 24 aborted turns, 13 Esc'd calls) confirm the deployment story with hard numbers: the session that waited most ran **516 `sleep ≥60 s` calls with zero wait refusals and none of the new guidance**, while 46 of the 55 guard refusals that did happen would be **allowed by today's rule**.

```text
sleep >= 60 s calls        516  (xrdroot, 0 wait refusals, no new recovery text → pre-0.26 code)
                             46 (pi-managed-tools, 10 refusals → dev code, guard active)
guard refusals              55  of which 46 (84%) the current rule allows:
                                $(cat /tmp/x) captures, `... 2>&1 | tail -40`, heredocs
Esc'd calls                 13  sleeps 1057/929/569/192 s, `gh release list` 2160 s,
                                heredoc edits 14/21/68 s, `claude --help` 2 s
errors        43 handoff_check + 27 docs_record rejections (70 turns), 13 bash TIMEOUT,
                                3 edit-overlap ("edits[0] and edits[1] overlap")
```

## What the Esc events say about tooling

The four long Esc'd calls are all waits or network hangs, and every one ran in a session without the guard: `sleep 1500; …`, `sleep 1700; …`, `sleep 900`, `sleep 870` — plus `gh release list` blocking for **36 minutes** on the network. The wait guard refuses the first four outright; the fifth needs the *watchdog* armed (a network CLI that prints nothing for 36 minutes is a hang, not work), which 0.26 now does for waits and which `timeout 60 gh …` in a skill line would cover for everything else.

**Over-refusal was also real**: 46 of 55 refusals were commands the current rule allows — `R=$(cat /tmp/r111.txt); cd $R/main && …` (a capture), `… 2>&1 | tail -40` (a search pipeline), heredoc bodies. Each cost a turn and a rewrite in a session that had the older guard, which is why the deployment lag matters twice: the fix is missing where it is needed and the old rule is annoying where it is present.

## The three actions this window supports, in value order

1. **Ship the release.** 516 waits in one session happen only because 0.26 is unreviewed and unpublished; no wording or guard can reach a session that loaded 0.25.0.
2. **Tell a session its code is stale.** Stat the plugin's own `src/*.ts` mtimes at load and, when they change, append one line to a result: "plugin source changed since this session loaded; `/reload` applies it". Cheapest possible cure for the entire class.
3. **Make an Esc teach the model.** An aborted call currently gets no note at all, so the model repeats the shape; say "stopped by the human after N s — a wait needs `busybox_job`/`waitfor`, a long build needs narrowing", and escalate on the second abort in a session.

Gate rejections remain the single largest countable waste (70 turns here), and the fix is mechanical repair in the message rather than new prose: "summary is 268 chars, cut to ≤240: '<suggested>'".
