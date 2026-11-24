---
title: "busybox run --format json is invalid JSON when the view is truncated"
kind: "gotcha"
summary: "The packaged busybox `run --format json` prints an unparseable payload when the view is truncated; recover the metadata and read the view with `log`, never by re-running the command."
tags: [busybox, json, run, artifacts]
created: "2026-11-22T13:33:43.531Z"
updated: "2026-11-22T13:33:43.531Z"
---
The packed BusyBox `run --format json` payload is **invalid JSON whenever the view is truncated**: `dump_bounded()` in patch 0008 prints the head through `json_write_str()` and then the tail through `json_write_str()` again, so the output contains `"…head…""…tail…"` — two adjacent quoted strings (jq: "Expected separator between values"). Everything before `stdout_view` is intact, and the capture itself is complete.

```text
{"schema":1,"run":"R5",...,"view_truncated":true,"stdout_view":"line 0\n…\nline ""91\n…"
                                                ^^^^^ scalar metadata is fine, the view is not
```

## What to do instead of re-running

Never re-run the child to get a parseable answer: the command may have side effects and the evidence is already on disk.

- Recover the scalar fields from the text (`salvageRunPayload()` in `src/agentops.ts`): `run`, `dir`, `exit_code`, `timed_out`, `cancelled`, `capture_complete`, `duration_ms`, `stdout_bytes`, `stderr_bytes`, `view_truncated`.
- Retrieve the view with `busybox log RUN --lines A:B` or `--match STR --stream stdout|stderr`, which returns valid JSON.
- `peek --format json` and `log --format json` are unaffected; only `run` breaks.

## Reproduce

```sh
~/.pi/agent/bin/busybox run --max-bytes 200 --format json -- sh -c 'i=0; while [ $i -lt 300 ]; do echo "line $i"; i=$((i+1)); done' | jq .
```

The upstream fix is to build one combined buffer (head + omission marker + tail) and escape it once.
