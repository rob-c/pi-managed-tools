---
title: "cwd between calls: report it, never silently carry it"
kind: "decision"
summary: "pi's bash calls never shared a cwd (measured; no cwd parameter exists). Recommendation: have run report the guest's exit cwd for view-correctness, but never silently carry it between calls — opt-in only, if ever."
tags: [cwd, bash, pi, run, design, decision]
created: "2026-11-23T22:46:51.469Z"
updated: "2026-11-23T22:46:51.469Z"
---
pi's bash calls do **not** share a working directory: each call is a fresh `/bin/bash -c` started at the session cwd, and the tool schema has no `cwd` parameter (`command`, `timeout` only — pi `dist/core/tools/bash.js`). Measured twice: `cd /tmp` in one call, `pwd` in the next returns the session cwd.

The open question was whether `busybox run` should report the guest's exit cwd in its JSON so the plugin could carry directory state between calls. Decision: **report, don't carry.**

```text
report (recommended upstream ask):  run --format json gains "cwd": guest pwd at exit
  → view-correctness: after `cd build && make`, the model sees where ./report.txt landed
  → needs an fd-sidecar in the wrapper build; best-effort (exec/exit/SIGKILL skip it)
carry (rejected as default, maybe opt-in later):
  → wrapped / `command`-escaped / WRAP=off calls would diverge for identical text
  → pi's documented semantics stop being true; the taught guideline becomes a lie
  → the failure is silent: ./script.sh resolves somewhere pi's contract says it can't
order if carry is ever wanted: (a) cwd in run JSON, (b) PI_MANAGED_TOOLS_CWD=carry
opt-in, (c) flip the guideline — never as a silent default
```

## Why carrying cwd is the wrong default

The wrapper's contract is transparency ("the child's exit status, cwd and shell are unchanged"). Carrying cwd makes identical command text behave differently depending on whether the wrapper is active — the worst kind of environment for a model debugging a surprise, and exactly the class of hidden state the guard/notes work exists to eliminate. The models' existing idiom (`cd <dir> && …` in every call, seen throughout the benchmark transcripts) is correct under pi's real semantics; the newly added guideline states the fact every turn.

## What shipped instead

`resultNotes` now warns when a call starts with a top-level `cd`: "affects this call only; the next bash call starts back at the session cwd — write files where a later call can find them." First line only, so a `cd` inside a heredoc body or a nested `sh -c` string does not warn. Tests in `tests/guard.test.ts` (13 pass).
