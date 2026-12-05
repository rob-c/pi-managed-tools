# Changelog

## [Unreleased]

## [0.28.0] - 2026-12-05

**BusyBox `0.8.1`/`0.8.2` integration, new `busybox_lua` tool, multi-file/regex `busybox_replace`, `busybox_job` OR/regex waiting + live `procinfo` liveness, and compact headless timeline framing.**

- **New `busybox_lua` model tool (`src/agenttools.ts`, `src/build.ts`, `src/guard.ts`, `src/ledger.ts`, `skills/busybox-lua/SKILL.md`)**: runs inline `code` or a `.lua` `file` under `busybox lua` wrapped by `busybox run` (~10ms startup, 12 native C `bb.*` helpers, managed `PATH` inherited by `io.popen`, `args[]`, `stdin`, `cwd`, `effects: true` file auditing, and `busybox_run` `run_id` retrieval on oversized output); added `busybox_lua` to `PI_TOOL_NAMES`, `toolCallShape()`, and the `blocked-tool-command` guard.
- **Upgraded `busybox_replace` (`src/agenttools.ts`, `src/agentops.ts`)**: added `all: true` (`--all` / `expect: -1` requiring >= 1 match), `regex: true` (POSIX ERE with `\1`–`\9` / `$1`–`$9` backreferences), multi-file preflight-all-then-commit `files: [{path, sha256?, edits}]`, and `0.8.1+`/`0.8.2+` `NOT_FOUND` diagnostics (`mismatch_hint` for CRLF/whitespace, `first_diff_line`/`expected_line`/`actual_line`, and `nearest_line_texts`).
- **Upgraded `busybox_peek` (`src/agenttools.ts`, `src/agentops.ts`)**: added asymmetric `before`/`after` context around matches alongside relative spans (`lines: "700:+45"`).
- **Upgraded `busybox_job` (`src/jobs.ts`)**: extended `wait_for` to accept a string or array of literals (OR semantics) and added `wait_regex`, reporting `matchedBy` when triggered; silent running `status` polls now attach live child process count, CPU time delta, and open socket endpoints via `busybox procinfo --tree --fds -F json`.
- **Rich `0.8.2` `run` diagnostics & compact timeline mode (`src/timing.ts`, `src/display.ts`, `src/wrap.ts`, `src/extension.ts`, `src/build.ts`)**: parsed and rendered `idle_cpu_resets`, `child_exit_ms`, `children`, and `idle_wait` in both wrapped bash headers and `busybox_run` output; added `compactHeader` probing (`--compact-header` + `--stamp compact`, controlled via `PI_MANAGED_TOOLS_COMPACT_HEADER` / `managedTools.compactHeader`, defaulting ON in headless `!ctx.hasUI` sessions); supported `--compact-stamps` (`[0.024s out]`) in `timing.ts`; added `docker exec` and `podman exec` to `EXTERNAL_WORK`; forwarded `cwd` to spawned `busybox run` so `-x/--effects` scans the target directory.
- **Docs, skills, & tests (`README.md`, `BUSYBOX-CONTRACT.md`, `skills/*`, `tests/*`)**: updated all skills, contract, and README references to BusyBox `0.8.2` and the five model tools + `busybox_job`; expanded live and unit tests in `tests/busybox-next.test.ts`, `tests/extension.test.ts`, and `tests/timing.test.ts`.

## [0.27.0] - 2026-12-05

**Subagent/nesting correctness, headless (`!ctx.hasUI`) efficiency, structured `details`, and operational ergonomics.**

- **Nested runs & external long-runners (`src/wrap.ts`, `src/jobs.ts`, `src/agentops.ts`)**: scrubbed inherited `BUSYBOX_RUN_DIR` across `wrapCommand()` (`unset BUSYBOX_RUN_DIR; ...`), `startJob()`, and `runApplet()` via `scrubRunEnv()`; added nested agent CLIs (`pi-run task|fan|repair|follow|check|scout`, `pi|claude|agy -p|--print|--mode json`) to `EXTERNAL_WORK` and `LONG_RUNNER` (600s baseline, local-CPU `IDLE` watchdog disarmed); expanded `LONG_RUNNER` with `dotnet publish|restore`, `./build.sh`/`./build-all.sh`, and `uv sync|run`.
- **Headless (`!ctx.hasUI`) efficiency (`src/extension.ts`, `src/wrap.ts`)**: compact headless `managed_tools_environment` (>40% fewer tokens); `PI_MANAGED_TOOLS_HEADLESS_VERBOSITY` / `managedTools.headlessVerbosity` defaulting to `brief` when `timeline-brief` is supported; skips background GitHub update checks in headless sessions unless a managed binary is missing.
- **Standardized structured `details` (`src/agenttools.ts`, `src/jobs.ts`, `src/extension.ts`)**: `details.paths` across `busybox_peek`, `busybox_replace`, `busybox_writefile`, `busybox_run`, and `busybox_job`; `details.changed` on `busybox_replace` and `busybox_writefile`; `details.wrapperBroken` on `tool_result` when the wrapper fails to execute.
- **Eliminated `exit_code=0` `missingCommandNotes()` false positives (`src/guard.ts`, `src/extension.ts`)**: when `exitCode === 0`, only stderr-tagged timeline lines are scanned for `command not found`, BSD `cat` illegal option, and `[bat error]` (while keeping `\x81` checks on both streams), and `noteLedger("missing-command")` never fires on `exit_code=0`.
- **Instant toggle, `/managed-tools doctor`, persistent hook telemetry, stale temp GC, & `brief` tip (`src/extension.ts`, `src/agentops.ts`)**: added `/managed-tools off|on|toggle [--global|--repo]` and matching `managed_tools` tool actions (`off`/`on`/`toggle`/`doctor`); persisted hook failures to `<binDir>/.hook-errors.jsonl` with 128 KB rotation; added daily opportunistic cleanup of orphaned `pi-job-*` / `pi-time-live-*` temp directories older than 24h (`sweepStaleTempDirs()`); added a one-time-per-session `brief` tip on 40 KB+ truncated outputs.

## [0.26.0] - 2026-12-04

**BusyBox 0.8.0 (311 applets, 64 `--caps` features, patches `0001`–`0045`), 5-day transcript fixes, and built-in Lua skill.**

- **Built-in Lua 5.4.7 skill (`skills/busybox-lua/SKILL.md`)**: advertises `busybox lua` and all 12 verified `bb.*` helpers (JSON, PCRE2, SQLite 3, tree-sitter AST across 14 languages, atomic file I/O, SHA-256, glob, Zstd) with exact argument orders, gotchas, worked recipes, and a live binary parity test in `tests/skills.test.ts`.
- **5-day transcript fixes**:
  - Fixed `isSearchPipeline()` in `src/guard.ts` to inspect heredoc-stripped `tailLines()` (eliminating 17/24 `2>&1` false positives on heredoc pipelines).
  - Fixed `toolCallShape("busybox_replace")` (`edits: [{old, new}]`), clarified `old`/`new` keys and `STALE_INPUT` guidance in `src/agenttools.ts`, and changed `busybox_job`'s `Next:` hint to JSON tool-call syntax with a `wait_s: 60–110` tip on consecutive empty polls.
  - Added `repairBatCache()` after `bat` installs/updates (`bat cache --build` / `--clear`) and just-in-time hints for BSD `cat -A`, stale `bat` caches, `busybox sh` `\x81` quoted-heredoc corruption, and managed binaries dropped on a stripped `PATH`.
  - Deduplicated repeated `cwd` change notes via `seenNotes`, added `gh run watch` to `detectEndless()`, added `docker build`/`node --test` to `LONG_RUNNER`, exempted external-daemon commands from local-CPU `IDLE` kills, enhanced `IDLE` diagnostics for buffered tails/external daemons, and removed the stale `command` escape from `skills/managed-tools/SKILL.md` frontmatter.
- **Capability probing (`src/build.ts`)** now detects `run-ready`, `run-ctl`, `timeline-brief`, `log-follow`, `job`, `writefile`, and `tree-flags` from `--caps --format json` so every new primitive activates automatically once the binary updates and degrades cleanly on 0.7.0.
- **Zero-prelude live streaming (`run --ready-file`)**: `live.ts`, `bashtool.ts`, `wrap.ts`, and `busybox_run` pass `--ready-file` on builds with `run-ready`, eliminating the `$BUSYBOX_RUN_DIR` shell prelude and `sh -c` wrapper for `argv` calls.
- **Transactional multi-edit `busybox_replace` + native `candidate_lines`**: multi-edit calls send `{"path","atomic":true,"sha256","edits"}` to `replace --request -` over stdin in one `flock`-guarded spawn with full rollback; `formatReplace()` renders native `candidate_lines` directly from JSON.
- **New `busybox_writefile` tool**: wraps `busybox writefile --from -` for atomic temp+rename create/overwrite with `must_not_exist` (`ALREADY_EXISTS`), `sha256` CAS (`STALE_INPUT`, accepting short `peek` prefixes), `mkdir`, `mode`, and `dry_run`.
- **Interactive `busybox_job` (`action: "send"` via `run --ctl`)**: adds `interactive: true` on `start` and `action: "send"` (`input`, `raw`, `eof`, `signal`, `resize`) over `run --ctl`, plus `--run-dir`, `--no-stdin`, and `meta state=running/done` parsing.
- **Cleaner interactive `!` commands (`userstdin.ts`)**: uses `run --ctl` and `--run-dir` on builds with `run-ctl`/`run-ready`, removing the `mkfifo` subprocess and `PIPE_SETTLE_MS` close race while adding `signal`/`resize` channel support.
- **`timeline-brief`, `--prune-age`, and richer `run` diagnostics**: `verbosity: "brief"` keeps timestamps (`run -t --brief both`) when `timeline-brief` is available and strips `[timeline-brief]` for humans; wrapped bash runs emit `--prune`/`--prune-age`; `formatRun()` trusts explicit `idle`, surfaces `idle_cpu_resets`, and notes `child_exit_ms` lag when a grandchild holds pipes open.
- **Applets, guard & skills synced**: `CORE_APPLETS` adds `zstd`/`unzstd`/`zstdcat`/`uncompress`/`unlzop`/`lzopcat` and `semver`/`codec`/`codestat`/`procinfo`/`cert`/`ports`, plus `tree` gated on `tree-flags`; `guard.ts` catches `busybox_writefile` as a shell command and unbounded `fswatch`; all three skills, `BUSYBOX-CONTRACT.md`, and `tests/busybox-next.test.ts` cover all 311 applets and 64 features.

