---
title: "The timeline changes answers, not just formatting: 15/15 vs 5/15"
kind: "discovery"
summary: "Paired probe: the timeline arm answered 15/15 known facts, the plain capture 5/15 — and the plain arm reported the wrong order because block-buffered stdout only appears at exit."
tags: [timeline, measurement, buffering, prompt]
created: "2026-11-23T10:50:03.257Z"
updated: "2026-11-23T10:50:03.257Z"
---
Yes, measurably — and not only as decoration. Over 3 paired runs of one command with five questions whose answers are known, the wrapped arm answered **15/15** facts and the plain arm **5/15**. The plain arm's failures were not hedges about precision: on the one question that mattered most it reported the **wrong order**, confidently, because a block-buffered program's stdout is not visible until exit.

```text
prompt: one bash call + five questions (same prompt both arms, same model, alternating order)
command: python3 timing_probe.py   # prints @0s, stderr @2s, prints @8s

                     wrapped (timeline)      plain capture
order                3/3                    0/3   <- says "before", truth is "after"
which stream         3/3                    3/3   <- guessed stderr for a "deprecated:" line
span first→last      3/3                    0/3
longest silence      3/3                    1/3
streamed or flushed  3/3                    1/3
total                15/15                  5/15
bash calls           1,1,1                  1,1,1   <- no extra turns, only worse answers
```

## Why the plain arm is wrong rather than vague

Its bash result was `deprecated: old flag`, `phase1 start`, `phase2 done` — the stderr line first, because stdout sat in an 8 KB buffer until exit and only stderr was unbuffered. The true order is the reverse. A reader with no offsets has no way to notice, so it repeats the artefact. Wrapped, the same run reads `[0.00 out] phase1 start`, `[2.00 err] deprecated…`, `[8.00 out] phase2 done`, and the answer follows the facts.

Its timing questions came back as explicit "undetermined — no timestamps in the captured output", which is the honest failure: pi's plain capture carries neither offsets nor stream tags.

## Two caveats worth keeping

- **n=3, one model, one prompt shape.** This shows the mechanism and its direction, not effect sizes for other tasks. The script is `scripts/measure-timing-value.mjs` (`npm run measure:timing`, `-- --runs N --keep`), so re-running it is cheap when the question changes.
- **The harness must not inherit what it measures.** The first attempt ran from inside a wrapped bash call, which exported `PYTHONUNBUFFERED=1` into the probe child; the "plain" arm was then unbuffered too and showed the true order *by accident*, scoring 1/5. The script now deletes the wrapper's variables (`PYTHONUNBUFFERED`, `NO_COLOR`, `RUBYOPT`, `MAVEN_ARGS`, …) before spawning. Note also that the wrapped arm's "streamed" answer is true because the wrapper *unbuffers the child* — the env changes reality, not just the report.
