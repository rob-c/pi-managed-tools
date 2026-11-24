---
title: "Never 2>&1 — it defeats Pi-Time"
kind: "rule"
summary: "Never use 2>&1: the merge happens inside the child before the wrapper tags anything, so stderr loses its [err] identity. The skills teach it, the description carries it, a test enforces it."
tags: [pi-time, 2-1, streams, skills, timeline]
created: "2026-11-23T16:26:09.431Z"
updated: "2026-11-23T16:26:09.431Z"
---
The skills now forbid `2>&1` outright, because it defeats Pi-Time: the merge happens inside the child before the wrapper sees a single byte, so every line arrives on stdout tagged `[out]` and the `err` identity of a warning is gone. Verified live in a wrapped call: `echo to-out; echo to-err >&2` gives the second line `[   0.009564 err]`; the same command with `2>&1` gives both lines `[   0.014104 out]` — the stderr line is indistinguishable from program output.

```text
without merge:  [0.009530 out] to-out    [0.009564 err] to-err   ← stream identity kept
with 2>&1:       [0.014104 out] to-out    [0.014104 out] to-err  ← err tag lost, Pi-Time defeated
```

## Where the rule lives

- **Always-on skill description** (front matter, 1007/1024 chars): "Never `2>&1` — it merges the streams before the timeline can tag them." The rule is always in context, not only after the model opens the body.
- **Always-on skill body**, in the Pi-Time bullet list: never `2>&1` (nor `>&2 2>&1`, `|&`, `2>&1 |`); the streams are captured separately already — keep them separate and read the tags; one stream of a past run is `busybox log <R> --stream stderr`.
- **Reference skill**, in the `run` section: the mechanism (fd 2 points at stdout before the wrapper sees bytes), plus the distinction that `echo err >&2` alone is fine — writing to stderr *demonstrates* the `err` tag; it is the merge that destroys the fact.
- **README**, in Pi-Time's "which stream" bullet.

## Guard

`tests/skills.test.ts` — "the skills forbid 2>&1 and never demonstrate it": the always-on description and both skill bodies must teach the rule, and no fenced block in any of the three skills may contain `2>&1` or `|&`. Writing to stderr (`>&2`) is explicitly allowed and still demonstrated, because those examples exist to show the tag.