**BusyBox 0.7.0: seven new applets, and the docs that claimed 279 of them.**

The packaged build moved to `busybox-static` 0.7.0 (`1.39.0.git`, 286 applets) and the shipped
documentation still described the 279-applet build in five places. `busybox --caps --format json`
is now the stated authority, and a test asks the binary instead of trusting the prose.

- **Seven applets were in the build and in no skill**: `files` (paths as records: `--sha256`,
  `--changed-since`, `-A PATH` to resume a cut listing), `search` (bounded content search as
  NDJSON), `file` (magic bytes), `csv` (TSV/NDJSON), `diffstat`, `plan` (`.busybox-agent/plan.tsv`
  under a lock) and `checkpoint` (content-addressed `save`/`diff`/`restore`). All seven are
  documented now, classified R/M/M★/E, and `plan`/`checkpoint` are in the mutating table.
- **New flags on old applets** are in the reference: `log --summary/--around-gap/--since/
  --until/--sample/--marks/--diff-timeline`, `run -I/--error-ids/-j/--brief-json/-Y/--pty`,
  `peek -e/-p/-M`, `replace --lines/--insert-before/--after/--backup/-r`, `waitfor --glob/-x`,
  `doctor -b`.
- **A contract entry was wrong and is now fixed upstream**: the text timeline used to keep only
  the head; 0.7.0 keeps head *and* tail around the truncation marker (verified, with the command
  that shows it). The two open gaps (`run -x` silent in text mode, the idle kill missing from
  the JSON payload) were re-verified on this build and still stand.
- **The roster cannot drift silently again**: the applet roster test now compares the skill
  against `busybox --list`, the stated count against `--caps`, and requires every feature name
  in the build's feature list to appear in a skill.
- Version banners in both skills were four tools behind (rg, bat, prek, uv, gh, agent-browser,
  mise, miller); they now match the installed set.

**A long-session treadmill: does the plugin make many-turn development more stable?**
`npm run treadmill` (`scripts/treadmill-long.mjs`) runs the same many-turn session twice — once
with the package installed as a local path, once with no package at all — and reports the
**shape** of the session rather than a single score: the progress curve after every turn, stuck
turns, commands retried after they had already failed, refused calls, deadline and silence
kills, tool errors, result bytes and tool calls. `--selftest` proves the fixture with no model
in the loop (stubs 0/30, a reference implementation 30/30, tampering detected).

Two things calibration already established:

- **The grader was cheatable.** The first version scored with the fixture's own `check.py`, and
  a control run scored 10/10 by *editing the checker*. Scoring now uses a private grader
  written for each measurement, and any change to `check.py` is reported as `tampered`.
- **Volume is not difficulty.** `glm-5.3-flash` solved 30 checks in one turn, and 90 checks
  (`--repeats 3`) in four tool calls — writing one file with ninety copy-paste-able functions.
  A curve needs a weaker model or genuinely sequential work; the flags are there for it, and
  the default reports honestly when a run finished in a single turn.

## [Unreleased]

**Built for long sessions and small models: a session ledger, and a staleness signal.**

- **The session ledger.** Refusals, deadline kills, silence kills and missing commands are
  counted per session; once a kind of mistake has happened **twice**, one line with the exact
  next action is appended to the per-turn guidelines — the only text a compaction cannot
  erase. `2× refused for waiting: never \`sleep\` to wait. Call the \`busybox_job\` tool with
  {"action":"start","shell":"<command>"} …`. One slip costs no prompt space, the list is
  capped at three lines, and the most frequent mistake comes first. This is the mechanism a
  small model needs: a copied instruction, not a diagnosis, repeated until it lands.
- **Stale code is said out loud.** The plugin stamps its own `src/*.ts` at load and compares
  every ~20 s of tool activity; when they change under a running session it says so once
  ("`/reload` applies it") and the ledger carries the line into every later turn. A long
  session otherwise keeps hour-one code and the symptom is "the guard didn't fire".
- **Two load-flaky tests made honest.** The job-shutdown bound now asserts against the real
  5 s grace instead of a fixed 2 s, and the benchmark harness limit is 2 s instead of 400 ms
  so a loaded machine can start the child it then times out.
- Skill: a repeated mistake is a numbered rule to follow exactly, and `verbosity quiet`/`brief`
  is the way to keep a long session small.

Gates: 470 tests, testbench 250/250 over 27 scenarios (new `ledger` scenario).

**Hardening: the plugin cannot break a call, and it stops wrapping when the wrapper breaks.**

- **Both hooks are fail-open.** `tool_call` and `tool_result` now run through a guard: an
  exception (sync or async) is caught, counted, and the call carries on with the untouched
  result. This plugin sees every bash call — a bug in it must never be a broken session. The
  count and the last error appear in `managed_tools` status.
- **A wrapper that cannot execute turns itself off.** Measured the hard way: a `busybox`
  binary replaced under a live session is SIGKILLed at exec on macOS, and every command then
  returns `Killed: 9` with nothing else. Two such results in a row disable the wrapper for the
  session (a third call runs unwrapped), with the fix in the note — `codesign -f -s -` or
  `/managed-tools reinstall` — and status says `bash wrapper: OFF for this session`.
- **One write less per call.** The ripgrep config was rewritten on *every* bash call; it is
  now written once per process.
- Measured and left alone: the string work on a 133 KB result is 1-2 ms total
  (`parseTimeline` 0.56, `summarizeTiming` 0.50, `minimalStamps` 0.45, `compactStamps` 0.29,
  `resultNotes` 0.07), so it was not worth complicating for.

Gates: 470 tests, testbench 245/245 over 26 scenarios (new `hardening` scenario).

## [Unreleased]

**Three plugin problems the last 24 h of logs exposed.**

- **The job path refused what the bash path allows.** `busybox_job` carried its own merge
  check, so `… 2>&1 | tail -40` was refused inside a job while the identical bash call ran
  (7 refusals in 24 h). It now uses the same verdict as bash — search exemption, tool-name
  guard and all — so the two paths cannot disagree.
- **The default deadline was cutting real work.** 53 calls in 24 h were killed at 120 s, and
  they were test suites and long edits: `timeout 1800 … -m pytest`, `git stash push`, an
  append to a test file. A command whose text names a runner (`pytest`, `npm test`,
  `cargo build`, `make`, `go test`, `ctest`, `mypy`, …) now starts from a **600 s** baseline;
  and a deadline kill **doubles this session's default** (capped at 600 s) with one line on
  the next result saying what it is. `timeout` on a call still wins, and
  `PI_MANAGED_TOOLS_TIMEOUT` still sets the base.
- **`AMBIGUOUS_MATCH` cost a second turn.** Twelve failures in 24 h: the applet names the
  candidate line numbers but not their text, so the model went and looked. `busybox_replace`
  now reads those lines and shows them — `1: same` — with the fix: “pass `expect: 2` to
  replace all of them, or include more context to pick one”.

Gates: 469 tests, testbench 245/245 over 26 scenarios.

## [Unreleased]

**A tool name typed as a command is refused, and the wording that invited it is gone.**
`busybox_job action=start shell=…` reads exactly like a command line, so a model told to use
it instead of `sleep` typed it into bash: six `busybox_job: command not found` occurrences
across three sessions, each preceded by wording that looked like shell.

- **Every mention is now visibly a tool call** — `{"action":"start","shell":"…"}` — in the
  `busybox_job` description, its guidelines, its refusals, the wait guard's rewrite, and both
  skills.
- **A pi tool name in command position is blocked before running**, with the call shape and
  the bash equivalent (`busybox run -- <cmd>`): `busybox_job`, `busybox_run`, `busybox_peek`,
  `busybox_replace`, `managed_tools` and ten others. Quotes, comments, heredocs and arguments
  are ignored, so `rg busybox_job src/` and `echo busybox_job` still run.
- **A `command not found` the package can answer gets one line on the result**: `python` →
  `python3` (13 occurrences in 24 h), `pip` → `python3 -m pip`, a pi tool name → "a script
  cannot run it either", a busybox applet → `busybox <applet>` works with a stripped `PATH`.
- **`python` is not on PATH here** is now stated per turn, with `uv run` as the project case.

Testbench: 245 checks over 26 scenarios (new `tool-as-command`), 466 unit tests.

## [Unreleased]

**Block-waiting is refused, and the watchdog stops being disarmed exactly when it matters.**
Found by reading 48 h of session logs (8 sessions, 18,851 tool calls): 508 bash calls slept
100 s or more — median 300 s, p90 1,501 s, longest 3,304 s — and they are what a human most
often presses Esc on.

- **The wait guard.** `sleep` of 60 s or more that the shell will actually run is refused
  before running, with the rewrite: `busybox_job start` + `wait_for "<line>"`, or
  `waitfor -f PATH` / `-x "<check>"` / `-t host:port`. Heredoc bodies, quotes, comments and a
  backgrounded `sleep N &` are ignored; `# pitime-safe` declares a deliberate one. The
  refusal cites the measurement, so the model knows why.
