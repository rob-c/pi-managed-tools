---
title: "Proving which code a local install runs — and releasing into a published section"
kind: "instruction"
summary: "Verify a local-path install with `managed_tools status`'s \"this build:\" line when the change isn't in the prompt, and move a fix a concurrent session wrote into a published changelog section into its own patch release."
tags: [liveness, managed-tools-status, release, changelog, local-path]
created: "2026-11-24T16:33:19.908Z"
updated: "2026-11-24T16:33:19.908Z"
---
When a change is not visible in the system prompt, "which code is my local-path install running?" is answered by `managed_tools status`: its `this build:` line is composed from the live build probe plus current source, so wording that exists only in a given commit is proof. Used to verify 0.24.1.

```text
pi --no-session --mode json -p "Call the managed_tools tool once with action 'status'
   (check_latest false) and then quote its first three lines verbatim."  > out.jsonl
rg -o 'this build:[^"\\]{0,140}' out.jsonl
→ this build: ns stamps, silence watchdog (output only: off when a call asks for a
  longer deadline), log queries; buffering switched off for Python, Ruby
```

That sentence was added in `250c6d4` (0.24.1); in 0.24.0 the same line said only "silence watchdog". It also proves the *fix* is live on this machine: the installed busybox (0.6.0) has no `idle-cpu` feature, so the plugin now disarms the watchdog whenever a call asks for a deadline longer than the window — exactly the behaviour the release describes.

## Why the prompt markers were not enough

The 0.24.0 liveness check used a string from a tool description (`checked together as a dry run`, from `busybox_replace`'s description) because that release changed prompt text. 0.24.1 changes *when the watchdog arms*, and the only new prompt sentence (`silence watchdog (output only: …)`) is emitted in the status output, not the environment section — a plain `pi -p "Reply ok"` had zero hits for "silence watchdog". Check what the commit actually changes before choosing a marker: prompt text, tool description, or status output are three different surfaces.

## Releasing a fix that a concurrent session wrote into a published section

The 0.24.1 work (measured: a loop using 2961 ms of CPU in 3038 ms killed as idle) was written by another session as a bullet inside the **already-published** `## [0.24.0]` section. A published version's entry is immutable, so the bullet was moved verbatim into a fresh `## [0.24.1]` heading — patch bump, because it fixes a defect and changes no interface. Gate the tree first (458 tests, 220/220 testbench), then commit immediately: the other session's files were last written four minutes before the gates and did not change during them, which is what makes committing their snapshot safe rather than reckless.
