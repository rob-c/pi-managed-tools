---
title: "Adversarial review: what pays, what doesn't, and the control experiment nobody ran"
kind: "decision"
summary: "Measured adversarial review: pty and binary pinning pay; tokens amplified 45-543%, isatty changes output shape, the guard has false positives and a sh -c bypass, and the value evidence is n=3 with no control arm."
tags: [review, adversarial, tradeoffs, guard, tokens, isatty, evidence]
created: "2026-11-24T17:07:08.624Z"
updated: "2026-11-24T17:07:08.624Z"
---
An adversarial pass over the plugin, measured rather than argued, on 2026-11-24 (0.24.1, source at `250c6d4`). Verdict: **net positive, over-scoped, and weaker in evidence than its own README implies** — the wins are real but concentrated in a few features, and the guard is the weakest claim it makes.

```text
measured costs                          measured wins
  token amplification, short lines  +543%   pty line-buffering: real    0.009 / 1.010 / 2.012 s
  token amplification, 40-char lines +45%    intervals (perl, no -u)     vs one block at exit
  per-line prefix                    8-19 B  stream tags kept: [err] vs [out] per line
  spawn overhead                     ~8 ms   artifacts + log retrieval after the fact
  isatty(true) drift  ls → tab-separated columns; rg → line numbers added
```

## What pays for itself

Pinning and updating the binaries pi never shipped (it downloads only `fd` and `rg`, only when missing, forever) is the least glamorous and most defensible feature. The pty is the second: a program that block-buffers on a pipe reports its three lines at one instant, and on the pty it reports them 1 s apart — verified again here rather than trusted. Honest timeout/IDLE notices and retrievable artifacts are the third: a killed command still leaves a complete capture, and the notice names the kill rather than the exit code.

## What does not

**Token amplification.** The wrapper is a multiplier on the model's input: 200 one-word lines go from 692 to 4,452 bytes (+543%) raw, +45% at 40-character lines, and compaction (`[= out]` for a repeated offset) does not rescue the pathological case because the prefix is still ~8 bytes on a 3-byte line. Across real sessions it measured 25.6% of bash-result bytes — real, and it buys ordering that line order mostly already gives.

**`isatty` is not free.** A pty makes tools take their terminal path: `ls` prints tab-separated columns instead of one per line, `rg` adds line numbers, and anything that keys on `isatty` behaves differently from what a pipe would have produced. Colours stayed clean (NO_COLOR/TERM=dumb), but output *shape* changed, which is exactly the sort of silent difference that breaks a model's parsing assumptions.

**The guard is the weakest claim.** `detectTailMerge` blocks `make 2>&1 | tee build.log`, `pytest -q 2>&1 | grep -E "passed|failed"` and `state=$(git status 2>&1)` — the last is a capture whose output never becomes a view, so the stated reason ("loses the [err] tag") does not apply. And it is trivially bypassed: the same merge inside `busybox sh -c '…'` is allowed by design, so a model that wants to merge learns to wrap the command, and a model that does not care is merely slowed. It enforces a style, not a fact.

**Reliability record.** Forty reproduced defects were found in one pass *after* multiple releases shipped, 11 recorded gotchas are about the plugin's own failures, and a wrong busybox install once SIGKILLed every command in a live session (macOS needed `codesign -f -s -`). Four upstream defects the plugin depends on are still open in `BUSYBOX-CONTRACT.md`, and that file contradicts itself: `unzip -d DIR` appears as both an open defect and a fixed one.

**Evidence quality.** The headline 15/15-vs-5/15 figure is n=3, one model, one prompt shape, and the comparison attributes several independent changes (pty, unbuffered env, tags, stamps) to one idea called Pi-Time. The treadmill comparison was confounded by provider crashes that were later found to be the benchmark's own 1 MiB buffer. A fair control — pi plus pty and unbuffered env, no timestamps — has never been run.

## What I would cut or change

1. **Make the guard advisory, or scope it to output that is actually read as a view** — stop refusing `$(… 2>&1)` and `| tee`, and stop implying it enforces discipline while `sh -c` walks around it.
2. **Make stamps a verbosity, not the default.** Tags cost 5 bytes a line; offsets cost 8-19 and matter only for interleaving and silences. Default `normal` could be tags-only, with offsets one switch away.
3. **Upstream the pty and the timeline to pi**, and keep this package for what pi will not do soon: pinning 24 bespoke binary release schemes. The strategic risk is that pi grows a pty and a bash timeline, at which point most of this is a wrapper around a wrapper.
4. **Run the control experiment.** 20+ tasks, two models, graded by machine-checked outcome, four arms: pi alone / pi + pty + unbuffered / pi + timeline / pi + timeline + guard. Until then, treat the value claim as plausible, not established.
5. **Fix the contract document** so an open defect and its fix cannot both sit in it.
