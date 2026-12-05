---
name: managed-tools
description: "Prefer this toolkit over the system binaries: it is the pinned set, first on PATH. Collapse multi-stage tasks into one `busybox_lua` call (Lua 5.4 + `bb.*`; see `busybox-lua`). Use `busybox sh -c '...'` only for short portable loops/pipelines without heredocs; run heredocs, python3/node scripts, arrays, ${v^^} or mapfile directly in plain bash. Every bash result is a `[0.012345789 out]`-prefixed ns timeline (`# pitime-raw` for unwrapped output). BusyBox applets bare on PATH (`xxd`, `hexdump`, `brief`, `peek`, `waitfor`, `doctor`, `semver`, `codec`, `ports`, `procinfo`); `sed`/`grep`/`find`/`awk`/`tar` are not. Tools: `busybox_lua`, `busybox_peek` (`A:+N`, `before`/`after`), `busybox_replace` (`edits:[{old,new}]`, `all`, `regex`, multi-file `files`), `busybox_writefile`, `busybox_job` (`wait_for` OR/`wait_regex`, liveness), `busybox_run`. Prefer rg, fd, bat, jq, gron, ast-grep, just/ninja, shellcheck, prek. Never `2>&1` at the tail. Call by bare name. Flags: managed-tools-reference. Applets: busybox-applets."
---

# Managed tools

Twenty-four binaries on `PATH`, installed and version-tracked by `pi-managed-tools`.
Their flags are fully known — load `managed-tools-reference` instead of running
`--help`.

fd 10.5.2 · rg 16.0.0 · bat 0.27.0 · just 1.59.0 · gron 0.7.1 ·
shellcheck 0.11.0 · ast-grep 0.51.3 · ninja 1.13.2 · prek 0.5.12
jq 1.8.2 · yq 4.54.3 · fzf 0.75.0 · uv 0.13.10 · gh 2.106.0 · bd 1.3.4
agent-browser 0.45.0 · ruff 0.17.6 · mise 2026.11.14
scc 4.1.0 · duckdb 2.0.1 · miller 6.23.1 · sd 1.1.0 · difftastic 0.72.0
busybox 1.39.0 (311 applets, release 0.8.2 — see busybox-applets)

## Start here

Before exploring an unfamiliar repo, spend one command on how this CLI is wired.
Skipping it is how a small model ends up with inconsistent results and blames the
code instead of the environment.

```sh
busybox sh -c 'echo "PATH0=${PATH%%:*}"; command -v rg fd jq bat scc busybox'
```

Read it as three facts, then continue:

1. **`PATH0` is `<agent dir>/bin`** → the packaged binaries are what run. If it is
   not, say so once (see *Which binary runs*) and keep using bare names anyway.
2. **Every tool resolves under `<agent dir>/bin`** → versions are the ones in the
   version list above, not the host's.
3. **`busybox` is present** → multi-step shell logic can use `busybox sh -c '…'`,
   and the applet names listed under *Which binary runs* are bare on `PATH`.

Do not re-derive this per step: once at the start is enough, and re-checking it
mid-task is how a session drifts back to `awk`/`python3 -c`.

## Order of preference

1. **These binaries over system ones** — they are the same tools, newer, and already on
   `PATH` ahead of `/usr/bin`.
2. **`brief` when output is long** — `busybox brief -d` collapses repeats without cutting
   a record in half, and `busybox_run` keeps the full capture so nothing is lost.
3. Plain commands only when you need the bytes exactly as written.

This holds for one-liners as much as for whole tasks: a 25-line excerpt is still
read with `bat`, a single JSON field is still extracted with `jq`, a directory
listing is still `fd`. Reaching for `awk`/`sed`/`python3 -c`/`cat` skips a tool
that is already installed and documented.

## Which binary runs