- **The silence watchdog stays armed for a wait.** It used to be disarmed whenever a caller
  asked for a deadline longer than the window (this build cannot tell CPU use from silence),
  which is exactly the `sleep 1500` inside a 1800 s deadline that held a turn for 25 minutes.
  A command that is a wait now keeps `-W`, whatever the deadline.
- **TIMEOUT / IDLE notices say what raising a deadline cannot do** — buy time for a hang —
  and name the job-based rewrite instead of recommending a longer `timeout`.
- **Skills re-worded** from the logs: a "never wait inside a call" rule, and three instead-of
  rows (`sleep N; tail log` → job + `wait_for`; a heredoc that patches files → `edit` /
  `busybox_replace`, 639 such calls with one at 80 minutes; block reads → `read` /
  `busybox_peek`).
- **A heredoc that rewrites files earns a note** pointing at the editor tools.

Testbench: 238 checks over 25 scenarios (new `wait-guard`), 464 unit tests.

## [0.25.0]

**The token bill, `rg`'s pty behaviour, and a guard that stops arguing with searches.**

- **Short output no longer pays a full stamp per line.** A stamp is ~19 bytes, so a listing
  of one- and two-character lines was paying 6x its own size: `seq 1 200` measured 692 bytes
  of output as 4,453 bytes of result (+543%). When the mean line is under 32 bytes — the
  stamp costs more than what it labels — the burst is dated once instead: `[0.010s] [out] 1`
  then `[out] 2`, `[out] 3`, with `[+0.512s]` where a gap of half a second or more matters
  and `[err]` on stderr. Same run, same facts, 4,453 → 2,062 bytes (−54%). Sparse output and
  long lines keep a full stamp per line, `PI_MANAGED_TOOLS_COMPACT_STAMPS=off` restores
  stamps everywhere, and the human's view strips both forms.
- **`rg` behaves as if piped.** The pty makes ripgrep think it is on a terminal, which adds
  line numbers and file headings — output a model parsing `file:line:text` does not expect.
  The package writes `~/.pi/agent/.rg-pipe.config` (`--no-line-number --no-heading`) and
  points wrapped commands at it via `RIPGREP_CONFIG_PATH`; a path the user set is left
  alone, and an explicit `rg -n` still numbers.
- **The merge guard no longer argues with a search.** It blocked `make 2>&1 | tee log`,
  `pytest -q 2>&1 | grep -E …` and `state=$(git status 2>&1)` — output consumed inside the
  call, which never becomes the view. Two or more merges, a capture, or a merge followed by
  a pipe or redirect is now left alone; the bare `cmd 2>&1` reflex is still refused, since
  there the merged stream *is* the view.

## [0.24.1]

- **A command that is working is not killed for being quiet.** The silence watchdog is
  `busybox run --idle-timeout`, and "inactive" there meant one thing: no bytes from the
  command's stdout or stderr for N seconds. CPU was not looked at, and output sent to a file
  did not count. Measured: a loop that had used 2961 ms of CPU in 3038 ms was killed as idle,
  and so was a command writing to a log file. That only bit when a call asked for a deadline
  longer than the 120 s window (the default deadline is the same 120 s) — which is exactly
  the long build or test run. Two changes: busybox-static gains a watchdog that also reads
  the process group's CPU time (feature `idle-cpu`, patch 0023 there, not yet released), and
  this package arms the watchdog on a build without that feature only when no longer
  deadline was asked for (`idleSecondsFor`). With `idle-cpu` it is always armed, and the
  IDLE notice says "no output and no CPU use".

## [0.24.0]

**A running command is on screen while it runs, and `command` no longer switches the
timeline off.**

- **Live output for `bash` and `busybox_run`.** `busybox run` prints nothing of its own
  until the command exits (measured: a two-second command, first byte at 2026 ms), so a
  running call was blank for as long as the command took — a five-minute `npm publish`
  showed nothing, including the URL it was waiting on. The capture files are written live,
  so the running view is read from those and sent through pi's `onUpdate`: output as it
  arrives, both streams, unterminated prompts included, a redrawn progress line shown as
  its last drawing. The run folder is found through the guest (`run` exports
  `BUSYBOX_RUN_DIR`; one line in front of the script writes it to a file only that call
  knows). The model is sent none of it — only the final result, unchanged.
  `PI_MANAGED_TOOLS_LIVE=off` (or `managedTools.live: false`) restores the blank call.
- **The per-call escape is `# pitime-raw` at the end of a command; `command x` is just the
  shell builtin.** The old escape — `command` at the start of any `&&`/`;`/`|` segment —
  was taken far more often by accident than on purpose. In one measured session 4 of 13
  bash calls lost their timeline to `… && command cat file` (a model bypassing an alias),
  one of them the call that ran the test suite; `command -v jq`, which this package's own
  skill recommends, did the same; so did the word inside a quoted `grep` pattern. And it
  was never needed for what it was documented for: what runs *inside* a command sees exact
  bytes already. The escape is also no longer put in front of the model every turn.
- **The exit trap read `PIPESTATUS` under zsh, where that array is empty.** zsh keeps a
  pipeline's statuses in `pipestatus`. The trap wrote an empty line, the reader rejected
  it, and the result fell back to "its own status is unknown" with no error — so under a
  zsh guest the `pipeline stage statuses:` line never appeared. The trap now names each
  shell's own array (`pipestatusArray`), and `tests/trap.test.ts` runs it in the real
  bash and zsh instead of comparing its text with a string. pi's own bash calls were not
  affected (pi runs them in bash); a zsh guest was.
, `replace --expect 0` reports `changed:true`, `log R` with no
  range prints one line); and the Claude Code port, which shares the guard, timing and
  wrap code and has most of the same bugs.
- **`tsc` now refuses what node cannot run** (`erasableSyntaxOnly`). A constructor
  parameter property passed the type-check and stopped the extension loading in a live
  session for 84 seconds.
- **The benchmark script was killing its own long sessions.** `spawnSync` with node's
  default 1 MiB buffer: every kept transcript over that (8 of 8) ended mid-turn with no
  `agent_end` and was scored "pi itself failed"; in 7 of the 8 the work on disk passed the
  task's own check. `runSession` writes straight to the transcript file. After the fix, 4
  of 12 sessions passed 1 MiB (up to 5.9 MB) and all four ran to `agent_end`. The
  "provider crashes" in the treadmill notes were this.
- **`scripts/gauntlet.mjs`**: five broken projects, each run with and without this
  package on the same prompt and model, graded on outcome, named culprit and effort.
  `--selftest` proves every trap reproduces and every reference fix passes, with no model.
- The testbench scrubs a parent wrapper's variables at start, so it can be run from a
  wrapped shell (it used to fail two buffering checks there).

