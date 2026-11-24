---
title: "Performance levers, measured: token tax first, spawn overhead never"
kind: "decision"
summary: "Measured: stamps are 25.6% of bash-result bytes (compact stamps = the big win), spawn overhead 8ms (ignore), wall time >95% model. Ranked: compact stamps, json --set, advertise check, idle-timeout, benchmark token metrics."
tags: [performance, tokens, stamps, busybox, benchmark, examination]
created: "2026-11-24T02:15:35.432Z"
updated: "2026-11-24T02:15:35.432Z"
---
Measured on the treadmill transcripts (13 sessions, Nov 24) and live timing probes — performance in this setup is a *token and turn* problem, not an execution problem. The numbers first, then the ranked levers.

```text
measured (13 sessions):
  25.6% of bash-result bytes are stamp prefixes   ([00000.005868042 out] = 23 chars/line)
  ~8 ms wrapper overhead per call                  (200 wrapped calls 2.24s vs 0.65s raw)
  >95% of session wall time is model/provider      (23-162s sessions; commands sum to 1-3s)
  only failure class: provider crashes (5/13)      (machine load ~70; 0 hangs, 0 timeouts)
```

## Ranked levers, biggest first

**1. busybox: compact stamps — the 25.6% tax is the single biggest win.** The ns prefix pads seconds to five digits (`00000.`) and the fraction is always nine digits; a compact form — `[0.005868042 out]`, trailing zeros trimmed — reclaims roughly half the prefix cost with zero reasoning loss (arrival order is the line order; the model never needed alignment). Plugin side would loosen the `{6}|{9}` regex anchors to variable digits. Delta-encoding (offsets from the previous line) would halve it again but costs the model addition — not recommended.

**2. busybox: `json --set` — guarded JSON *writing*.** `json` is read-only today; every JSON edit in the transcripts was a hand-rolled multi-line python one-liner. A write mode with `replace`-grade guards (`-g PATH --set VALUE --sha256 HASH`, atomic temp+rename) collapses that class into one applet call — fewer tokens, fewer failure surfaces.

**3. plugin: advertise `check` (in the build today, zero skills coverage).** `busybox check -f cases.tsv` runs a table of test cases in one call; the verify-loops class (write files → run N separate checks → summarize) collapses to one command. No busybox change needed — it ships in 0.6.0 already.

**4. plugin: `-W --idle-timeout` adoption — low priority, honestly.** A distinct "killed for 90s of silence" state would beat a plain timeout for recovery reasoning, but 0 hangs occurred in 13 sessions; the 120s deadline never even fired. Do it opportunistically, not urgently.

**5. plugin: token metrics in `benchmark-pi.mjs`.** The 25.6% number came from ad-hoc python over transcripts; bake turns, result bytes and prefix bytes into the treadmill so future performance claims are one command, not a script.

## Explicitly not recommended

Shrinking the 48 KB default view (the cap almost never binds — the largest session's total results were 13 KB); result caching (side effects make it a correctness trap); adaptive auto-`brief` (a semantic surprise in exchange for a corner case); anything about the 8 ms spawn cost (a turn is 1000× that).