Use the bare name — `jq`, `gh`, `rg`, `bat`, `scc` — never an absolute path such as
`/usr/bin/jq`, `/opt/homebrew/bin/gh` or `/Users/<you>/.pi/agent/bin/rg`. The
packaged copy is already first on `PATH` in every bash call, so the bare name
resolves to it; an absolute path is how you silently pick the host's older build
(`/usr/bin/jq` is 1.7.1 on this class of machine, the packaged one is 1.8.2).

Check rather than assume: `command -v jq` should print `<agent dir>/bin/jq`.

This package sets `PATH` itself at session start —
`<agent dir>/bin : <agent dir>/busybox-applets : everything else` — so it holds even
when a shell rc appended the agent bin instead of prepending it. If `command -v jq`
still prints a host path, do not work around it with an absolute path and do not
`export PATH=…` in a command (each bash call is a fresh shell): report it and show
`/managed-tools status`.

BusyBox applet names are bare on `PATH` too — `xxd`, `hexdump`, `od`, `strings`,
`sha256sum` and the other `sha*sum`s, `base64`, `gzip`/`gunzip`/`zstd`/`unzstd`/`unzip`, `cpio`,
`dpkg-deb`, `rpm2cpio`, `timeout`, `setsid`, `nproc`, `realpath`, `seq`, `nl`,
`paste`, `ts`, `semver`, `codec`, `codestat`, `procinfo`, `cert`, `ports` (and `tree` on builds with `tree-flags`). `sed`, `grep`, `find`, `awk`, `tar`, `diff`, `ls`, `cp`, `rm`,
`stat`, `date`, `patch` and `sh` are **not** shadowed, so those keep the host
build: write `busybox sed …` when you want busybox.

One exception: an absolute path is correct when the task is to *inspect* the host
copy ("is `/usr/bin/jq` older?"). That is a deliberate comparison, not a choice of
which binary to run — say which one you are running and why.

## Shell

Use **`busybox sh`** for short, portable shell loops and pipelines without heredocs. It is
the same static ash binary on every platform this package supports, so a simple shell loop
means the same thing everywhere.

```sh
busybox sh -c 'for f in src/*.ts; do echo "$f $(wc -l < "$f")"; done'
```

busybox ash is POSIX plus extensions, so these work: `[[ ]]`, `<(…)`, `<<<`, `$'…'`,
`local`, `function`, `set -o pipefail`, `${v//a/b}`, `${v:1:2}`, `printf -v`,
`trap … ERR`, `$RANDOM`.

Do **not** wrap these in `busybox sh -c '...'` — drop the prefix and run them directly in
pi's own bash shell (`/bin/bash` on macOS, `sh`/`bash` from `PATH` on Linux):

- **heredocs (`<<'EOF'`, `<<"EOF"`) and `python3`/`node` scripts**: nested quoting breaks easily (and older `<0.8.1` `busybox ash` builds injected `\x81` into quoted heredocs — fixed in `0.8.1+`)
- arrays: `a=(1 2)`, `a+=(x)`, `declare -A`
- `${v^^}` / `${v,,}` case modification
- `read -a`, `mapfile` / `readarray`
- `coproc`, `extglob` (`@(…)`)

Quoting: pi runs your command through its own shell first, so `busybox sh -c '…'` is
nested. Keep `busybox sh -c` short, or run plain bash directly when a command needs quotes
or heredocs.

## Before anything that writes

`managed-tools-reference` carries a read-only vs mutating table for all twenty-five
tools. Check it before any command that can rewrite, delete or upload — several
mutate with **no flag at all** (`sd`, `ruff format`, `just`, `ninja`, `uv run`,
`duckdb FILE`, `agent-browser open`). Prefer the dry run: `just -n`, `ninja -n`,
`uv --dry-run`, `mise -n`, `prek run --dry-run`, `bd --readonly`,
`duckdb -readonly`, `sd -p`, `ast-grep` without `-U`.

## Every command comes back as a timeline

