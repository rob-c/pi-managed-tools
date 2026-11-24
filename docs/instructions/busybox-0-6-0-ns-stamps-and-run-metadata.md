---
title: "busybox 0.6.0: ns stamps, run metadata, three new applets"
kind: "instruction"
summary: "busybox 0.6.0 installed: --stamp-ns adopted (parsers take ns and old µs shapes), run's new JSON metadata surfaced on busybox_run's meta line, three new applets documented, --prune-under-t fixed. codesign -f -s - after any local cp."
tags: [busybox, ns-stamps, metadata, mark, outline, patchapply, prune, codesign]
created: "2026-11-24T01:48:00.248Z"
updated: "2026-11-24T01:48:00.248Z"
---
busybox 0.6.0 (279 applets, up from 276) is installed and the plugin, skills, tests and testbench all speak its language now. Two capabilities landed, one upstream defect was fixed, and installing the build on macOS bit once — hard.

```text
ns stamps      wrapCommand emits --timestamps --stamp-ns → [00000.005868042 out]
               parsers accept 6-digit (old µs, leading spaces) AND 9-digit (ns, zero-padded)
               parseTimeline scales ns fractions by 1000 — a plain \d{6}|\d{9} swap read
               nanoseconds as microseconds (1000x error, caught by the new test)
run json meta  cpu_user_ms/cpu_sys_ms, max_rss_kb, binary, dropped_bytes, final_newline,
               cwd_start, argv, replay — busybox_run surfaces the interpretation-changing
               ones on a `meta` line (cwd, cpu, rss, idle, binary, dropped, no-newline)
new applets    mark (R: writes only the run's own marks artifact; log <R> --marks),
               outline (R: definitions with line/offset/version), patchapply (M: verified
               hunk apply, -c PATH=HASH drift refusal) — fifteen agent applets, roster 279
fixed upstream --prune now works under --timestamps (6 runs, --prune 3 → exactly 3 dirs);
               the retention scenario flipped, BUSYBOX-CONTRACT moved the defect to "fixed"
```

## The install gotcha that matters on macOS

`cp` a fresh local build over `~/.pi/agent/bin/busybox` and it gets **SIGKILL at exec** — no error, no quarantine xattr, valid-looking ad-hoc signature. The running session's own wrapper dies with it (every bash call is wrapped), so the only way out is `command <cmd>` — the escape hatch, live. The fix: `codesign -f -s - <binary>` after the copy. It has to be part of the local-install recipe, and the instruction doc should be updated to include it (this note is the record).

## What to remember when the format changes again

The testbench's scenario regexes and the fixture arithmetic (`Number(m[2]) / 1e6`) both encode the stamp width; the ns change broke four scenarios until they learned `(\d{6}|\d{9})` groups and length-based scaling. The negative check ("no timeline prefixes reach the human") needed `\s+` → `\s*`: ns stamps are zero-padded, no leading spaces.

Verification: 206/206 unit (new: ns/µs parse pair, meta-line fields), testbench 121/121 across 20 scenarios against the real new binary, typecheck clean.
