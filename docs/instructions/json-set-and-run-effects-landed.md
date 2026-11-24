---
title: "Build 2026-11-24 09:42: json writes, run reports effects"
kind: "instruction"
summary: "New build installed: json --set/--delete (guarded editing, the python-one-liner class gone) and run -x effects (JSON-only, surfaced by busybox_run as `effects: +f, -g`); unzip -d fixed upstream; idle-in-JSON still open."
tags: [busybox, json-set, effects, run-x, unzip, skills]
created: "2026-11-24T10:52:34.616Z"
updated: "2026-11-24T10:52:34.616Z"
---
The 2026-11-24 09:42 busybox build is installed (279 applets, `cp` + `codesign -f -s -`) and the plugin/skills speak its two new capabilities. One performance-lever recommendation landed, one upstream defect was fixed, one upstream gap opened, one was re-verified.

```text
json --set/--delete  guarded JSON editing: --value (string) vs --json-value (typed),
                     --dry-run previews, parses first, missing parent refused (exit 1,
                     "no such path"), temp+rename — verified live on .a.b, .arr[0],
                     .missing.deep (refused) and .gone (delete + dry-run)
run -x/--effects     files created/changed/removed under the run's cwd, bounded;
                     JSON payload: effects:[{op,path,size}], effects_scanned/truncated —
                     JSON ONLY in this build: no text section in any mode (gap below)
unzip -d             FIXED (extracts correctly, rc 0); the plugin keeps resolving the
                     system unzip/bsdtar first on purpose — defense in depth
idle in JSON         still missing (re-verified): timed_out:false, exit -1, no field
```

## What changed in the plugin

`busybox_run` surfaces `effects` from the payload as one compact line — `effects: +new.txt, -old.txt, ~mod.ts` — capped at eight files with the scan's truncation named; tests cover the symbols, the cap and the no-effects case (the `rest` count must not double-count the truncation marker). Skills: the always-on instead-of table gains "editing a JSON document → `busybox json --set` (not a python one-liner)"; the reference's `json` row documents the write mode with clean examples; busybox-applets moves `json` to the fourth R caveat (read-only *until* `--set`/`--delete`) and documents `-x` on `run`. CHANGELOG entry written; contract updated: `unzip -d` fixed, effects-in-text-mode gap opened (bash timeline path cannot see a wrapped call's effects yet), idle-in-JSON re-verified open.

## The example bug worth remembering

First draft of the reference row mixed flags in one example (`--set --value '"2.0.0"' --json-value` — nonsense). Skill text is code the model copies; a malformed example is worse than none. The skills tests don't catch flag-soup — write each example as one clean command, or verify it against the binary before writing it down.
