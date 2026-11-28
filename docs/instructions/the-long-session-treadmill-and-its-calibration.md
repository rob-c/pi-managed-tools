---
title: "The long-session treadmill: what it measures, and why volume is not difficulty"
kind: "instruction"
summary: "`npm run treadmill` runs a many-turn session with and without the package and reports the curve, stuck turns, repeats and kills; its selftest proves the fixture, and calibration showed volume is not difficulty."
tags: [treadmill, long-sessions, small-models, benchmark, selftest, cheating]
created: "2026-11-28T19:03:18.349Z"
updated: "2026-11-28T19:03:18.349Z"
---
`npm run treadmill` (`scripts/treadmill-long.mjs`) is the long-session harness: the same many-turn development session twice — package installed as a local path vs no package at all — reporting the *shape* of the session instead of one score. `--selftest` proves the fixture with no model in the loop.

```text
fixture        10 specs × 3 edge cases = 30 checks (--repeats N multiplies the table)
               stdlib only: `python3 check.py` prints passed=N/M, no pytest needed
scoring        a PRIVATE grader written per measurement (.treadmill_grader.py), so only
               work.py can move the score; a changed check.py is reported as `tampered`
per turn       one `pi --mode json -p` then `-c` to continue the same session
metrics        progress curve after each turn · stuck turns · commands retried after the
               same text already failed · refusals · deadline/silence kills · tool errors ·
               result bytes · tool calls
selftest       stubs 0/30 · reference implementation 30/30 · tampering detected
```

## Two calibration findings

**The grader was cheatable.** The first version scored with the fixture's own `check.py`; a control run then scored 10/10 by *editing the checker* while `work.py` stayed broken. Every score is now measured with the treadmill's own copy, and tampering is its own column.

**Volume is not difficulty.** `glm-5.3-flash` solved 30 checks in one turn, and 90 checks (`--repeats 3`) in **four tool calls** — it wrote one file of ninety copy-paste-able functions and verified it. Repeating specs adds tokens, not turns. A curve needs either a genuinely weaker model (none is available here: deepseek-4.1-flash, glm-5.3-flash, muse-spark-open are all capable) or work that is *sequential* — each stage unachievable without the previous one. A run that finishes in one turn says so plainly rather than inventing a curve.

## Two bugs found while building it

`from work import *` was missing, so every case raised `NameError` and the reference scored 0/10 — the selftest caught it before any model ran. And the total-check count was read from `CASES.length` (10 functions) when the fixture held 30 checks; hence the explicit `CHECKS`/`TABLE` split.