This is **Pi-Time**: the wrapper attaches time itself — stream, offset, deadline — to
every execution, because a plain capture cannot say which stream a line came from, when it
arrived, or how long is too long.

pi's `bash` tool is re-registered so each command runs through
`busybox run --timestamps`: one interleaved line per record, with its offset in seconds and
the stream it arrived on.

```
[0.011354789 out] ok 1
[= out] ok 2
[2.320004125 err] FAILED test_x
[8.421130000 out] done
```

`[= out]` is a line that arrived at the same offset as the one above it: within a burst
the offset is printed once, and the stream tag stays on every line. (An older build pads
the number — `[   0.011354 out]` — and it is the same field.)

That is the ordering information a merged stdout/stderr block throws away: the failure
came *after* `ok 1` and *before* `done`, and a burst of lines sharing one timestamp means
the writer flushed at exit rather than streaming. Read the offsets before concluding
anything about causality.

- The child gets a split pseudo-terminal: stdout is a tty, so Python, Node, Ruby, C
  stdio and Java line-buffer and their lines carry real intervals; stderr stays a pipe
  and keeps its `err` tag. `isatty()` is therefore **true** — a program that takes a
  different path when interactive will take it here.
- The timeline is for you. The human watching sees the same output with the prefixes
  stripped, so do not strip or re-print them yourself. A run over a second also gets a
  `timing:` line (total, where output began, the longest silence) — that is the quickest
  way to see where the time went.
- **Exact bytes need nothing from you**: what runs *inside* a command — a pipe into
  `jq`, a redirect, `sha256sum f` — sees the real bytes; only the result you read back
  carries the offsets. `command x` is just the shell builtin and runs wrapped like
  anything else. Ending a command with `# pitime-raw` returns that one result unwrapped
  (no timeline, no stream tags, no timing): almost never worth it.
- The wrapper keeps the child's exit status, cwd, shell and environment; it adds
  `PYTHONUNBUFFERED=1`, `NO_COLOR=1`, `TERM=dumb`, `PAGER=cat`, `MAVEN_ARGS=-B -ntp`,
  `GRADLE_OPTS=...console=plain` and a Ruby prelude through `RUBYOPT`, so runtimes stream
  what they can and draw no progress bars.
- A truncated view is retrievable: call the `busybox_run` tool with `{"run_id":"<R>","match":"<literal>"}` or run
  `busybox log <R> --stream timeline` in bash.
- **Never `2>&1`** (nor `>&2 2>&1`, `|&`, `2>&1 |`). It merges stderr into stdout *inside
  the child*, before the wrapper can tag anything, so every line arrives `[out]` and the
  warning you needed to see as `[err]` loses its identity — it defeats Pi-Time. The two
  streams are captured separately already: keep them separate and read the tags. Use the
  replacement, not the reflex: to silence noise, drop only the stream you do not want
  (`cmd >/dev/null` keeps stderr tagged; `cmd 2>/dev/null` keeps stdout); to filter
  stderr, run the command plainly and read the `[err]` lines, or re-read a past run with
  `busybox log <R> --stream stderr --match <literal>`; to log a background server, two
  files — `cmd >srv.log 2>srv.err &` — never `>srv.log 2>&1 &`, so a crash report in the
  log keeps its identity as stderr when you read it back. For a quiet test of a command's
  exit status, `cmd >/dev/null` is enough (its stderr stays tagged); for "is a port
  ready", `waitfor --tcp host:port` — not `lsof >/dev/null 2>&1`.
- **The guard enforces the tail reflex.** A merge at the very end of a command (last
  couple of lines) is refused *before running*: the call comes back blocked with the
  rewrite, so write the replacement instead of retrying the same text. A merge buried
  deep inside a script you authored is left alone; if you genuinely want a merge and will
  not read that output back as evidence, append `# pitime-safe` and the result will say
  its tags are not evidence.