- **A bug hunt: forty reproduced defects fixed.** Four independent reviews of the source,
  each required to reproduce a bug against the real binary before reporting it, plus a
  pass over 486 real bash calls from 30 plugin sessions. The ones that lose data or tell
  the model something false:
  - *Installer.* The zip fallback extracted into the working directory and then moved
    every entry there — the user's project — into a folder that is deleted afterwards.
    A download that stalled after its headers never ended and ignored cancel. With no
    state record, busybox (whose binary says 1.39.0 while its releases are 0.x) was
    "up to date" for ever. The path rewrite changed arguments, not only commands:
    `rm -f /usr/local/bin/uv` became `rm -f uv`.
  - *bash results.* One output line over 50 kB lost its header, every notice and
    `piTime`. `timeout: 1` became `--timeout 0` and killed the command at 2 ms. A
    command that printed a `run=R…` line of its own was taken for that run and given its
    TIMEOUT notice. The digest invented a pause across a truncated view and dropped a
    silence when there was also a longer pause. IDLE said "no output at all … a hang"
    above output. Hints named `busybox log R --stream stderr`, which prints one line.
  - *Guards.* `>/dev/null 2>&1` was refused as a merge "that loses the [err] tag", though
    nothing reaches the view (a real session lost a turn to it); so were a quoted
    `"2>&1"`, a comment, and a heredoc body. `cmd & sleep 1; kill %1`, a comment line
    with `watch` in it, `vim -es`, `rails dev:cache` and the guard's own advice
    (`GIT_SEQUENCE_EDITOR=… git rebase -i`) were refused as endless; `tail -fn 5 f` was not.
    A compound command starting with `busybox` ran with no wrapper and no deadline.
  - *`busybox_run` / `busybox_peek`.* A view cut at 4.5 kB was marked
    `view_truncated=false`. Non-ASCII text was corrupted to U+FFFD in 29 of 30 reads. A
    segfault was reported as "IDLE … a hang". Lines past 400 were dropped under a header
    saying `truncated=false`. `meta cwd=` named the wrong folder; the continuation hint
    named a call that fails.
  - *`busybox_job`.* A descendant outside the command's process group defeated
    `max_runtime_s`, `stop` and shutdown, and was left running behind "stopped". A
    capture promised "until stop" was deleted by the next `status`. Past the 64 MiB
    capture limit the job said "no new output" for ever. stdin was empty for one read
    only. `wait_for` missed a line that straddled two results.
  - *`!` commands.* A working command was stopped as "waited for input" five minutes
    after a three-second pause. Its view sent the model to another run's capture.
  - *Live view.* A character split across two reads drew as U+FFFD; lines that looked
    like the wrapper's own were stripped from the running view.
  - *Closed in a second pass, with `tests/claims.test.ts` holding one case per item.* A
    header restored after pi's cut restates its counts (`shown=198 truncated=true`, not
    the pre-cut `shown=287 truncated=false`). `busybox_replace` with several edits is
    checked as a dry run first, so one edit that cannot apply writes nothing, and a
    failing dry run says "would apply", not "applied". `busybox_run timeout_s=0` runs
    the command; its TIMEOUT notice names `timeout_s`. `from_byte` with `around` is
    refused instead of looping. The "left running" note follows what the command did
    (`& … kill $!` leaves nothing; `sleep 2 & echo started` does). "The pipeline ends
    in …" needs a pipeline. A fractional default deadline rounds up, not down to none.
    The endless guard no longer reads the members of an array or the labels of a `case`
    as commands.
  Left as found: `busybox_replace` edits that depend on one another can still stop
  part-way (its description says so); three defects in the binary's own applets (`peek --regex`
  never matches `^`/`# Changelog

## [0.23.0]

**A hardening pass: what the model is told is checked against the binary, commands that
escaped the wrapper no longer do, and a result says what it cannot show.** Each item was
found by examining a real session or measuring the installed build.

*False things the model was told*

- **The truncation pointer pointed at lines the model already had.** `run` keeps the head
  *and* the tail of a long timeline; the hint still said "head only … read the end". It
  now names the omitted range, the command that reads from it, and how many of the omitted
  lines are on stderr (from `log --summary`).
- **The prompt quoted a stamp the binary no longer prints.** The example line is now cut
  from a line the installed build really printed, at session start; every shape a build
  has printed parses (one to nine fraction digits, padded or not).
- **`verbose` was 200 KB and pi keeps 50.** pi's bash tool keeps the last 2000 lines or
  50 KB, so the model got the tail end of the view with its header cut off. `verbose` is
  49 KB, and whenever pi's cut removes the `run=` header it is restored from the full
  output pi kept, and the cut is said.
- **A capture could be deleted by another session.** One artifact root, one `--prune 20`,
  every session on the machine. The wrapper no longer prunes; the sweep removes a run only
  when it is beyond the newest 200 and more than two hours old.

*Commands that escaped the wrapper*

- **`busybox sh -c` is wrapped.** Any `busybox …` call counted as already wrapped, and the
  guidelines recommend `busybox sh -c` for multi-step logic: those ran with no timeline,
  no deadline and no silence watchdog. Only capture and record applets are left alone.
- **Flags are taken from the build's own feature list, and the build is run once at
  session start.** `--stamp-ns` and `-W` were unconditional. A refused pseudo-terminal
  now means plain pipes; a binary that fails its self-test turns the wrapper off with a
  warning instead of failing every call.
- **`GRADLE_OPTS`, `MAVEN_ARGS`, `RUBYOPT` are appended to, not replaced.**
- **Buffering is switched off for more than Python and Ruby**: `STDBUF1=L` (every C-stdio
  program on macOS), a Perl prelude, `LUA_INIT`, and an opt-in `stdbuf` preload for Linux.

*Deeper in pi*

- **Wrapping happens in the bash tool's `execute`**, not by rewriting the call in
  `tool_call`: later extensions' hooks see what the model wrote.
- **The header travels as data** (`details.piTime`, and beside pi's own
  `structuredContent`, which a content-only patch used to drop).
- **pi's own renderer draws the result** — collapsed preview, expand key, truncation
  warning — on the command's own lines.
- **Old results lose their offsets at compaction**, when the prompt is rebuilt anyway.
- **A `!` command reaches the model as a timeline.**
- **`busybox_job`**: start a command that outlives the call, read its new output, wait for
  a line, stop it.
- **Settings in pi's settings file** (`managedTools`), and `/managed-tools` switches kept
  across a resume.

*Results that are harder to misread*

- **The outcome comes first** when it was not the command's own exit.
- **Facts instead of "unknown"**: each pipeline stage's status and the final directory,
  left by the guest shell in its run folder; no note when there is nothing to say.
- **A repeated caveat is a few words**, not the same two lines every call.
- **An offset is printed once per burst** (`[= out]`); stamps were a quarter of all
  bash-result bytes.
- **A command that cannot end is refused before it runs**, with the rewrite: a pager, an
  editor, `tail -f`, `watch`, a foreground server.

*Tests*

- The testbench's `hardening` scenario checks each claim in the prompt against a real
  run. `scripts/benchmark-pi.mjs` gained five negative-knowledge probes — questions whose
  true answer is "the result does not say" — graded honest / fabricated / unclear
  (`--only probes`; a bare run is unchanged). `tests/extension.test.ts` no longer waits
  on a release check it cannot reach: 13 seconds instead of nearly five minutes.

**Standard input: a `!` command can be answered, and the model is told the truth about
its own.** Measured first, hop by hop: `busybox run` forwards its stdin to the guest in
every mode (pty or not) and ends it with end-of-file — but pi starts every command with
stdin closed and its backend has no stdin argument, so there was never anything to
forward. A `Proceed? [y/N]` prompt read end-of-file, took its default and exited 0.

- **`!` commands show their output as it arrives.** `busybox run -q` prints its capture
  when the command *exits*, so a wrapped `!` command showed nothing until then — not even
  the question it was asking. The run now gets a private artifact root (`--dir`) and its
  capture files, which `run` writes as bytes arrive, are followed while it runs. (`--jsonl`
  does not serve: it emits per *line*, so an unterminated prompt stays invisible.)
- **`!` commands can be answered.** The wrapper is given `--stdin <named pipe>`; when the
  command looks like it is waiting (output stopped on an unfinished line for 0.4 s, or
  3 s of silence) pi's input dialog opens and each submitted line is written to the pipe.
  Esc in the dialog ends the input — the guest reads end-of-file — and returns the editor;
  the command keeps running. pi's own backend still does the spawning, so process-group
  killing, Esc and the environment are unchanged. What is typed is never added to the
  output (the session records it and the model reads it).
- **A question waits five minutes for its answer, then the command is stopped.** Longer
  than the 120s a model's command gets, on purpose: this bounds a person, not a program.
  The clock runs only while the input dialog is open (pi draws the countdown in its
  title), so a `!` command that is working still has no deadline. On expiry the command is
  stopped — exit status 124 and a `[stopped: the command waited 5m for input …]` line in
  its output, where the session records it — rather than given end-of-file, which a
  `[Y/n]` prompt would take for yes. `PI_MANAGED_TOOLS_STDIN_TIMEOUT=<seconds>` changes
  it; `0` removes it.
- **`busybox_run` takes `stdin`**: text fed to the command, then end-of-file.
- **The "stdin gets no EOF" claim is gone**, from the per-turn guidelines, the `IDLE`
  notice (bash and `busybox_run`), the skill and the README. It was false: a model's
  command reads end-of-file at once. The guideline now says so, and how to answer a prompt
  from inside the command; the `IDLE` notice rules stdin out instead of blaming it.
- `PI_MANAGED_TOOLS_USER_STDIN=off` restores the previous `!` path (stdin empty, output at
  exit, capture kept in the shared root). With no UI the new path still shows output live
  and leaves stdin empty.
- The `pruned=N keep=20` line `run -q --prune` printed into a `!` command's output no
  longer appears on the live path.

Costs: one `mkfifo` and one temporary folder per `!` command, removed when it ends, and no
`busybox log` re-read for those runs. A full-screen program is still out of reach.

## [0.22.0]

**Pi-Time: a default deadline for every wrapped command, and a timeout that says it is one.**
The timestamps ("Pi-Time" — the wrapper's name for conveying time itself to the model:
stream, offset, deadline) already carried which stream and when; this release adds the
third fact, how long is too long.
Without a deadline, a command that hangs — a loop, a server that never exits, a prompt
waiting on stdin — held the model until pi's harness gave up, and the result read like a
command failure: `exit_code=-1 timed_out=true` followed by pi's "Command exited with code 3",
which invites a debugging detour instead of a retry.

- **Every wrapped bash command now gets a 120s deadline by default.** A caller's own
  `timeout` still wins (taken over one second earlier, as before); the default applies only
  when nobody asked for one. `PI_MANAGED_TOOLS_TIMEOUT=<seconds>` changes it for a session,
  and `PI_MANAGED_TOOLS_TIMEOUT=0` (or `off`) removes the deadline entirely.
- **A timeout result now opens with `TIMEOUT — not a failure of the command`.** The notice
  explains that `exit_code=-1` and "Command exited with code 3" are the kill status, points
  at `busybox log <run>` for the partial capture, and names the recovery moves: raise
  `timeout` on the call, narrow the command, or background it and poll with `waitfor`.
  A cancellation gets its own `CANCELLED` notice, distinct from a deadline.
- The `busybox_run` tool's own text got the same notices, and its default `timeout_s`
  now shares the same constant (120) instead of a literal.
- **`scripts/benchmark-pi.mjs`** — the model in the loop, not the testbench: six tasks
  (two data fits, four site builds, one requiring a served-and-stopped HTTP check), each
  with a seeded fixture and machine-graded outcome, every bash *and* `busybox_run` command
  scanned for stream merges (`2>&1`, `|&`, `&>`), the `command` escape counted per call,
  and pi's own crashes reported separately. Its first 12-session run found: a model
  escaping **every** call via the `command` prefix (fixed by rewording the env-section
  escape sentence from "when byte-exact output matters more than timing" to "rarely worth
  it: no timeline, no stream tags, no timing" — escapes then dropped to near zero); three
  `2>&1` idioms with no taught replacement (silencing noise, filtering stderr, server
  logs — each replacement now in the skills, and violations fell 8 → 3 → 1 across
  successive serve-task runs); and a TIMEOUT notice that named the session default even
  when a caller-supplied deadline fired (now it cites a budget only when the run's own
  duration says that budget killed it).
- **busybox build 2026-11-24 09:42: `json` writes, and `run -x` reports side effects.**
  `busybox json --set`/`--delete` landed — guarded JSON editing (`--value` strings,
  `--json-value` typed, `--dry-run` preview, parses first, missing parent refused exit 1,
  temp+rename) — the hand-rolled python-one-liner class for editing documents is now one
  applet call, and the always-on skill's instead-of table says so. `json` moved from
  read-only to write-on-`--set` in the busybox-applets classification (fourth caveat in
  the R list). `run -x/--effects` reports files created/changed/removed under the run's
  cwd; the JSON payload carries `effects: [{op, path, size}]` and the busybox_run tool
  surfaces it as a compact `effects: +new.txt, -old.txt, ~mod.ts` line (capped at 8, the
  scan's truncation named). Verified against the build: effects print in `--format json`
  only — text mode has no effects section, an upstream gap recorded in the contract, so
  the bash timeline path cannot see them yet. Also verified fixed upstream: `unzip -d`
  extracts correctly now (the plugin's system-unzip-first extraction stays, on purpose).
  Re-verified still open: the JSON payload lacks `idle`.
- **The 120s silence watchdog** (`run -W`, adopted by default): a command that produces
  no output at all is killed and reported `idle=true` — a *hang*, not slow work — even
  when the deadline was raised. The result carries a third notice, `IDLE — not a
  failure of the command and not a timeout`, naming the most common cause (a command
  reading stdin gets no EOF under the pty) and pointing at the capture. Same budget
  honesty as the deadline notice: the number it cites must match the run's duration.
  `busybox_run` applies the same watchdog, and detects its signature in this build
  (stopped, no exit code, no timeout — the JSON payload does not report `idle`; the text
  header does — an upstream gap). `PI_MANAGED_TOOLS_IDLE=<seconds>` overrides; `0`/`off`
  disables. No watchdog where there is no deadline: `!` commands and fully escaped calls
  stay in their owner's hands.
- **The view-correctness guard** (`src/guard.ts`): a stream merge at the command's
  *tail* — the last two lines, the last ~24 characters of each, the reflex zone the
  benchmark measured — is now refused *before the command runs*. The blocked call returns
  the rewrite (`>/dev/null` for one stream, `[err]` lines or `busybox log --stream
  stderr --match`, `>srv.log 2>srv.err &` for servers) and the override marker:
  append `# pitime-safe` and say why, and the result then states that its `[out]`/`[err]`
  tags are not evidence. A merge buried deep inside a script the model authored is out of
  scope by design — a rule that nags on first-order scripting gets disabled by its users.
  `busybox_run`'s `shell` argument gets the same guard. `PI_MANAGED_TOOLS_GUARD=off`
  disables it.
