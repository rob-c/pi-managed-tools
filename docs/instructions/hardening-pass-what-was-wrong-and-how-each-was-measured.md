---
title: "The hardening pass: what was wrong, how each was measured, where each fix lives"
kind: "instruction"
summary: "Twenty fixes from one examination: a stale truncation hint and stamp example, verbose cut headless by pi, cross-session prune, `busybox sh -c` unwrapped, ungated flags, env replaced not appended; plus execute-time wrapping, facts via an EXIT trap, outcome-first, [= out], an endless-command guard, compaction-time ageing, busybox_job."
tags: [hardening, pi-time, truncation, probe, guard, pipestatus, compaction, busybox-job, settings]
created: "2026-11-24T14:30:00.000Z"
updated: "2026-11-24T14:30:00.000Z"
---
One examination of the package against the installed binary, pi 1.6.0's source and a real 8192-call session turned up a list; this is what each item was, the measurement behind it, and the file to open.

## The four things the model was told that were false

```text
claim                                  measured                                               fix
"head only — read the end"             run keeps head AND tail, marks the cut                 timing.ts truncationHint: names the
 (truncation hint)                     ("... [timeline truncated: 183 of 6000 … 5817           omitted range + stderr lines hidden in
                                        omitted …] ...")                                       it (log --summary), reads from the gap
"[00000.123456789 out]" (prompt)       the build prints [0.013297000 out] since 0.6.1         build.ts: probe at session start; the
                                                                                               example is cut from a real line
verbose = 200 KB                       pi's truncateTail keeps last 2000 lines / 50 KB:       wrap.ts LADDER 49000; extension.ts
                                        seq 1 20000 → 47 KB, no run= header, starts at 3874    restores a cut header from
                                                                                               structuredContent.output / fullOutputPath
"busybox log R12" always works         one root, one counter, `--prune 20` for EVERY          no --prune; sweepRunArtifacts(keep 200,
                                        session on the machine (pi and Claude Code alike)      minAgeMs 2h)
```

## Commands that ran outside the wrapper

- `isWrapped` was `^busybox\s` — and the per-turn guidelines recommend `busybox sh -c '…'`. Ten such calls in the sampled session ran with no timeline, no deadline, no watchdog (pi has no default timeout). Now only non-runner applets count (`RUNNER_APPLETS` in wrap.ts: sh, ash, hush, env, timeout, nice, nohup, time).
- `--stamp-ns` and `-W` were unconditional. `probeBuild` reads `--caps`, then runs one wrapped `echo` with exactly the flags a command gets; a refused pty retries on pipes (`build.pty=false`), a failed run sets `build.ok=false` → unwrapped, with a warning.
- `GRADLE_OPTS`/`MAVEN_ARGS`/`RUBYOPT` were assigned. `envFlags` appends: `"NAME=${NAME:+$NAME }ours"`, expanded by pi's own `bash -c`. `LUA_INIT` only if unset; `LD_PRELOAD` colon-joined.

## Facts from the guest shell (the EXIT trap)

`run` exports `BUSYBOX_RUN_DIR` (its own folder) to the child. `reportTrap` puts, on the command's own first line:

```sh
trap '__pt_ps="${PIPESTATUS[*]}"; if [ -n "${BUSYBOX_RUN_DIR:-}" ]; then pwd -P >"$BUSYBOX_RUN_DIR/cwd"; printf "%s\n" "$__pt_ps" >"$BUSYBOX_RUN_DIR/pipestatus"; fi 2>/dev/null' EXIT;
```

Measured: `false | seq 1 100000 | head -1` → `1 141 0`; `cd /tmp && ls` → `/private/tmp`; cost ~4 ms. Lost when the command sets its own EXIT trap or has a syntax error — then `resultNotes` falls back to the old caveats. `describePipestatus` says nothing when every stage is 0, and nothing when the last element is not the header's exit code (`a | b; exit 7`).

## Traps met

1. **`--prune` under `-q` prints `pruned=N keep=20`** into a person's `!` output. Gone with the flag.
2. **`now - mtime < minAgeMs` is true for a directory made this millisecond** when `minAgeMs` is 0 (mtime has a fraction, `Date.now()` does not): guard with `minAgeMs > 0`.
3. **A fake busybox in tests must answer the probe** (`--caps`, and a `run` with a header and a timeline line), or the extension rightly stops wrapping. `answerProbe()` in tests/extension.test.ts.
4. **tests/extension.test.ts took ~280 s** because wrapper scenarios started a session that tried a release check it could not reach, 30 s each. `PI_OFFLINE=1` on those: 13 s.
5. **`RUBYOPT`/`PERL5OPT` cannot carry a path with a space** (the testbench's agent dir has one on purpose): no prelude then, rather than a ruby that cannot start.
6. **pi drops `structuredContent` when a `tool_result` patch returns `content` alone** — return it back, with `pi_time` beside pi's own fields.
7. **Ageing old results every turn would cost more than it saves** with a caching provider (a changed prefix re-caches the whole context). Tied to compaction instead: stateless — a wrapped bash result with a timestamp older than the latest `compactionSummary` message.
8. **`meta` in a run folder exists from the start as a placeholder** (`exit_code=0`, `pgid=0`) and is rewritten at exit; a multi-line command is written verbatim after `cmd=`, so take the *last* value of a key (jobs.ts `parseMeta`).

9. **The endless-command guard refused a `grep` in its first real session**: `grep -n "PIPESTATUS\|…\|tail -f /dev/null" notes.md` — the `|` inside the quoted pattern was read as a pipe and `tail -f …` after it as a last stage. `maskQuotes` now blanks quoted text (state carried across lines) before anything is split. The unit tests had only tried words in data position, not operators.
10. **`pi -p` with a non-terminal stdin that never closes waits for it and prints nothing** — five silent minutes before I closed it with `< /dev/null`. Not this package; worth knowing when driving pi from another tool.

## Verification

Unit: tests/hardening.test.ts, timing/wrap/guard/userstdin/jobs/benchmark-probes. Real engine: testbench `hardening` (41 checks: prompt stamp shape vs a real line, the hint's range vs the lines around the marker, pipestatus, cwd, outcome-first, guard, env merge, a live grep inside a pipeline on macOS, header restore, ageing, a `!` timeline for the model, a job started/waited/stopped with nothing left running).

One real `pi --mode json -p` session (deepseek flash, two commands): the model received `pipeline stage statuses: 1 141 0 …` and `this command ended in /private/tmp; the next bash call starts back in …`, `details.piTime` carried the same as data, `tail -f /dev/null` was refused with the rewrite (and the model said so rather than pretending it ran), and no extension error was raised.

Not run: the five negative-knowledge probes against a model (graded on synthetic answers only), Linux for anything but the buffering probes, and pi's own TUI for the renderer change (it delegates to pi's renderer only when pi passes a render context; the fallback is what the tests draw).

## Found here, fixed afterwards

`scripts/benchmark-pi.mjs` called `spawnSync` with no `maxBuffer` (1 MiB default) and never looked at `result.error`: every kept transcript over 1,048,576 bytes had no `agent_end`. Fixed by `runSession` (output straight into the transcript file); the measurements are in [the harness was killing its own sessions](../discoveries/the-benchmark-harness-was-killing-sessions-at-1-mib.md).