- **Dense output is dated once, not on every line.** A listing or a summary that arrives
  in one burst comes back as `[0.012s] first line` then bare lines, with `err| ` on stderr
  and `[+0.512s]` where a gap of half a second or more matters. Sparse output keeps a full
  stamp per line. Both forms describe the same run: read `[0.012s]` as "this is when the
  burst started", not as a line-level timestamp.
- **`rg` behaves as if piped.** The pty makes ripgrep think it is on a terminal, which adds
  line numbers and file headings; the package points `RIPGREP_CONFIG_PATH` at a config with
  `--no-line-number --no-heading` so its output matches a pipe (`file:match`). A
  `RIPGREP_CONFIG_PATH` you set yourself is left alone, and `rg -n` still numbers.
- **A repeated mistake comes back as a numbered rule.** The wrapper counts refusals, deadline
  kills, silence kills and missing commands for the session, and once one of them happens
  twice it puts a line at the end of your instructions: `2× refused for waiting: never sleep
  to wait …`. Treat that line as the current best instruction and follow its exact call —
  it is there because the same mistake has already cost two turns. A single slip never
  appears, so the list is short by construction.
- **Long results are a choice, not a fate.** If a call's output is large, `managed_tools`
  with action `verbosity` and value `quiet` (6 KB view) or `brief` (repeats collapsed) keeps
  the next turns small; one huge result costs more context than it pays back, especially as
  a session gets long. The full capture stays available through `busybox_run run_id=…`, so
  nothing is lost by shrinking the view.