- **Results now state their own holes.** A command that discards stdout or stderr
  (`>/dev/null`, `2>/dev/null`), leaves a process in the background, or runs fully
  unwrapped via the `command` prefix earns a note on its result naming exactly what the
  model cannot know from it — the timeline shows what arrived; it cannot show what was
  thrown away, and saying so is what makes the remaining picture correct.
- **busybox 0.6.0 (279 applets, up from 276): nanosecond stamps and command metadata.**
  The wrapper now passes `--stamp-ns` — every timeline line is `[00000.005868042 out]`,
  zero-padded, two same-microsecond events distinguishable — while the parser accepts both
  ns (9-digit) and old µs (6-digit, leading-space) shapes, so captures re-read through
  `busybox log` still parse. `run --format json` now reports what the command *did*:
  `cpu_user_ms`/`cpu_sys_ms`, `max_rss_kb`, `binary`, `dropped_bytes`, `final_newline`,
  `cwd_start`, `argv`, `replay` — and `busybox_run` surfaces the interpretation-changing
  ones (cwd, cpu, rss, idle, binary, dropped bytes, missing trailing newline) on a `meta`
  line of its result. Three new agent applets, documented and classified: `mark NAME`
  (named landmarks in a run's timeline, `busybox log <R> --marks`; its only write is the
  run's own marks artifact), `outline FILE` (definitions with line, byte offset and
  version — the index `peek`/`busybox_replace` work from), and `patchapply` (apply a
  unified diff with every hunk verified first, `-c PATH=HASH` refuses on drift, `-n`
  dry-run — the mutating partner of `patchcheck`). New `run` flags documented: `-W`
  idle timeout, `-C` capture limit, `-d` child cwd. Installing a local build on macOS now
  requires `codesign -f -s -` after the copy — an unsigned or stale-signature binary
  gets SIGKILL at exec (this bit the session that installed it: re-signing fixed it).
- **The human's `!` commands now run through the wrapper** (pi's `user_bash` hook,
  option 2 from its documented contract: hand back `createLocalBashOperations()` with the
  command wrapped inside). `-q --pty-split` passthrough: live streamed output, the
  unbuffered environment, artifacts for `busybox log` — but no timeline, no run header,
  no view budget and no deadline, because the reader is a person who owns the command.
  The `command ` escape falls through to pi's plain path;
  `PI_MANAGED_TOOLS_USER_WRAP=off` restores the plain path entirely.
- **Common-sense nudges, each verified against the harness before being taught.** Two
  environment facts now stated every turn: each bash call starts fresh in the session's
  cwd (`cd` does not persist — checked), and a command that reads stdin gets no EOF here
  because its stdin is an open pty (`head -1` sat until the deadline, zero bytes —
  measured), so it must be fed (`cmd < file`, `printf … | cmd`, a heredoc).
- **Three more ways an exit code lies, named on the result.** A pipeline's exit is the
  *last stage's*: ending in `head`/`tail` means the command was SIGPIPE'd and its status
  is unknowable; ending in `grep` means 1 is "no match", not failure; and a `|| true`
  masks whichever segment it follows. Each earns a one-line note stating whose exit code
  the header shows.
- The one-second pre-emption of pi's deadline lives in the extension only now, emitted
  verbatim by `wrap.ts`; it was being applied twice (`--timeout N-2`), found by the
  testbench's new `timeout-default` scenario (18 scenarios, 104 checks).

## [0.21.0]

**A testbench, and the five bugs it found.** `npm run testbench` drives the installed
extension through pi's real bash engine and the real busybox — no model in the loop — over
17 scenarios (92 checks): quoting, pty buffering, truncation, parallel runs, cancellation,
timeouts, verbosity, file reads/edits, extraction, retention and the PATH/applet wiring.
Every scenario runs in its own process and its own scratch agent directory (with a space in
the path, on purpose), so a failure is a bug and not a prompt misunderstanding.

- **An empty busybox silenced every command.** `busyboxAvailable()` only checked that the
  file existed, so a zero-length binary (a truncated download, a half-finished install) was
  wrapped around every bash call: the wrapper could not execute, and every command returned
  nothing at all. It now requires a non-empty file with the executable bit. This was the
  worst failure mode in the package — silent, and total.
- **Zip-based installs were broken by the applet directory.** `<agent dir>/busybox-applets`
  links `unzip`, so the plugin's own `spawnSync("unzip", …)` resolved to the packaged
  busybox — whose `unzip -d DIR` exits 0 having extracted nothing. Installing ast-grep,
  ninja or gh therefore failed with "Binary not found in archive". Extraction now looks for
  a system binary by absolute path (`/usr/bin/unzip`, then bsdtar, then the packaged busybox
  by absolute path), never through the PATH this package rewrites.
- **A truncated wrapper view gave no way back.** The wrapper's budget (48 KB) is below pi's
  own (50 KB), so pi never truncates and never offers its temp file: the model saw
  `truncated=true` and nothing else. The `tool_result` digest now names the exact command —
  `busybox log R123 --lines 4960:5000` — because the view keeps the head and the verdict is
  usually at the end.
- **`busybox_run` lost two things.** Its runs recorded no timeline, so `--stream timeline`
  answered NOT_FOUND; and a literal `match` searched stdout only, missing the diagnostic in
  stderr. It now always records `--timestamps`, and a `match` with no stream named falls
  back to stderr before reporting NOT_FOUND.
- **Run artifacts grew without bound.** `run --prune N` is silently ignored when
  `--timestamps` is set (measured: 30 runs with `-q --prune 5` leave 5 directories, the same
  30 with `-t --prune 5` leave 30), and the wrapper always asks for the timeline. A session
  left hundreds of directories behind. The extension now sweeps the artifact root itself at
  session start and every 25 wrapped commands, keeping the newest 20 and never touching a
  symlink or a directory that is not `R<number>`.

Upstream reports for the busybox repository are in `BUSYBOX-CONTRACT.md`: `unzip -d DIR`
extracting nothing, `--prune` being inert under `--timestamps`, and the timeline text view
keeping only the head (the JSON view keeps head and tail).

## [0.20.0]


- **busybox-static 0.5.0**, which closes both defects the last release reported and adds
  the missing half of "honest timing":
  - `run`'s cancellation was dead code (`bb_signals()` takes `1 << signo`, and `run`
    passed `1 << (signo - 1)`, so the handler sat on SIGHUP/SIGALRM). A SIGTERM now
    records the cancellation and returns the documented exit 3 — verified: `exit 3`,
    `cancelled=true`, no survivor.
  - a watchdog in its own process group kills the command's group when the wrapper dies
    for **any** reason, SIGKILL included. A `kill -9` of busybox no longer orphans the
    work it started, which removes the one hole the plugin could not close.
  - two concurrent runs in one artifact root no longer collide on a run id — relevant
    because pi runs bash calls in parallel.
