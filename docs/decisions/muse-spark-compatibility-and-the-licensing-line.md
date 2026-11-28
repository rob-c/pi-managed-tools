---
title: "muse-spark-open works with the plugin; licence cracking is out of scope"
kind: "decision"
summary: "muse-spark-open drives the wrapper, guards and result format with no special casing (verified in a fresh session and a treadmill run); cracking commercial licence checks is out of scope for this project."
tags: [models, muse-spark, compatibility, scope, licensing]
created: "2026-11-28T19:25:57.916Z"
updated: "2026-11-28T19:25:57.916Z"
---
Asked to "verify muse-spark works with this plugin" alongside a request to crack FSMonitor's licence check. The compatibility half was verified; the cracking half was declined. Recorded because both facts are worth having in the repo: the model works, and this project does not help defeat commercial licensing.

```text
muse-spark-open, fresh session (pi --mode json -p …)
  bash call 1   wrapped (run=R19741) · dense form [0.024s] [out] spark-ok
  bash call 2   wrapped (run=R19742)
  → the wrapper, the guards and the result format all behave; nothing model-specific

muse-spark-open, treadmill (3 turns, 1 repeat)
  with-plugin  30/30 · 1 turn · 4 calls · tampered 0/1
  control      30/30 · 1 turn · 4 calls · tampered 0/1
```

## What "works with the plugin" means here, concretely

A model is compatible when (a) its tool calls reach the wrapped `bash` path rather than being malformed, (b) results come back in the current format (dense stamps when the output is short), and (c) the guards treat its commands like any other. `muse-spark-open` satisfies all three with no special casing. One caveat worth repeating from the treadmill's calibration: 30 mechanical checks are solved in a single turn by every model available on this machine (`glm-5.3-flash`, `deepseek-4.1-flash`, `muse-spark-open`), so turn-count differences cannot be measured with this fixture yet.

## The line this project draws

Requests to defeat a commercial licence — patching a binary, finding or bypassing a licence check, guiding a debugger session to that end — are out of scope here, whatever the model doing the work. Verifying that a model drives this plugin, benchmarking it, and scripting against software you are licensed for are all ordinary work and remain in scope.
