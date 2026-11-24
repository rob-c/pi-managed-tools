---
title: "rtk is removed from the toolkit"
kind: "decision"
summary: "rtk is no longer installed or advertised: a proxy that rewrites output is the wrong default, and brief plus retained captures cover reduction without hiding bytes."
tags: [rtk, removal, skills, reduction]
created: "2026-11-23T01:14:28.814Z"
updated: "2026-11-23T01:14:28.814Z"
---
`rtk` was removed from `pi-managed-tools` on 2026-11-23. It is no longer downloaded, updated, installed or advertised; an existing `<agent dir>/bin/rtk` is left untouched, because a binary in the user's bin directory is theirs, not ours to delete.

```text
before                                   after
registry   24+1 tools, rtk refreshed     24 tools, rtk never touched
skills     "rtk first, then these"       "these over the system ones"; brief for long logs
state      installed.rtk = "1.2.1"       pruned on the next write
```

## Why

- **It is a preference, not a pinned binary.** Every other entry exists because its version matters. `rtk` proxies *other* tools and rewrites what they printed.
- **A proxy that hides content is the wrong default for an agent.** `rtk git diff` reduces a diff to `a.txt | 1 +`; a model that must edit or quote the change needs the bytes. The skills had grown a "verdict vs content" section purely to warn about this trap — the trap was the tool's design.
- **It duplicated a better mechanism.** Reduction now lives where the evidence survives: `busybox brief -d` collapses identical records (keeping a stack trace whole with `-R`), and `busybox_run` retains the full capture in an artifact.

## What had to change with it

- The always-on skill led with "rtk first"; without it the rule is *these binaries over the system ones*, then `brief` when a log is long.
- The `## rtk` section, the mutating-table row, the "do not pipe `gh pr diff` through rtk" note, and the README licence note (rtk-oss vs the BUSL-1.1 engine) all went.
- `rtk` is pruned from `<agent dir>/bin/.pi-managed-tools.json` on the next write; a recorded version for a tool the package no longer manages is wrong.
- A test fails if any skill mentions `rtk`, so the removal cannot silently regress.