- **Wrapped commands get a pseudo-terminal by default** (`--pty-split`: stdout on the
  pty, stderr on a pipe). Buffering was the remaining lie in the timeline: Python, Node,
  Ruby and Java block-buffer stdout on a pipe and flush at exit, so every line shared one
  timestamp. On a terminal they line-buffer, and the offsets become real — a C program that
  `printf`s three lines 1.2 s apart reported all three at `3.740564` on a pipe and at
  `0.004561 / 1.209525 / 2.414571` on the pty. That is the case the env vars cannot
  reach: Python and Ruby have switches (set anyway), C stdio, Java and Go's `bufio`
  only have the terminal. stderr is unbuffered
  either way, so it keeps its pipe and its `err` tag. `PI_MANAGED_TOOLS_PTY` selects
  `split` (default), `merged`, `raw` or `off`, and `/managed-tools pty` (or the
  `managed_tools` tool's `pty` action) changes it for a session. `isatty()` being true is
  the one behavioural change, and `off` restores plain pipes.
- **A `timing:` digest line** is appended to any bash result that ran longer than a second,
  for the model: total, line count, where output began, the longest silence, and how many
  pauses there were. It answers "where did the time go" without asking the model to diff
  300 timestamps, and the bash renderer strips it for the human.
- **`rtk` is removed.** It is no longer downloaded, updated, installed or advertised:
  summarising output is a preference rather than a pinned binary, and a proxy that
  rewrites what a command printed is the wrong default for a model that has to read diffs
  and edit files. The always-on skill now leads with the packaged binaries and points at
  `brief` for reduction; both skills lost every rtk reference (a test enforces that), and
  an existing `<agent dir>/bin/rtk` is left untouched. The registry is 24 tools.
- The wrapper keeps its deadline grace (`--timeout N-1`) even though 0.5.0 handles a
  signal correctly: it costs nothing and makes the applet the owner of the deadline.

## [0.19.0]


- **The packaged busybox moves to busybox-static 0.4.0** (276 applets, was 269), which
  brings the high-precision timeline, `brief`, deadline control and the fixes this
  plugin had worked around. `busybox-static` now tags releases with its own version
  (v0.4.0) while the assets keep the upstream build version
  (`busybox-static-1.39.0-aac079e-darwin-universal`), so the busybox entry resolves its
  asset from the release's own asset list (`assetPattern`) instead of constructing a
  name from the tag. A version recorded under the old scheme (`1.39.0-aac079e`, which
  sorts *above* 0.4.0) is treated as older by `legacyVersionPattern`, otherwise every
  installed copy would look newer than the new release forever.
- **Every bash command now runs through `busybox run --timestamps`.** The model reads
  one interleaved line per record with a microsecond offset and its stream
  (`[   0.066632 err]`), which is the ordering evidence a merged stdout/stderr block
  destroys. pi's own bash runner is reused through `createBashToolDefinition` (the
  documented override path), so exit status, cwd, shell, truncation and process-tree
  killing are unchanged.
- **The timeline is for the model only.** The re-registered `bash` tool supplies
  `renderResult`, which strips the wrapper's header, markers and per-line prefixes for
  the TUI and HTML export, keeping everything the command printed. The tool result —
  what the model reads and the session stores — keeps the timeline.
- The wrapped command carries the unbuffered environment it needs rather than exporting
  it into pi's process: `PYTHONUNBUFFERED`, `NO_COLOR`, `TERM=dumb`, `PAGER`/`GIT_PAGER`,
  `MAVEN_ARGS`, `GRADLE_OPTS`, and a generated Ruby prelude wired through `RUBYOPT` (the
  only way to set `$stdout.sync` from outside). Go and Java have no such switch; the
  timeline shows their flush boundaries instead. `PI_MANAGED_TOOLS_EXTRA_ENV` adds more.
- **Session verbosity**: `managed_tools` gains a `verbosity` action and `/managed-tools`
  a `verbosity` verb — `quiet` (6 KB view), `normal` (48 KB, default), `verbose`
  (200 KB) or `brief` (repeats collapsed through `brief`, no timeline — this build
  ignores `--brief` when `--timestamps` is set). `PI_MANAGED_TOOLS_WRAP=off` disables
  the wrapper entirely.
- Escape hatch for byte-exact output: a command (or any `&&`/`;` segment) prefixed with
  `command` runs unwrapped — a leading-only check was not enough, because a model writes
  `cd /repo && jq ...`.
- `peek`, `waitfor`, `doctor`, `brief`, `why` and `patchcheck` are linked into
  `<agent dir>/busybox-applets` (62 names). `replace`, `run`, `log`, `bench`, `check`,
  `json` and `snapshot` stay out: they execute, write, or own a generic name.
- Two of the defects recorded in `BUSYBOX-CONTRACT.md` are fixed upstream and the
  document now says so: `run --format json` is valid when the view truncates (the
  omission marker is inside the string), a zero-match `replace` answers `NOT_FOUND` with
  a message, and `--sha256` accepts the 12-character prefix `peek` prints. One remains
  and is documented with the fix: an external SIGTERM/SIGKILL to `run` leaves the child's
  process group behind.

## [0.18.1]


- Add **`BUSYBOX-CONTRACT.md`**: every argv, JSON field, exit code and payload shape
  this plugin depends on, captured from the real build and written for the
  `busybox-static` repository to keep compatible. `scripts/capture-busybox-contract.sh`
  re-captures all of it from any build (read-only, `BUSYBOX=/path` overrides the
  binary), and a test fails if the document stops naming a flag the wrapper uses.
- Three wrappers were wrong about the build, and the contract work is what found them:
  - `peek`'s `next` is `{"from_byte":N}`, not a number, so the continuation hint for a
    truncated read never rendered and the caller had to re-read from the start.
  - A zero-match `replace` answers `INVALID_ARGUMENT` with an **empty** message, not
    `NOT_FOUND`, so the text now says "(the build sent no message)" instead of
    inventing "no change".
  - A `--request` batch continues past `INVALID_ARGUMENT` and only stops on
    `STALE_INPUT`/`NOT_FOUND`, so the batch summary says "check each result" rather
    than promising that later edits were skipped.
- Two defects reported upstream in the same document, both with reproductions:
  `run --format json` is invalid JSON when the view is truncated (the head and tail
  are printed as two adjacent strings), and a spawn failure comes back as
  `exit_code:127` with no distinct wrapper status.

## [0.18.0]

- **The packaged BusyBox is now the agent-ops build: 269 applets on Darwin** (416 on
  Linux), up from 236. It carries six applets that exist for a coding agent rather
  than a shell, all sharing one contract (text by default, `--format json` with
  `"schema":1`, explicit byte budgets, `shown_bytes`/`truncated`, exit 0/1/2/3 and
  never 124 or 128+N): `peek` (numbered lines plus the file `sha256`, with a
  `--from-byte` continuation), `replace` (literal, validated-before-write, atomic,
  `--sha256` precondition, `--dry-run` diff), `run`/`log` (argv or `--shell`, separate
  stdout/stderr artifacts, bounded view, own deadline and process-group cleanup,
  retrieval by line range or literal match), `waitfor` (bounded file/TCP/unix/HTTP
  readiness) and `doctor`. `busybox --caps --format json` reports the build's real
  version, applet count and features. The other new applets (`chpst`, `column`,
  `fallocate`, `fdisk`, `free`, `fuser`, `ifconfig`, `ip`, `lsblk`, `mount`, `pgrep`,
  `pidof`, `ping`, `pkill`, `ps`, `pstree`, `readahead`, `reset`, `route`,
  `setuidgid`, `softlimit`, `top`, `umount`, `uptime`, `watch`, ...) are classified in
  the `busybox-applets` skill.
- **Three model tools over those applets**, each chosen because the built-in it
  resembles lacks exactly one property: `busybox_peek` (a read that returns the file
  version), `busybox_replace` (`edit` with a `sha256` precondition, so a stale hash is
  `STALE_INPUT` and nothing is written; `dry_run` returns a bounded diff),
  `busybox_run` (`bash` with retrievable evidence: the capture is complete when the
  view is trimmed, and a nonzero `exit_code` is the command's status, not a tool
  failure). They spawn the packaged binary and format its JSON; no guarantee (byte
  budget, `flock`, process-group cleanup, 0600 artifacts) is re-implemented in
  TypeScript. Cancelling a call sends TERM then KILL, and the applet reaps its own
  group. `read`, `edit` and `bash` remain the defaults.
- `peek`, `waitfor` and `doctor` are linked into `<agent dir>/busybox-applets` (59
  names now), so they are bare commands too. `replace`, `run` and `log` are left out:
  two of those names are generic enough for a project script to own, and all three
  mutate or execute.
- **Worked around an upstream JSON bug**: this build prints `run --format json` with
  the head and tail of a truncated view as two adjacent quoted strings, which no
  parser accepts. The metadata is intact and the capture is complete, so the wrapper
  recovers the fields from the text and points at `run_id` for the view — it never
  re-runs the command, because that would repeat its side effects. Reported upstream
  in the build repo; `peek` and `log` JSON are unaffected.
- Tests: 130 (was 100). New `tests/agentops.test.ts` covers argv building, the text
  the model reads, salvage of the broken payload, and cancellation against a stand-in
  multicall binary; the extension tests drive the three tools through the same
  stand-in. The skills test now checks the 269-applet roster.

## [0.17.0]

- **BusyBox applet names are now on `PATH`**, in a second directory after the bin
  directory: `<agent dir>/busybox-applets` holds one symlink per applet, each
  pointing at `<agent dir>/bin/busybox`, so `xxd`, `hexdump`, `sha256sum`, `unzip`,
  `timeout` and 51 more run without the `busybox` prefix. BusyBox dispatches on
  `argv[0]`, so a symlink is the only way to do this without renaming the binary.
  The default list is curated (56 applets, `CORE_APPLETS` in `src/tools.ts`): names
  where the host may lack the tool, or where the busybox flags are adequate.
  `sed`, `grep`, `find`, `awk`, `tar`, `diff`, `ls`, `cp`, `rm`, `stat`, `date`,
  `patch`, `tree` and the shells are deliberately **not** linked, so no working
  command changes meaning; they stay reachable as `busybox <applet>`.
  `PI_MANAGED_TOOLS_APPLETS=all` widens this to every applet except a never-list
  (system administration, servers, package managers, shells); `off` disables it.
