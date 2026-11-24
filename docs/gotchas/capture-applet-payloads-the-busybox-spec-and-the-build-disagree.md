---
title: "Capture applet payloads: the busybox spec and the build disagree"
kind: "gotcha"
summary: "Three applet payload details differ from the busybox design notes (next is an object, 0-match replace is INVALID_ARGUMENT with no message, batch continues past errors) — capture from the build, never code against the prose."
tags: [busybox, json, contract, testing]
created: "2026-11-22T13:41:59.758Z"
updated: "2026-11-22T13:41:59.758Z"
---
The busybox design notes (`AGENT-FEATURES.md` in busybox-static) and the shipped build disagree in three places, and each disagreement broke a wrapper here. Capture the payloads from the binary; do not implement against the prose.

```text
spec says                                  build does
peek  next=2841 (number)                   next={"from_byte":36}        -> continuation silently lost
replace 0 matches -> NOT_FOUND             INVALID_ARGUMENT, message ""  -> "no change" was invented
replace --request stops at first failure   continues unless STALE_INPUT/NOT_FOUND
run --format json always valid JSON        invalid when the view truncates (head+tail seam)
run spawn failure -> exit 1                exit_code 127, indistinguishable from a child
```

## The rule

Before writing or changing code that parses an applet's JSON, run the invocation once and read the bytes. `scripts/capture-busybox-contract.sh` prints every invocation this plugin depends on, with payloads and exit status, so a diff after an upgrade is mechanical; `BUSYBOX-CONTRACT.md` is the handoff document that records the result for the other repository, and a test fails if it stops naming a flag the wrapper uses.

## Why the seam bug mattered

`run` prints `stdout_view` as head + tail through two separate `json_write_str()` calls, so the payload contains `"…head…""…tail…"` and no parser accepts it. Anything that trusts the spec ("structured output is always valid") fails on exactly the case the feature exists for: a long output. Recover the scalars, read the view with `log`, and never re-run the child.
