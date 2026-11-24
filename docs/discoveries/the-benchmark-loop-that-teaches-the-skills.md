---
title: "The benchmark that puts a model on the plugin, and what its first runs found"
kind: "discovery"
summary: "benchmark-pi.mjs puts a real model on the plugin: it caught 100% command-escaping (env wording fixed), three 2>&1 idioms needing taught replacements (8→3→1 violations), and a TIMEOUT notice citing the wrong budget."
tags: [benchmark, pi-time, 2-1, command-escape, timeout-notice, benchmark-pi]
created: "2026-11-23T20:16:28.745Z"
updated: "2026-11-23T20:16:28.745Z"
---
`scripts/benchmark-pi.mjs` drives **pi with a model** through six tasks (two data fits, four site builds, one that must serve the site over HTTP and stop it), each with a seeded fixture and a machine-graded outcome, and scans every bash *and* `busybox_run` command for stream merges and `command`-escape overuse. First 12-session run, plus three targeted re-runs, taught three things the testbench could not.

```text
benchmark loop:  run → read violations → teach the replacement in the skills → re-run
  serve-task 2>&1 violations:  8 → 3 → 1   (each fix removed one idiom)
  command-escape rate:         100% of calls → near zero  (env-section rewording)
```

## What it found, and what was changed

- **A model escaped the wrapper on 100% of bash calls.** The env-section sentence "Prefix a command with `command` when byte-exact output matters more than timing" read as an invitation for numeric work. Reworded (in `src/extension.ts` and `RAW_ESCAPE` in `src/wrap.ts`) to name it an escape "rarely worth it: no timeline, no stream tags, no timing"; escapes then dropped to near zero and wrapped results appear in almost every run.
- **The `2>&1` rule needs replacements, not just "never".** Three idioms surfaced one re-run after another, each now taught in both skills: silencing noise → `cmd >/dev/null` or `cmd 2>/dev/null` (drop one stream, keep the other tagged); filtering stderr → read the `[err]` lines, or `busybox log <R> --stream stderr --match …`; server logs → `cmd >srv.log 2>srv.err &`; quiet exit-status tests → `cmd >/dev/null` is enough, and port checks → `waitfor --tcp host:port`. Violations fell 8 → 3 → 1 across serve-task runs. Zero on the re-run of the site-plot task that had violated twice. Expect a long tail of shell habit; the benchmark is the pressure that keeps the skills honest.
- **The TIMEOUT notice named the wrong budget.** A caller-supplied 600s timeout was killed at 599s and the notice said "the 120s deadline fired" (it cited the session default). `outcomeNotice` now cites a budget only when the run's own `duration_ms` says that budget killed it; a caller's deadline is `pi`'s bash-tool `timeout` parameter, taken over 1s early by the extension.
- **The model used `busybox_run` unprompted** for server work (`waitfor` retries, HTTP 200 before stop, connection-refused after) — the tools are being reached for; the benchmark scanner had to grow to see that tool's `shell` argument.
- **pi itself exited status 1 in 4 of ~16 sessions** on this heavily loaded machine — transcripts end mid-turn with no `agent_end` (one streamed 618 message_updates for 26 minutes). That is provider-side, not the plugin; the benchmark reports it separately so it is never scored as a command failure. *(Corrected 2026-11-24: it was the benchmark script itself — a 1 MiB output buffer that killed long sessions. See [the harness was killing its own sessions](the-benchmark-harness-was-killing-sessions-at-1-mib.md).)*

## Notes for re-running

`node scripts/benchmark-pi.mjs --runs 2 --keep` (12 sessions ≈ 36 min; `--only fit-exp,site-serve` to target). Transcripts go to `<bench dir>/transcripts/` — never inside the pi agent dir, where pi's own session housekeeping lives. The harness call needs a raised `timeout` (12 sessions ≫ 120s). Skills tests assert the 2>&1 rule and its fenced examples; the description (1007/1024 chars) carries "Never `2>&1`".