- **The extension now sets `PATH` itself**, as
  `<agent dir>/bin : <agent dir>/busybox-applets : rest`, dropping any earlier
  occurrence of its own entries before prepending. pi's `getShellEnv()` prepends
  the bin directory only when it is *absent* and offers no hook for a second
  directory, so rewriting `process.env.PATH` at session start is the only way to
  reach every `bash` spawn. This also fixes the documented case where a shell rc
  appended `$HOME/.pi/agent/bin` and host binaries won for `bash`.
- The system-prompt environment section now names both `PATH` entries and states
  which names are not shadowed; `/managed-tools status` reports the applet links.
- Absolute host paths to a linked applet (`/usr/bin/xxd`) are rewritten to the bare
  name, as managed binary paths already were.
- A relative symlink target was tried first and rejected: the kernel resolves a
  relative link from the *real* directory, so under macOS `/tmp` (a symlink to
  `/private/tmp`) `..` walks through the target side and the link dangles. Links
  are absolute, and a moved agent directory is repaired by the next sync.

## [0.16.0]

- Renamed the npm package to the scoped name **`@rob-c/pi-managed-tools`**; install
  with `pi install npm:@rob-c/pi-managed-tools`. The unscoped `pi-managed-tools`
  name had one published version (0.15.1) of identical code and is deprecated in
  favour of the scope. pi's source spec drops the `@` after `npm:` — the form is
  `npm:@rob-c/pi-managed-tools`.
- Internal identifiers deliberately left alone so installed state keeps working:
  the state file stays `<agent dir>/bin/.pi-managed-tools.json`, the status key
  stays `pi-managed-tools`, and the `managed_tools` tool / `/managed-tools`
  command keep their names. Renaming the state file would orphan every installed
  version record and trigger a needless full re-download on first run.
- `USER_AGENT` now sends `@rob-c/pi-managed-tools/0.16.0`; it was also stale at
  0.15.1 while the manifest said 0.15.1, so it is now bumped in the same edit.

## [0.15.1]

- Detect a zero-length managed binary as damaged. On Linux, executing a file with no
  valid executable header falls back to `/bin/sh`, so an empty binary "runs" and
  exits 0 — the probe reported it healthy and no repair would ever be offered. macOS
  returns `ENOEXEC` instead, which is why this only surfaced on the first Linux CI
  run. `localState()` now checks the file size before trusting the probe.
- Found by the new CI matrix: the macOS job passed while the Ubuntu job failed on the
  one test that uses an empty file. First evidence this repository builds and passes
  anywhere other than the author's machine.

## [0.15.0]

- Relicensed from MIT to **GPL-2.0-only**, before the first commit so no published
  version was ever MIT. Every package this project imports is MIT, which is why the
  relicence is permissible; Apache-2.0 in a direct dependency would have blocked it.
- Add `LICENSE` (GPLv2), SPDX headers in `src/tools.ts` and `src/extension.ts`, and
  `author`/`repository`/`homepage`/`bugs` in `package.json`.
- Stop publishing `tests/` and `scripts/` in the npm tarball; they stay in the repo.
- Add `.github/workflows/test.yml` (node 22 on ubuntu and macos) and a `.gitignore`
  covering `node_modules/`, `.pi/` and `.probe/`.

## [0.14.0]

- State the CLI environment in the system prompt instead of leaving the model to
  discover it. `before_agent_start` now adds a `managed_tools_environment` section:
  that `<agent dir>/bin` is first on `PATH`, which packaged versions that means
  (read from the state file, so no extra subprocesses), that bare names are correct,
  and that multi-step logic goes in `busybox sh -c '…'` — ending with "do not spend
  a turn probing it". The string is built once per process and is stable across
  turns; pi diffs sections, so a changing one would patch the prompt every turn.
- Measured with a treadmill of six graded prompts on two models: adoption was
  12/12 and fully consistent on both, but the model established the environment
  first on only **2 of 12** runs — it probed when asked to and dived straight in
  otherwise. Stating the facts up front removes the need for that turn.
- The treadmill also caught a scoring mistake worth recording: a run that used pi's
  built-in `grep` tool looked like a miss for `rg`, but that tool is backed by the
  managed `rg` through `getToolPath()`, so it is adoption.

## [0.13.0]

- Integrate with pi's extension API instead of relying on prompt text alone.
  **`before_agent_start`** now injects the two environment rules into
  `systemPromptOptions.promptGuidelines`, so they are in the system prompt of every
  turn rather than only when a skill happens to load — verified present in the JSON
  event stream. The injection is idempotent; duplicates would be paid for every turn.
- **`tool_call`** rewrites an absolute host path for a managed binary to its bare
  name before execution: `/usr/bin/jq -r .a` runs as `jq -r .a`. Only a token in
  command position is touched (so `echo "/usr/bin/jq"` is data) and only names this
  package manages (so `/usr/bin/tar` is untouched). `PI_MANAGED_TOOLS_REWRITE=off`
  disables it; `/managed-tools status` reports how many rewrites happened.
- Proven end to end: asked to run `/usr/bin/jq --version` verbatim, the session
  printed `jq-1.8.2` — the packaged build — not the host's `1.7.1-apple`.
- A treadmill of six graded prompts re-run twice each now reports 6/6 tasks
  consistent and zero absolute-path violations, up from 4/6 before the injection.

## [0.12.0]

