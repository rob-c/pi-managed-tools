---
title: "Pi-Time: the name for conveying time to the model"
kind: "decision"
summary: "Name the timestamping \"Pi-Time\": three facts a plain capture lacks — which stream, when, and how long is too long — each backed by the 15/15-vs-5/15 probe or the deadline work."
tags: [pi-time, timeline, naming, timestamps, timeout]
created: "2026-11-23T14:56:47.639Z"
updated: "2026-11-23T14:56:47.639Z"
---
The wrapper's timestamping has a name now: **Pi-Time** — the plugin's term for conveying the concept of time itself to the model, which a plain text capture of an execution does not carry. Three facts, one per absence that had made a hosted LLM misread a run: **which stream** (`out`/`err` tags), **when** (microsecond offsets plus the `timing:` digest), and **how long is too long** (the 120s default deadline and the `TIMEOUT` notice). The name lives in the README heading, a one-line definition in the always-on skill, and the 0.22.0 CHANGELOG intro.

```text
Pi-Time = three facts a plain capture cannot carry
  1. WHICH STREAM   [   0.066632 err] FAILED test_x   ← out/err tag per line
  2. WHEN           [   2.310004 out] phase2 done     ← µs offsets + timing: digest
  3. TOO LONG       TIMEOUT — not a failure of the command
                    ← default deadline, named kill state, busybox log <R> for the capture
measured: timeline arm 15/15 facts, plain capture 5/15 (and the plain arm inverts order)
```

## Why a name, and why this framing

"Timestamps on output" undersells it: the measured value is not the prefixes, it is that ordering, duration, stream identity and deadline-ness become *readable facts in the prompt* instead of "undetermined — no timestamps". The paired probe (`npm run measure:timing`) backs each leg: the timeline arm answered 15/15 known facts about an execution, the plain capture 5/15 — and the plain arm was *wrong*, not vague, reporting the inverted order because block buffering put stdout after stderr. Stability for hosted-LLM coding comes from the model never having to guess about an execution.

## Where the wording lives

- README `### Pi-Time: every bash call is a timeline` — concept first, mechanism second (`busybox run --timestamps --pty-split`), then the human-visible rendering, the deadline leg, and the escapes.
- README `## Does Pi-Time help the model?` — the probe section, unchanged content, retitled to match the name.
- `skills/managed-tools/SKILL.md` — one sentence under "Every command comes back as a timeline": stream, offset, deadline, because a plain capture cannot say which stream a line came from, when it arrived, or how long is too long.
- CHANGELOG `[0.22.0]` — the deadline release is framed as completing the third fact of Pi-Time.