- **What a result cannot show, it says.** A command that discards a stream
  (`>/dev/null`, `2>/dev/null`), leaves a process in the background, or ran unwrapped
  via `# pitime-raw` gets a line on its result naming exactly what you cannot know from it.
  A pipeline ending in `grep`, `head`/`tail`, or a `|| true` mask gets a line saying whose
  exit code the header shows (grep's 1 = "no match"; `head` SIGPIPEs the command).
- **Two facts about the shell, worth knowing before they bite**: each bash call starts
  fresh in the session's cwd — `cd` does not persist between calls; and a command's stdin
  is empty: a read returns end-of-file at once, so a prompt (`[y/N]`, a password) takes
  its default or fails instead of waiting, and nobody can answer it. Put the answer in the
  command (`printf 'y\n' | cmd`, `cmd < file`, a heredoc, a `--yes` flag) or in
  `busybox_run`'s `stdin`.
- Every command has a **120s default deadline**, plus a **120s silence watchdog**: a
  command that produces *no output* for 120s is killed even under a raised deadline, and
  its result says `IDLE — not a failure of the command and not a timeout … this was a
  hang, not slow work` — never stdin (it is empty; a read ends at once), so look at a
  socket, a lock, or a child process that never exits.
  When the deadline fires the result says `TIMEOUT — not a failure of the command`: the
  command was killed for overrunning, it did not error. The partial capture is complete —
  read it with `busybox log <R>` before deciding.
- **Never wait inside a call.** `sleep 300; tail log` is **refused** (60s or more of
  `sleep` is a blocking wait), because nothing can watch or steer a call that is asleep —
  measured over 48h of sessions it was 508 calls, median 300s, and what a human most often
  presses Esc on. Wait instead with the **`busybox_job` tool** — `{"action":"start",
  "shell":"<cmd>"}`, then `{"action":"status","job":"J1","wait_for":"<line>"}`; a tool call,
  never a shell word, and typing its name in bash is refused — or in bash use
  `busybox waitfor -f PATH` / `-x "<check>"` / `-t host:port`. Raising `timeout` buys time for
  work that is *progressing*, never for a wait.
- **`python` is not on PATH here** (measured: 13 failures in 24h). Use `python3`, or
  `uv run <tool>` inside a project. `pip` likewise: `python3 -m pip`, or `uv pip`.
- **Common pitfalls measured in real sessions**:
  - **macOS BSD `cat -A` fails** (`illegal option -- A`): use `busybox cat -A`, `bat -A`, or `cat -vet`.
  - **Stale `bat` cache after an upgrade** (`binary caches ... not compatible`): run `bat cache --build` (or `bat cache --clear`).
  - **Piping long commands into `| tail` / `| sort` or running `docker build` / `gh run watch`**: buffered tails hide output until exit and external daemons use 0 local CPU, triggering the 120s `IDLE` watchdog — stream directly or use `busybox_job`.
  - **`busybox_replace` keys are `old` and `new`** inside `edits: [{old, new}]` — not `oldText`/`newText`. Re-read with `busybox_peek` (not `read`/`sed`) to refresh `sha256` after `STALE_INPUT`.
  - **`busybox_job` polling**: pass `wait_s: 60`–`110` and `wait_for` on `status` instead of rapid empty polls, and always invoke it as a tool call (JSON), never in bash.

Verbosity is per session: `managed_tools` with action `verbosity` (or
`/managed-tools verbosity`) takes `quiet` (6 KB view), `normal` (48 KB, the default),
`verbose` (49 KB, the most pi passes on) or `brief` (timeline with repeats collapsed on builds with `timeline-brief`, or repeats collapsed without timeline on older builds). `PI_MANAGED_TOOLS_WRAP=off`
turns the wrapper off entirely.

Reading a result, in the order it is laid out:

- **A first line in capitals is how it ended, when that was not the command's own exit**:
  `TIMEOUT`, `IDLE`, `CANCELLED`, `KILLED`. Nothing failed; the notice says what to do.
- **`truncated=true` means the middle is missing.** The view keeps the head and the tail
  with a `... [timeline truncated: …] ...` line between them. The line after the result
  names the omitted lines, the `busybox log <R> --stream timeline --lines A:B` that reads
  from them, and how many of them are on stderr — do not conclude "no errors" from a view
  whose omitted part holds stderr lines.
- **`pipeline stage statuses: 1 141 0`** is each stage's own exit status, in order; the
  header's `exit_code` is the last one. 141 is a stage cut off because the next one stopped
  reading (`head`), not a failure. No such line means every stage exited 0.
- **`this command ended in <dir>`** is where a `cd` left it; the next call starts back in
  the session's directory.

Three things cannot work in a bash call, because nobody can press a key: answering a
prompt (stdin is empty — put the answer in the command), a pager or an editor, and anything
that never ends (`tail -f`, `watch`, a foreground server). The last two are refused before
they run, with what to write instead. For a command that must keep running, use **`busybox_job`**: `action: "start"` with `shell` and a `wait_for` literal (or array of literals for OR matching) / `wait_regex` (add `interactive: true` for a REPL/debugger), then `action: "status"` for new output (stderr lines start `err| `; silent running polls report live process count, CPU delta, and open sockets via `procinfo`), `action: "send"` to deliver stdin/`eof`/`signal`/`resize`, and `action: "stop"` when done.

## Guarded reads, edits, writes, runs, and multi-stage Lua

Five tools wrap the packaged busybox agent applets. Each exists because the built-in
it resembles cannot do one thing:

| need | tool | why not the built-in |
|---|---|---|
| collapse a multi-stage task into one call | `busybox_lua` | embedded Lua 5.4 + 12 native C `bb.*` helpers (JSON, PCRE2, SQLite 3, tree-sitter, Zstd, SHA-256, glob, atomic `bb.writefile`) + managed-PATH `io.popen`, ~10ms startup, `effects: true` audit (see `busybox-lua`) |
| read a file you are about to edit | `busybox_peek` | returns the file sha256 with the lines; supports relative spans (`lines: "700:+45"`), asymmetric `before`/`after` around matches, and byte budgets |
| edit with a version guard | `busybox_replace` | a stale sha256 is `STALE_INPUT` and the file stays byte-identical; supports `all: true`, `regex: true` (`$1`/`\1` backrefs), multi-file atomic `files: [{path, edits}]`, `dry_run` diff, and multiline `NOT_FOUND` diff hints |
| create or overwrite a file safely | `busybox_writefile` | `must_not_exist: true` refuses clobbering (`ALREADY_EXISTS`); `sha256` guards full overwrites (`STALE_INPUT`); atomic temp+rename and `dry_run` |
| run something whose output you may need twice | `busybox_run` | stdout and stderr go to artifacts, so `run_id` retrieves lines the bounded view left out; a nonzero `exit_code` is the command status, not a tool failure |

Read with `read`, edit with `edit`, write with `write`, run with `bash` when none of those properties
matter — they are the defaults, and a versioned read costs a call you may not need.

The same applets are bare commands for shell work: `peek file -l 20:40`,
`waitfor --tcp 127.0.0.1:8080`, `doctor`, `brief -s log`, `why grep`, `semver`, `codec`,
`codestat`, `procinfo`, `cert`, `ports`. `replace`, `writefile`, `run`,
`log`, `job`, `json`, `yaml`, `toml`, `dotenv`, `xml`, `lua`, `sqlite`, `http`, `zip`, `ast`,
`index`, `fswatch`, `bench`, `snapshot`, `check`, `outline`, `mark`, `patchapply`, `files`,
`search`, `file`, `csv`, `column`, `diffstat`, `plan` and `checkpoint` are reached as
`busybox <applet>` — some because the word is too generic to put ahead of the host, some
because they write a file, some because a project script already owns the name.

Fourteen more applets exist for jobs that otherwise become a `python3 -c` one-liner or a
hand-rolled loop — reach for them before writing a script:

| instead of | use | what it gives you back |
|---|---|---|
| `sleep 5` and hope the server is up | `waitfor --tcp 127.0.0.1:8080 -T 20` or `waitfor --file-match app.log --literal READY` or `waitfor --http https://…` | ready/not-ready as an exit code (0 ready, 3 deadline) |
| `python3 -c 'import json…'` | `busybox json -f pkg.json -g '.deps.react'` (`--gron`/`--ungron`, `--set`/`--delete`) or `busybox yaml` / `busybox toml` / `busybox dotenv` / `busybox xml --html` | structured query/edit with `-F json` and guarded writes |
| finding a symbol definition or structural diff | `busybox ast def src/app.ts serve -F json` (returns body + `sha256` version) / `busybox ast diff old.py new.py` / `busybox index build && busybox index sym Foo` | tree-sitter AST across 14 languages + SQLite FTS5 workspace symbol index |
| joining CSV & NDJSON quickly | `busybox sqlite :memory: --import a=a.csv --import b=b.ndjson -F json "SELECT …"` | SQLite 3 + JSON1 + FTS5 with `--max-rows` / `-B` budgets |
| fast zero-dep scripting (`python3 -c`/`node -e` transforms) | `busybox lua -e '…'` or `busybox lua - <<'LUA'` (see `busybox-lua`) | embedded Lua 5.4.7 with `bb.*` JSON, PCRE2, SQLite, tree-sitter, Zstd, SHA-256, glob & atomic I/O |
| checking JWTs, certs, semver, ports, processes | `codec jwt`, `cert inspect`, `semver satisfies`, `ports -F json`, `procinfo --tree --fds` | structured JSON without ad-hoc parsers |
| "did that command write anything?" | `busybox_run` with `effects: true` (or `busybox run -x --format json`) | `effects: +new.txt, -old.txt` for the run's own cwd |
| `find … -newer` / a manual tree checksum | `busybox snapshot -d src -o before.txt`, later `busybox snapshot --diff before.txt after.txt` | `added=1 removed=0 changed=0` plus the paths |
| "does this patch series still parse?" | `patchcheck -d patches` | `ok <file>` lines + `checked=N bad=M` (format only, not apply) |
| applying a checked patch | `busybox patchapply -c src/a.ts=<sha256> fix.patch` | every hunk verified first; `-n` previews, drift is refused |
| timing a command by hand | `busybox bench -n 5 -w 1 -- ./build.sh` | `min_ms/median_ms/max_ms` and a status per run |
| "why is this applet missing from my build?" | `why grep --format json` | `state`, `decided_by`, and the config/prune line that decided it |
| "what CLI am I on?" | `doctor --deps git,python3` | platform, cwd, exe, shell, writable temp, dep paths — no environment dump |
| `fd -t f -x stat …` for paths with hashes and dates | `busybox files -t f -s -c 2026-11-01 -f json` | one bounded object of path records (`count`, `next` to resume with `-A`, `sha256`/`eol` per file) |
| `rg` piped into `cut` for a machine-readable outline | `busybox search -F TODO -m 5 src/` | NDJSON per match, then `{"status":"ok","matches":N}`; `-B` caps the bytes |
| `awk -F,` on a spreadsheet export | `busybox csv -H -f json data.csv` | TSV by default, NDJSON with the header as keys |
| counting a diff by hand | `git diff > d.patch; busybox diffstat d.patch` | `path +2 -1` per file and `total … files=N` |
| a todo file in the scratchpad | `busybox plan add 'wire the parser'`, then `busybox plan next` / `done 1` / `status` | `.busybox-agent/plan.tsv`, atomic under a lock: `todo= doing= done= total=` |
| hoping an edit can be undone | `busybox checkpoint save a.ts`, then `restore a.ts --dry-run` | content-addressed copies and `changed=true version=… current=…` |
| rewriting a test harness | `busybox check -v -f cases.txt` | `ok`/`FAIL` per `name\|command\|expected` case, `total= passed= failed=` |

Full flags and one worked example per applet: `managed-tools-reference`.

## Long output: timing first, reduction second

Every bash result is already a timeline, so a long run comes with its own order and
offsets; a run that took more than a second also gets a `timing:` line saying where the
time went (`3.2s total, silent 2.8s after the last line`). Read that before concluding a
command "hung" or "was slow": the silence usually names the phase.

When the *volume* is the problem, `brief` reduces a log to its shape without cutting a
record in half. Pick by the question you are asking:

| you want | command | why that flag |
|---|---|---|
| what failed | `brief -o error -o FAILED log` | selection only: every matching record, whole, nothing merged |
| what dominates this noise | `brief -s -t 10 log` | `-s` masks digits so lines that differ only by id/percent collapse (646 lines → 8 records, 33 500 B → 381 B on a pytest log); `-d` alone merges only *identical* lines and rarely fires |
| which file has the most errors | `brief -o error -c 1 -t 10 -i : log` | count instead of list; `-i :` for `path:line: error` output |
| one failure with its traceback | `brief -R FAILED log` | `-R` is a *literal* substring (no regex): the record starts at each match and runs to the next, so the trace and its summary stay one record |
| these lines verbatim | `brief -s -k FAILED log` | `-k` records are never merged |

Read the `[brief] …` marker line before trusting the view: `merged=N` is what collapsed,
`dropped_records` is what was not shown, `truncated_by=budget|selection|record_size` is
*why*, and `in_bytes` vs `bytes` is the saving. `-F json` returns the same numbers plus a
one-sentence `summary` and `hints[]` naming the flag that would change the answer.

- **Never reduce the only copy.** Keep the capture (`busybox_run`, `busybox log RUN`) and
  reduce a view of it; a reduction is a lens, not the evidence.
- **Need exact bytes** (a diff you will edit, JSON you will parse, a checksum): no `brief`.
  Use `bat --paging=never`, `git diff` or `rg`, and pipe or redirect it where it is needed.
- **One call for a run**: `busybox run -t --brief both` collapses repeats inside the timeline on builds with `timeline-brief` (on older builds `--timestamps` overrides `--brief`, so omit `-t`).
- **Unsure**: run it plainly. A re-run costs more than the tokens saved.

## Tool choice

| Instead of | Use |
|---|---|
| `find` | `fd` |
| `grep -r` | `rg` (add `--hidden -I` when hidden or gitignored files matter) |
| `cat` | `bat --paging=never` |
| regex edit of code | `ast-grep run -p '<pattern>'` (preview, then `-r`) |
| ad-hoc JSON poking | `gron`, or `jq -c` |
| guessing a task command | `just -l` then `just -n` |
| guessing a build | `ninja -t targets`, then `ninja -n` |
| eyeballing shell bugs | `shellcheck -f gcc` (advisory; never rewrite) |
| reading a line range of a file | `bat --paging=never -n -r 900:925 file` — not awk/sed/head |
| reading or querying JSON | `jq -r '.path'`, `jq -c 'select(...)'` — not python3 -c or grep |
| editing a JSON document | `busybox json -f f.json -g '.a.b' --set --json-value 42` (or `--delete`, `--dry-run` first) — guarded, no python one-liner |
| waiting for something to finish | the `busybox_job` **tool** (`{"action":"start","shell":"…"}`, then `{"action":"status","job":"J1","wait_for":"<line>"}`), or in bash `busybox waitfor -x "<check>"` / `-f PATH` / `-t host:port` — never `sleep N; tail log` (refused at 60s+) |
| patching a file from a script | `edit` (one change) or `busybox_replace` (atomic, version-guarded, all edits checked first) — a `python3 - <<PY … open(p,'w')` heredoc is for generating content, and one measured hung for 80 minutes |
| exploring an unknown JSON document | `gron file.json \| rg 'users'` |
| hand-run hooks | `prek run` (`install` mutates `.git/hooks` — confirm first) |
| a JSON/YAML fishing trip | `gron`, `jq -r`, or `yq -o json` |
| `python -m venv` + pip | `uv run <cmd>` |
| `curl` against the GitHub API | `gh api` |
| writing a picker | `fzf --filter` (interactive needs a TTY you do not have) |
| tracking work in a scratch file | `bd q` / `bd list` — but `bd init` rewrites `AGENTS.md`, so ask first |
| curl-ing a page to read it | `agent-browser read <url>`, then `open` + `snapshot` for interaction |
| `python -m py_compile` / eyeballing style | `ruff check --statistics`, `ruff format --check` |
| guessing which runtime version a repo wants | `mise exec -- <cmd>` (activation never happens in pi's bash) |
| counting lines of code | `scc .` (`--by-file`, `-f csv`) |
| awk-ing CSV or joining tables | `mlr --csv ...` or `duckdb -c "select ..."` |
| regex rewrite of many files | `sd -p` first, then `sd` (it edits in place) |
| reading a big diff | `difft --display inline` (structural, falls back to lines) |
| counting what a diff touches | `busybox diffstat d.patch` (`path +2 -1`, then `total … files=N`) |
| a todo list across turns | `busybox plan add '…'` / `busybox plan next` / `busybox plan status` — `.busybox-agent/plan.tsv`, atomic |
| keep a copy of a file you are about to rewrite | `busybox checkpoint save a.ts`, then `busybox checkpoint restore a.ts --dry-run` |
| files with hashes and mtimes in one bounded pass | `busybox files -s -f json -c 2026-11-01 -t f` (`next` in the answer resumes with `-A PATH`) |
| an applet this package links by bare name (`xxd`, `hexdump`, `sha256sum`, `unzip`, `timeout`, `nproc`, `cpio`) | just the name — it is on `PATH` |
| an applet it does not (`sed`, `grep`, `find`, `awk`, `tar`, `patch`, `tree`) | `busybox <applet>` — never `busybox --install -s` |