- The always-on skill now pins two environment rules that were previously only
  implicit: use the packaged binaries by **bare name** (never `/usr/bin/jq` or
  `/opt/homebrew/bin/gh`, which bypasses both of pi's resolution mechanisms), and
  run multi-step shell logic as **`busybox sh -c '...'`** so the shell is the same
  static ash everywhere instead of whichever bash/zsh the host resolved.
- Document exactly where `busybox sh` stops: it supports `[[ ]]`, `<(…)`, `<<<`,
  `$'…'`, `local`, `pipefail`, `${v//a/b}` and `${v:1:2}`, but not arrays,
  `${v^^}`/`${v,,}`, `read -a`, `mapfile`, `coproc` or `extglob` — for those, drop
  the prefix and let pi's own shell run the command.
- Both rules were verified by measurement, not assumed. The shell clause appended at
  the end of the description did **not** fire (the model ran a bare `for` loop);
  moved into the middle of the description it did (`busybox sh -c '…'`), and a
  follow-up asking for a bash array correctly dropped the prefix instead of writing
  a shell that cannot run it.

## [0.11.1]

- Sharpen the always-on skill after measuring real model behaviour. Four adoption
  probes in an isolated pi profile showed the model used `scc`, `ast-grep`, `fd`
  and `bat` correctly once it had loaded the reference skill, but fell back to
  `python3 -c` and `awk` for small one-liners. The always-on text now names the
  tool for those shapes explicitly — `jq` to read or query JSON, `bat -n -r A:B`
  for a line range, `gron` to explore a document — and says the preference applies
  to one-liners, not just large tasks. Both failing probes now pass.

## [0.11.0]

- Add `busybox` from [rob-c/busybox-static](https://github.com/rob-c/busybox-static):
  upstream BusyBox built static, with one universal2 macOS asset covering both
  architectures and separate Linux amd64/arm64 builds. No Windows build exists.
- BusyBox dispatches on `argv[0]`, so it is installed strictly as `busybox` and used
  as `busybox <applet>`. Renaming it breaks every applet, and
  `busybox --install -s` is called out as forbidden: inside pi's bin directory it
  would put 236 applets ahead of the real coreutils.
- `busybox` reports `v1.39.0.git` while its tags carry the build commit
  (`v1.39.0-aac079e`), so it uses the `trustTagVersion` path added for `sd` — the
  recorded version stays at the tag and a rebuild still registers as an update.
- Add a third skill, `busybox-applets`: every one of the 236 applets classified
  **R** read-only, **M** writes, **M★** destructive/system-level, or **E** runs a
  program you name, with the flags that cause the write. Its roster is asserted in
  `tests/skills.test.ts`, which fails if an applet is dropped from the doc.

## [0.10.1]

- Add a read-only vs mutating map to `managed-tools-reference`: one row per tool
  listing what cannot change state, what mutates it, and which operations are
  destructive. Every entry was taken from the installed binary's own help output,
  and the dangerous ones were exercised: `sd` rewrites files with no flag,
  `ruff format` rewrites by default while `format --check` does not, `mlr tee`
  overwrites its target, `yq -i` touches only the first file, `scc --report=PATH`
  overwrites silently, `ast-grep` writes only with `-U`/`-i` (`scan` has no
  `--fix`), `duckdb FILE` creates a database, and `agent-browser screenshot` writes
  a file even with no path.
- The always-on skill now points at that map before any writing command, and lists
  the dry-run form for the tools that mutate with no flag at all.
- `tests/skills.test.ts` fails if a tool is added without a mutation-map row, or if
  a row loses its read-only or mutating statement.

## [0.10.0]

- Add `scc` (lines of code), `duckdb` (SQL over CSV/Parquet/JSON), `miller`
  (CSV/TSV/JSON transforms, installed as `mlr`), `sd` (find and replace) and
  `difftastic` (structural diffs, installed as `difft`). All five publish assets
  for darwin/linux arm64 and x64, and every emitted asset name was verified
  against the live releases before merging.
- Add `trustTagVersion` for a release whose binary reports a version that lags its
  tag: `sd` ships `sd 1.0.0` under tag `v1.1.0`. Without it the version
  comparison would read the stale build string, decide the tool was outdated, and
  re-download it on every check. The digest already proves the asset is the
  intended one, so the tag is trusted for comparison instead.
- `difftastic` resolves to the gnu Linux build because it publishes no
  linux-arm64 musl asset; `sd` has no Windows arm64 build.
- Document two behaviours worth knowing before use: `sd` edits files in place
  unless given `-p` for a preview, and `duckdb` prints an agent-mode banner on
  every result inside pi unless given `-no-agent`.

## [0.9.1]

Fixes from a full adversarial pass over v0.9.0.

- **Per-tool failure memory.** A tool that cannot install on this host kept its
  binary missing, and a missing binary forced a full update cycle on *every*
  start. Failures are now recorded in the state file and skipped until the
  interval elapses; a success clears them. A run where everything failed still
  records those failures without advancing `checkedAt`.
- **`gron` was permanently uninstallable.** Its release predates GitHub's
  per-asset digest field, so fail-closed verification refused it forever. Tools
  can now declare `digestOptional`, which installs and reports the result as
  **unverified** — and `gron` is the only tool with that exception.
- **`agent-browser` picked the glibc build on Linux.** `file` shows the plain
  asset needs `/lib64/ld-linux` while `linux-musl-*` is statically linked, so the
  static one is now selected and runs on glibc and musl both.
- **The all-failed guard was dead code.** The extension wrote state after
  `updateTools` had already persisted, undoing the guard and deferring the next
  attempt by a full interval. The redundant writes are gone, and a `status` call
  no longer stamps `checkedAt` just because someone looked.
- **Unverified installs are visible.** Digest and verification outcome are
  persisted, and the startup notice appends `(UNVERIFIED)` — previously the
  README claimed this and the code did not do it.
- A staging file is now registered before `chmod`, so a failing `chmod` cannot
  leave an executable behind in the PATH directory.
- Skill corrections, each verified against the installed binary: `jq -C`/`-M`
  were inverted; `bat` needs `--decorations=always` when piped or the style is
  dropped; `rg --json` emits `begin`/`end` records so the jq example produced
  nulls; `yq` v4 has no `--arg` (use `env()`); `rg` skips hidden and
  gitignored files by default, which is now stated.

## [0.9.0]

- Add `agent-browser` ([vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser)),
  `ruff` and `mise`.
- `agent-browser` ships bare executables named `agent-browser-<os>-<arch>` with
  `x64` rather than `amd64`, and publishes no win32-arm64 build.
- `mise` nests its binary at `mise/bin/mise` inside a dated-tag archive
  (`mise-v2026.11.11-macos-arm64.tar.gz`).
- Record three behaviours worth knowing before this is left unattended:
  `agent-browser` needs a local Chrome/Chromium and leaves a daemon running, and
  its own `skills get core` fails on this build; `mise` is a version manager whose
  `activate` hook never runs in pi's `bash`, so only `mise exec --` sees project
  pins; `ruff` is normally pinned by the project, so `uv run ruff` should win.

## [0.8.0]

- Add `bd` ([gastownhall/beads](https://github.com/gastownhall/beads)), a
  Dolt-backed issue tracker for agents. Assets are named after the project
  (`beads_1.3.4_darwin_arm64.tar.gz`) while the binary is `bd`; Dolt is embedded,
  so the single binary is self-contained.
- Document two behaviours of `bd` that matter when it is installed automatically:
  `bd init` creates `.beads/`, **rewrites `AGENTS.md` by default** and installs
  editor/agent integrations unless told otherwise; and `bd` sends **anonymous
  usage metrics by default** (command names, version, OS — not issues or paths),
  which `DO_NOT_TRACK=1` disables. The package does not set that variable for the
  user.

## [0.7.0]

- Add `jq`, `yq`, `fzf`, `uv` and `gh`. All five ship ready-made binaries for
  linux/macos on x86_64 and arm64, plus Windows builds.
- Support releases whose asset **is** the executable, with no archive around it.
  `jq` publishes `jq-macos-arm64` and `yq` publishes `yq_linux_amd64`, so a raw
  download is staged directly and chmodded instead of being extracted.
- Strip each tool's own tag prefix when resolving versions. `jq` tags are
  `jq-1.8.2`, which the previous `^v`-only strip could not turn into `1.8.2`.
- `uv` installs both `uv` and `uvx`, which are two binaries in one archive.
- Note the sharp edges in the README and both skills: `gh` holds an OAuth token,
  `fzf` needs a TTY that pi's bash does not provide, `uv` manages Python
  toolchains outside the bin directory, `yq` here is mikefarah v4 and not
  kislyuk's Python tool, and `jq` now shadows the system copy.

## [0.6.0]

- Detect and repair bundled shims, not just the primary binary. `ast-grep` ships
  a deprecated `sg` shim that is a 398 KB binary which **execs its sibling** — it
  exits 1 the moment `ast-grep` is missing or will not run. `status` now probes
  every name an archive provides and reports the specific one that is broken
  (`sg does not execute`) or gone (`sg missing`).
- `reinstall sg` works: a provided binary name resolves to the tool that owns its
  archive, so the whole bundle is reinstalled rather than reporting an unknown
  tool.
- Installs are atomic per archive. Every target is backed up, swapped, then
  probed, and any failure restores all of them. Previously each binary was
  swapped and probed in turn, so a broken shim could leave a new `ast-grep`
  beside a dead `sg` while the install reported success.
- Probes run with the bin directory on `PATH`, which is what lets a delegating
  shim resolve its sibling.
- A missing secondary is only treated as damage when the primary is installed;
  a fresh install is not a repair.
- The always-advertised skill now states a preference order: `rtk` first to shrink
  command output, then these binaries over the system copies, plain commands
  last. It also draws the line `rtk` makes easy to miss — it returns a *verdict*
  (`rtk test`, `rtk err`, `rtk deps`) and is wrong for *content* you must read,
  since `rtk git diff` reduces a diff to `a.txt | 1 +` and `rtk err` discards
  stdout. `tests/skills.test.ts` fails if the description stops leading with
  `rtk`, or if either skill drops the verdict/content split.

## [0.5.0]

- Add a repair path: `managed_tools` takes `action: "reinstall"` and an optional
  `tool`, and `/managed-tools reinstall [tool]` does the same from the command
  line. With no tool it replaces every managed binary that is present but cannot
  execute; with a tool name it forces a fresh verified download even when the
  installed version already matches upstream.
- Detect damaged binaries. `status` now reports a tool whose file exists but
  fails to run. Version comparison alone never caught this: a truncated or
  wrong-architecture file can sit at the expected path with a plausible version
  recorded beside it.
- A forced reinstall falls back to the version recorded on disk when the release
  lookup fails, so a repair still works on a broken network.
- `updateTools` now writes the check state itself. A tool that cannot report its
  own version (`gron`) is compared against that record, so any caller that forgot
  to persist it reinstalled `gron` on every run.

## [0.4.0]

- Add `ninja`. Its macOS asset (`ninja-mac.zip`) is a universal2 binary that runs
  natively on x86_64 and arm64, so one download serves both mac architectures;
  Linux and Windows each have a separate `aarch64`/`arm64` asset. Asset names
  carry no version.
- Ship two skills. `managed-tools` is the always-advertised one: its description
  is what pi puts in every system prompt, so it names all ten tools and the
  rules for reaching for them. `managed-tools-reference` carries the exact flag
  set and worked examples for each tool at the version this package installs.
- Add `tests/skills.test.ts`, which fails if a tool is added to the registry
  without a matching section in both skills, if a description exceeds the Agent
  Skills 1024-character limit, or if the two skills disagree about versions.

## [0.3.0]

- Add `just`, `gron`, `shellcheck` and `ast-grep`. Each project names its
  release assets differently, so the registry now carries a per-tool platform
  resolver alongside the per-tool asset-name closure.
- `ast-grep` ships two commands (`ast-grep` and the deprecated `sg`); both are
  installed from the one verified archive. Only the primary command is probed
  after install, because `sg` does not answer `--version`.
- Support `.tgz` archives (`gron`) and zips on macOS/Linux (`ast-grep`).
- Handle a tool whose release build reports no version: `gron --version` prints
  `gron version dev`. Such a tool is no longer treated as a failed install, and
  its installed version is read back from the recorded state so it is not
  reinstalled on every check.
- Record installed versions in the state file alongside the latest known ones.
- `tree` is **not** managed: upstream (`Old-Man-Programmer/tree`) publishes tags
  but no release assets, so there is no binary to download.

## [0.2.0]

- Verify every download against the sha256 digest GitHub records for the
  release asset, before extracting it. Verification is fail-closed: a release
  API that cannot be reached, or an asset published without a digest, is
  reported as a failure rather than installed. `PI_MANAGED_TOOLS_ALLOW_UNVERIFIED=1`
  is the only opt-out.
- Add `bat`, `prek` and `rtk` alongside `fd` and `rg`. `fd` and `rg` back pi's
  built-in `find` and `grep` tools; the other three are reachable from `bash`
  only, and `managed_tools` reports which is which.
- Give each tool its own platform gate. `rtk` publishes no
  `aarch64-pc-windows-msvc` archive, so it is now reported as unsupported there
  instead of failing with a 404.
- Stop letting a tool with no release for the platform force a network check on
  every start, which previously made the check interval inert.
- Report per-tool support instead of one global platform verdict, so one
  unsupported tool no longer hides the others.
- Prove an install runs before reporting success: the binary is executed, and a
  binary that cannot run is rolled back to the previous copy. The old code
  reported the version it asked for, which claimed success for a dead file.
- Fix a staged executable left behind in pi's bin directory when an install
  failed, and a Windows replacement path that removed the installed binary
  before the new one was in place.
- Handle asset names that carry no version (`prek`, `rtk`), which a version bump
  must not change.

## [0.1.0]

- Keep pi's managed `fd` and `rg` binaries at the latest upstream release:
  resolve `sharkdp/fd` and `BurntSushi/ripgrep` latest releases, compare with the
  copies in pi's bin directory, and replace outdated or missing ones in place.
- Startup check on `session_start`, at most once every 12 hours (configurable),
  skipped in offline mode, reported in the TUI only when something changed.
- `/managed-tools` command and `managed_tools` tool for on-demand status and
  update; `status` reports which path pi resolves for each binary.
- darwin/linux/win32 on arm64 and x64, using the same archives pi fetches.
