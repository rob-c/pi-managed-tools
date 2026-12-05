---
name: busybox-applets
description: "All 311 Darwin BusyBox 0.8.2 applets with a read-only vs mutating classification, plus agent applets (ast, index, sqlite, lua, json/yaml/toml/dotenv/xml, writefile, job, fswatch, http, cert, codec, semver, ports, procinfo, brief, waitfor). Load before running unfamiliar applets or checking write flags."
---

# BusyBox applets

`busybox <applet> [args]` — 311 applets in the Darwin build inside one static binary
(v1.39.0.git, project release 0.8.2; older 0.7.0 builds have 286 applets).
BusyBox dispatches on **argv[0]**, so the installed file must stay named `busybox`;
if you copy or rename it, `busybox` no longer works and the new name is treated as
the applet name.

**Never run `busybox --install -s <dir>` yourself.** In pi's bin directory — which is
first on `PATH` for every bash command — that would create 311 symlinks ahead of the
real coreutils, and busybox `sed`, `grep`, `find`, `tar`, `awk` and `xxd` are not
GNU-compatible. Every later command in the session, including the other tools in
this package, would silently change behaviour.

The package already exposes a curated subset, which is why some of these applets are
bare names: `<agent dir>/busybox-applets` holds a symlink per applet in `core`
(74+ of them — `xxd`, `hexdump`, `od`, `strings`, `sha*sum`, `base64`, `gzip`,
`zstd`/`unzstd`/`zstdcat`, `uncompress`, `unlzop`/`lzopcat`, `unzip`, `cpio`,
`dpkg-deb`, `rpm2cpio`, `timeout`, `setsid`, `nproc`, `realpath`, `seq`, `nl`,
`paste`, `ts`, `peek`, `waitfor`, `doctor`, `brief`, `why`, `patchcheck`, `semver`,
`codec`, `codestat`, `procinfo`, `cert`, `ports`, plus `tree` on builds with `tree-flags`),
and it sits on `PATH` *after* `<agent dir>/bin` so the dedicated builds still win. `sed`, `grep`, `find`, `awk`, `tar`, `diff`, `ls`,
`cp`, `rm`, `stat`, `date`, `patch` and `sh` are deliberately left out: use
`busybox <applet>` for those. `replace`, `writefile`, `run`, `log`, `job`, `bench`, `check`, `json`,
`yaml`, `toml`, `dotenv`, `xml`, `lua`, `sqlite`, `http`, `zip`, `ast`, `index`, `fswatch` and
`snapshot` are also not linked — some run a command, some write a file, and
the rest are names a project script or another tool already owns. `PI_MANAGED_TOOLS_APPLETS=all` widens the linked set and `off` disables it.

Prefer the dedicated tools where they exist: `rg` over `busybox grep`, `fd` over
`busybox find`, `bat` over `busybox cat`, `jq` over `busybox awk`, `diff`/`difft`
over `busybox diff`, `scc` over `busybox wc`-loops. Use busybox for the applets
nothing else covers (`hexdump`, `xxd`, `unzip`, `gzip`, `patch`, `cpio`, `dpkg-deb`,
`date`, `hostname`, `sha*sum`).

Legend: **R** never changes state · **M** writes files or state · **M★**
destructive, irreversible or system-level · **E** runs a program you name, so its
effect is whatever that program does.

## Output shapes: timeline and brief

Two applets decide what an agent actually *sees* on a busy machine, and on builds with `timeline-brief` they can now be combined (`busybox run -t --brief both` collapses repeats while keeping timestamps and printing `[timeline-brief] lines_in=… shown=… collapsed=…`; on older 0.7.0 builds `--timestamps` wins over `--brief`).

`busybox run --timestamps` (`-t`) prints one interleaved line per record — dmesg style — with a
microsecond offset from process start and the stream it arrived on:

```
[0.011354 out] ok 1
[0.066632 err] FAILED test_x
[0.128234 out] done
```

(Unpadded since busybox-static 0.6.1; an older build pads the number, `[   0.011354 out]`. With `-n` the fraction is nine digits. A bash result shows `[= out]` for a line at the same offset as the one above.)

Read it as ordering evidence: a warning that lands *before* a failure was printed
before it, and a burst of lines sharing one timestamp is a writer that flushed at exit
(Python without `PYTHONUNBUFFERED`, Java's `System.out`, Ruby's `$stdout`, a `bufio`
writer in Go). `log RUN --stream timeline` replays the same view from the artifacts, and
`log RUN --stream timeline --format json` returns `timeline: [{us, stream, text}]` plus
`started_unix_us`.

`brief` reduces line-oriented output to a bounded view without inventing or eliding
bytes inside a record: identical records collapse to `Nx <first line>`, `-R` makes a
record span lines (a stack trace stays one record), `-o`/`-x` select, `-c`/`-t`/`-m`
group, and its own `[brief] lines_in=… records=… merged=… truncated_by=…` marker line
reports what it did. `busybox run --brief stdout|stderr|both` pipes a stream through `brief -d`,
and `--brief-json` puts brief's schema-1 payload in the view instead of text.

`-R` matches literal text by default (add `-E/--regex` to match POSIX ERE regexes in `-o`, `-x`, `-k` and `-R`), `--strip-ansi` strips ANSI escapes before matching/grouping, `--head-tail` keeps 75% head and 25% tail when budget cuts, and `-B 0` means a *zero* budget, not "no limit".

Three properties decide whether a reduction is trustworthy, and all three are in the
marker: a record is shown **whole or not at all** (the budget drops records, never
truncates one); `-s` groups lines that differ only in digits, which is what actually
collapses a real log (`-d` needs byte-identical lines); and `truncated_by` says *why* the
view is short — `budget`, `selection` (everything that matched, nothing cut) or
`record_size`. `-F json` carries the same numbers plus a summary sentence and `hints[]`
naming the flag that would change the answer. The full flag set and worked examples are in
`managed-tools-reference`.

**`--timestamps` + `--brief` (`timeline-brief`)**: builds with `timeline-brief` combine `busybox run -t --brief both` (collapsing consecutive repeats inside the timeline and appending `[timeline-brief]`); older builds take the timeline branch first and ignore `--brief`.

## Agent-facing applets

Forty-four agent-facing applets plus embedded engines and run/log features (`gnu-long-opts`, `timeline`, `pty`, `brief-json`, `error-ids`, `stamp-ns`, `idle-timeout`, `idle-cpu`, `log-query`, `run-ready`, `log-follow`, `waitfor-https`, `tree-flags`, `pcre2`, `treesitter-outline`, `tls-verify`, `run-ctl`, `timeline-brief`, `json-gron`, `tar-zstd`) are advertised by `busybox --caps --format json` (and `--caps --tools` lists every agent applet as NDJSON). They share one
contract: text by default, `--format json` on request with `"schema":1`, explicit
byte budgets, and `shown_bytes`/`truncated` always reported. `busybox --list` names them
all; `busybox --caps --format json` reports the version, applet count and the agent-ops
features this build actually carries.

| exit | meaning |
|---|---|
| 0 | success — including "read completed, output truncated": truncation is data |
| 1 | refused or failed (not found, ambiguous, stale, invalid argument) |
| 2 | usage error |
| 3 | timeout or cancellation |

Error codes appear inside the payload and decide the message: `INVALID_ARGUMENT`,
`NOT_FOUND`, `STALE_INPUT`, `AMBIGUOUS_MATCH`, `TIMEOUT`, `CANCELLED`,
`CAPTURE_INCOMPLETE`, `UNSUPPORTED`. Never 124, never 128+N.

| applet | does | does not |
|---|---|---|
| `peek FILE -l A:B` or `-a STR` | numbered lines *and* the file's `sha256` version, taken from the bytes it printed; relative spans `-l A:+N`, repeatable `-l`, asymmetric context `-b`/`-A`/`-c B:A`; continues at `--from-byte N` when truncated; flags binary input instead of dumping it | invent line numbers, skip content when truncating, match a regex unless `-r` |
| `replace FILE --old S --new S` | literal replacement validated against the whole file first; `--expect N` (default 1), `--all`/`-x all`/`-x -1` (>=1), `--sha256` precondition, atomic write, `--dry-run` diff; transactional `--request -` (`"atomic":true`, multi-file `"files": [...]`), `candidate_lines` on `AMBIGUOUS_MATCH`, near-match/whitespace/CRLF/multiline-diff hints on `NOT_FOUND`, `-r` regex backrefs `\1`–`\9`/`$1`–`$9`, `--old-file`/`--new-file`, `--lines A:B`, `--delete-lines`, `--insert-before`/`--insert-after` | edit through a symlink without `--follow`, or coordinate with an editor that ignores `flock` |
| `busybox writefile PATH` | atomic create/overwrite from `-c`, `-i FILE`/`-` (stdin) via temp+rename; `-x/--must-not-exist` (`ALREADY_EXISTS`), `-S/--sha256` CAS (`STALE_INPUT`), `-p/--mkdir`, `-m MODE`, `-n/--dry-run` | overwrite a symlink without `-L/--follow`, or silently clobber when `-x`/`-S` is set |
| `run -- CMD...` | exec argv verbatim (or `--shell` for a shell line), separate stdout/stderr artifacts, bounded head+tail view, own deadline and process-group cleanup; `-x/--effects` (text and JSON), `--ready-file`, `--run-dir`, `--no-stdin`, `--ctl` (0600 control FIFO), `--jsonl-chunks` (with `idle_ms`), `--prune-age` (quiet when 0 pruned), `-t --brief`, `--stamp us\|ns\|ms\|compact`/`--compact-stamps`/`--compact-header`, `idle`/`idle_cpu_resets`/`child_exit_ms`/`children`/`idle_wait`/`SPAWN_FAILED` | keep a grandchild that detaches from the process group |
| `log RUN` | re-read a captured run: `--lines`, `--match` (literal), `--context`, `--stream`, `--meta`, `--follow [--stream both] [--from-byte N] [--wait-for STR] [--timeout SECS]` (on live `stdout`/`stderr`/`both`/`timeline`; `--follow --wait-for` defaults to both streams), `--summary`, `--around-gap S`, `--since`/`--until`, `--sample N`, `--marks`, `--diff R1:R2`, `--diff-timeline R1:R2` | read anything the capture quota dropped (`capture_complete=false` says so) |
| `busybox job` | detached background job supervisor (`start -s/--shell`/`status`/`send`/`stop`/`list`, `-D ROOT`) backed by `run --ctl`, incremental `--from-byte`/`--from-stderr-byte`, repeatable `--wait-for` & `--wait-regex`, `wait_reason`, and live PGID `cpu_ms` | reap grandchildren that escape `run`'s process group (use the `busybox_job` pi tool inside pi) |
| `waitfor` | bounded readiness: `--file`, `--tcp`, `--unix`, `--http` (HTTP & HTTPS via in-tree TLS) + `--expect`, `--glob`, `-x CMD`, `--file-match PATH --literal STR` | prove *application* readiness from a TCP connect alone |
| `doctor` | cwd, argv[0] resolution, shell, writable temp storage, `--deps a,b` paths, `--project` manifest detection, `--build` | dump the environment or a variable's value |
| `brief` | reduce a log to its shape: `-s` masks digits so repeats collapse, `-o`/`-x` select, `-R` makes a record span lines (`-E/--regex` enables POSIX ERE), `--strip-ansi`, `--head-tail`, `-k` keeps records verbatim; the `[brief]` marker says what was merged and dropped | cut a record in half (the budget drops records), or treat `-B 0` as unlimited |
| `busybox json` | query a document: `-f FILE`, `-g '.a.b[2]'`, then `-k` keys / `-t` type / `-n` count; `-c` validates (`INVALID_JSON at byte N: …`, exit 1); `--gron` / `--ungron` flatten & reconstruct; **write guarded**: `-g PATH --set --value STR` (or `--json-value JSON`), `-g PATH --delete`, `--dry-run` | read YAML as JSON (use `busybox yaml`) |
| `busybox yaml` | libyaml query/edit (`-f FILE`, `--doc N`, `-g PATH`, `-k`/`-t`/`-n`/`-c`, `--set`/`--delete`, `-F json`) | evaluate arbitrary `yq` expressions |
| `busybox toml` | TOML query/edit (`-f FILE`, `-g PATH`, `-k`/`-t`/`-n`/`-c`, `--set`/`--delete`, `-F json`) | preserve comments on rewrite |
| `busybox dotenv` | `.env` / `--ini` query/edit (`-g KEY`, `-k` keys only, `-r` redact secrets, `-c`, `--set KEY=VAL`, `--delete KEY`, `-F json`) | expand shell commands inside values |
| `busybox xml` | XML & HTML (`--html`) DOM queries via XPath or CSS `-s SELECTOR`, `--attr NAME`, `--text`, `-c`, `-F json` | execute JavaScript |
| `busybox mark NAME` | name this moment in the current run's timeline (`<run>/marks`, read with `busybox log <R> --marks`); outside a run it prints | replace timestamps the model needs to compute itself |
| `busybox outline FILE` | tree-sitter AST definitions across C/C++/Java/TS/JS/Python/Go/Rust/Bash/etc. (`--no-ast` for line heuristic) with `line`, `end_line`, `end_byte`, version (`-f json`), `-k KIND`, `-q NAME`, `-I/--imports` | read the whole file to find where a symbol lives |
| `busybox ast` | tree-sitter structural analysis across 14 languages: `def FILE SYMBOL` (preserves indentation & enclosing decorators/exports/attributes, supports `Class.method`/`Class::method`, returns `suggestions` on miss + `sha256` version), `query SEXP`, `diff OLD NEW`, `dump FILE`, `langs` | rewrite files in place (use `ast-grep` or `busybox_replace`) |
| `busybox index` | incremental SQLite FTS5 + tree-sitter workspace symbol index (`.bb-index.sqlite`): `build [DIR]`, `sym NAME`, `search QUERY`, `stats` | replace an LSP typechecker |
| `busybox patchapply` | apply a unified diff (file or piped stdin) with every hunk verified first; `-p N`, `-R/--reverse`, `-c PATH=HASH` refuses on drift, `-n` previews, multi-file JSON, temp+rename | apply a patch whose hunks were never checked (`patch`) |
| `busybox snapshot` | hash a tree in one pass (`<sha256> <bytes> <path>` per file, respects `.gitignore` unless `--no-ignore`), `-o FILE` to save, `--diff A B` | tell you *what* changed inside a file — it compares content hashes |
| `patchcheck` | check every `*.patch` in a directory parses: `ok <file>` lines and `checked=N bad=M` | prove a patch *applies* — a patch that parses but would conflict still reports `ok` |
| `busybox bench` | time a command N times with warmup: `run=1 ms=5.530 status=0` lines plus `runs= ok= failed= min_ms= median_ms= max_ms=` | account for what the command printed (it is discarded) |
| `why` | say whether an applet is in this binary and which config line decided it (`-C .config`, `-p prune list`) | work without a `.config`: with none it answers `unknown … (no GREP entry in .config)` and exits 0 |
| `busybox files` | a tree as records, respecting `.gitignore` unless `--no-ignore`: `-G/--glob`, `-X/--exclude`, `-t f\|d\|l`, `-m/--max-depth`, `-c/--changed-since T`, `-B` budget, `-A/--after PATH`, `-v/--include-vcs`; `-f json` emits one object (`records[]`, `next`), `-f ndjson` emits NDJSON | walk a tree faster than `fd`, or give you richer rows than `fd` does |
| `busybox search PATTERN [PATH...]` | POSIX ERE, `-F` literal, or `-P` PCRE2; respects `.gitignore` unless `--no-ignore`; `-i`, `-l`, `-c`, `-C N`, `-G`/`-X`, `--replace STR [--dry-run]` (atomic per-file write, `$1` captures with `-P`), `-m N`, `-B` budget; NDJSON | beat `rg` on raw speed — this is the bounded, JSON-contract, PCRE2-capable option |
| `busybox file FILE...` | identify by magic bytes, `-b` brief, `--mime` | read the extension, or look inside the file |
| `busybox csv` | `-d CHAR` delimiter, `-H/--header` (first row becomes JSON keys), `-c/--columns` 1-based or by name; TSV out, or NDJSON with `-f json` | join or aggregate — use `busybox sqlite --import`, `mlr` or `duckdb` |
| `busybox column -t` | align fields into columns (`-s` input separator, `-o` output separator) | reformat anything else — it only pads fields |
| `busybox diffstat` | `+added -removed` per file in a unified diff, then `total … files=N`; `-H/--hunks`, `-f json` or `-f ndjson` | show *where* in a file the change is — `difft` or `git diff` do that |
| `busybox check -f FILE` | run a case table (one `name\|command\|expected` per line): `ok`/`FAIL` per case, `total= passed= failed=`; `-v` shows failing output, `--list`, `--only NAME`, `-f json` | replace a test framework: no fixtures, no setup, no isolation |
| `busybox plan` | persistent task state under `.busybox-agent/plan.tsv`, atomic under a lock: `add TEXT…`, `next`, `done ID[,ID]`, `list --status todo\|doing\|done`, `status`; `-p FILE`, `-f json` | rank work or track dependencies — it is a queue, not a planner |
| `busybox checkpoint` | content-addressed file snapshots: `save PATH…` (`--tag T`), `list`, `diff PATH`, `restore PATH [--version H\|--tag T] [--dry-run]`; store in `.busybox-agent` unless `-d DIR` | revert a whole tree the way git does — it snapshots the paths you name, one file at a time |
| `busybox http` | bounded HTTP/HTTPS client (Mbed TLS 3.6) with `-X`, `-H`, `-d`, `-L`, `-i`, `-f`, `-T`, `-B`, `-o FILE`, `-F json` | replace a browser (`agent-browser`) |
| `cert` | inspect or verify X.509 certificates (`cert inspect FILE\|HOST:PORT`, `cert verify --ca CA --host HOST CERT`) via Mbed TLS | generate keys or sign certificates |
| `codec` | `url-encode`/`url-decode`/`url-parse`, `b64url-encode`/`b64url-decode`, `jwt`, `jwt-verify --secret S`, `hmac -a sha256 -k KEY` | encrypt/decrypt payloads |
| `semver` | `parse`, `compare`, `sort`, `satisfies VER RANGE` (`^`, `~`, `\|\|`, comparators) | resolve package lockfiles |
| `ports` | list listening TCP/UDP sockets with PID/process (`-a`, `-p PORT`, `--pid PID`, `-F json`) | capture packet traffic |
| `procinfo` | inspect processes (`--tree`, `--fds` with live `AF_UNIX`/`AF_INET`/`AF_INET6` socket endpoints, `-F json`, `[PID...]`) | modify or kill processes |
| `codestat` | language/LOC/comment/blank statistics respecting `.gitignore` (`--no-ignore`, `-F json`) | compute COCOMO or complexity like `scc` |
| `busybox fswatch` | watch files/dirs via kqueue/inotify (`-r`, `--once`, `--no-ignore`, `-T SECS`, `-F json`) — always bound with `--once` or `-T` | run forever in a normal bash call (use `--once -T` or `busybox_job`) |
| `busybox sqlite` | embedded SQLite 3 (JSON1 + FTS5) with `-r/--readonly`, `--tables`, `--schema`, `--import TBL=FILE` (CSV/NDJSON), `--max-rows N`, `-B BYTES`, `-F json` | query remote servers or Parquet (`duckdb`) |
| `busybox lua` | embedded Lua 5.4.7 scripting with `bb.*` helpers (`sha256`, `json_decode`/`encode`, `readfile`/`writefile`, `pcre_match`/`gsub`, `zstd_compress`/`decompress`, `sqlite_query`, `treesitter_sexp`, `glob`) — see `busybox-lua` | replace a project's own runtime |
| `busybox zip` / `zstd` | create `.zip` archives (`-r`, `-q`, `-j`, `-0..-9`); compress/decompress `.zst` (`zstd`/`unzstd`/`zstdcat`) and `busybox tar --zstd` (`.tar.zst` auto-detect) | encrypt archives |

Bare names (linked into `<agent dir>/busybox-applets`): `peek`, `waitfor`, `doctor`, `brief`, `why`, `patchcheck`, `semver`, `codec`, `codestat`, `procinfo`, `cert`, `ports`, `zstd`, `unzstd`, `zstdcat`, `uncompress`, `unlzop`, `lzopcat` (plus `tree` on builds advertising `tree-flags`). Everything else here — `replace`, `writefile`, `run`, `log`, `job`, `json`, `yaml`, `toml`, `dotenv`, `xml`, `lua`, `sqlite`, `http`, `zip`, `ast`, `index`, `fswatch`, `snapshot`, `bench`, `files`, `search`, `file`, `csv`, `column`, `diffstat`, `check`, `plan`, `checkpoint`, `outline`, `mark`, `patchapply` — needs the `busybox ` prefix; the table above writes them that way.

`busybox --caps --format json` reports the version, platform, schema, applet count
and the features this build actually has, so none of the above has to be guessed.

**Fixed in 0.4.0, still worth knowing:** `busybox run --format json` used to emit an invalid
payload when the view was truncated (head and tail printed as two adjacent quoted strings).
It now emits one string with an in-band `... [N bytes] ...` marker. On an older build, read
the scalar fields, use `log RUN` for the view, and never re-run the command to get a
parseable answer — that repeats its side effects.

## Read-only (R)

Safe for inspection. These only read input and write to stdout/stderr.

```
[ [[ arch ascii ast base32 base64 basename bc blkid brief bzcat cal cat cert chat cksum
clear cmp codec codestat column comm crc32 csv cut dc df diff diffstat dirname
dnsdomainname doctor dotenv du echo egrep expand expr factor false fgconsole fgrep file
files fold free fswatch fuser getopt grep groups hd head hexdump hostid id iostat ipcalc
join json less log logname ls lsattr lsblk lsof lspci lsscsi lsusb lzcat lzopcat man
mark md5sum mkpasswd more mountpoint mpstat netstat nl nmeter nologin nproc nslookup od
outline paste patchcheck peek pgrep pidof ping ping6 pipe_progress ports printenv printf
procinfo ps pscan pstree pwd pwdx readahead readlink realpath resize rev rpm2cpio
scriptreplay search semver seq sha1sum sha256sum sha384sum sha3sum sha512sum sleep stat
strings sum svok tac tail test toml top tr tree true ts tsort tty ttysize uname unexpand
uptime usleep uuencode uuidgen vmstat volname waitfor wc which whoami whois why xml xxd
xzcat yaml yes zcat zstdcat
```

Caveats inside "read-only": `busybox xxd -r` only prints (it cannot write back),
`busybox find` is read-only **only** with its default `-print`, `busybox mark` writes
only the current run's own marks artifact (read it back with `busybox log <R> --marks`),
`busybox search` mutates files when `--replace` is given (preview with `--dry-run`), and
`busybox json` / `yaml` / `toml` / `dotenv` are read-only until `--set`/`--delete`
(temp+rename, parsed first).

## Writes files or state (M)

| applet | what it writes | how |
|---|---|---|
| `add-shell` | `/etc/shells` | appends each argument |
| `awk` | files anywhere | `print > file`, `>> file`, `system()` |
| `bootchartd` | `/var/log/bootchart.tgz` | `start`, `stop`, `init` |
| `chattr` | inode attributes | `-,+,=attr`, `-R` |
| `checkpoint` | content-addressed copies under `.busybox-agent` (or `-d DIR`), and the files a `restore` writes | `save PATH…`, `restore PATH [--version H\|--tag T]` (`--dry-run` reports only) |
| `chgrp` `chmod` `chown` | ownership and mode bits | normal form, `-R` |
| `dos2unix` | the file, in place | any file argument |
| `dotenv` `toml` `yaml` | the config file, atomically | `--set`/`--delete` (default query modes are read-only) |
| `dpkg-deb` | extracted tree | `-e DIR`, `-x DIR`, `-X DIR` |
| `fallocate` | allocates blocks in a file | `-l LEN`, any file argument |
| `fatattr` | FAT attributes | `-/+rhsvda` |
| `flock` | lock file (created if absent) | `FILE`, `FILE -c PROG` |
| `fsync` | flushes blocks (no content change) | any file argument |
| `http` | local output file or remote state | `-o FILE`, `-X POST/PUT/DELETE` (plain `GET` to stdout is read-only) |
| `index` | `.bb-index.sqlite` workspace index | `build` (`sym`/`search`/`stats` are read-only) |
| `link` | new hard link | `FILE LINK` |
| `ln` | links; removes an existing target | `-f`, `-b` |
| `logger` | syslog | always writes |
| `lpr` | print queue | any file argument |
| `mesg` | terminal write permission | `y` / `n` |
| `mkdir` `mkfifo` `mknod` `mktemp` | new filesystem entries | normal form, `-p`, `-m` |
| `nc` | hex-dump file | `-o FILE` |
| `nohup` | `nohup.out` | when stdout is a tty |
| `plan` | `.busybox-agent/plan.tsv` and a `.lock` beside it | `add`, `done`, `-p FILE` (a create/append under `flock`) |
| `remove-shell` | `/etc/shells` | rewrites it |
| `replace` | the file, atomically | `--old/--new`, `--dry-run` to preview |
| `reset` | terminal modes and screen | any invocation |
| `snapshot` | a snapshot file | `-o FILE` (stdout without it) |
| `renice` | nice values of running processes | `PRIORITY ID`, `-p/-g/-u` |
| `run-parts` | whatever the scripts do | `DIRECTORY` |
| `rx` | received file | `FILE` |
| `script` | `typescript` + timing file | `OUTFILE`, `-a` |
| `sed` | files in place | `-i[SFX]` — without it, stdout only |
| `shuf` `sort` | output file | `-o FILE` (default stdout) |
| `split` | `PREFIX*` output files | `INPUT PREFIX`, `-b`, `-l` |
| `sqlite` | creates/modifies SQLite DB | write SQL statements (`-r/--readonly`, `--tables`, `--schema`, `:memory:` are read-only) |
| `time` | result file | `-o FILE`, `-a` |
| `touch` | creates/updates timestamps | any file argument |
| `uniq` | truncated output file | second positional `OUTFILE` |
| `unix2dos` | the file, in place | any file argument |
| `uudecode` | output file | `-o FILE` |
| `wget` | downloads into cwd | `URL`, `-O FILE`, `-P DIR` |
| `writefile` | target file, atomically via temp+rename | `-c`/`-i` (`-n/--dry-run` validates without writing; `-x`/`-S` guard) |
| `zip` | `.zip` archive | `ARCHIVE.zip FILE…` |
| `fakeidentd` | network service | daemon mode |

## Destructive or system-level (M★)

Deletes, overwrites, truncates, formats, kills, mounts, or changes the machine.
Confirm before running any of these.

| applet | what it destroys or changes | how |
|---|---|---|
| `rm` `rmdir` `unlink` | deletes files / empty dirs | `-r`, `-f`, `-p` |
| `mv` | overwrites destination | `-f` |
| `cp` | overwrites destination | `-f`, `-r`, `-a` |
| `dd` | block device or file, truncated | `of=`, `seek=`, `conv=notrunc` |
| `truncate` | truncates and creates | `-s SIZE` (`-c` only stops creation) |
| `shred` | overwrites then deletes | `-n`, `-z`, `-u` |
| `tee` | truncates every file named | any file arg (`-a` appends) |
| `tar` | creates/extracts, overwrites | `c`, `x`, `-C DIR` (`t` only lists) |
| `unzip` `unxz` `unlzma` `uncompress` `unlzop` `unzstd` `gunzip` `xz` `gzip` `bzip2` `bunzip2` `lzma` `lzop` `zstd` | write output and **delete the input** unless `-k` | `-f` forces overwrite; `-c`/`-t` are read-only |
| `patch` | rewrites targets in place | `-i DIFF`, `ORIGFILE` |
| `patchapply` | the files a patch touches, via temp+rename | applies a unified diff with every hunk verified first; `-c PATH=HASH` refuses on drift, `-n` previews |
| `ed` `vi` `hexedit` | overwrite the file on save | file argument (`vi -R` is read-only) |
| `kill` `killall` `killall5` | terminate processes | `-SIG PID`, name |
| `timeout` | signals the child | `-s`, `-k` |
| `start-stop-daemon` `svc` | start/kill supervised processes | `-S`, `-K`, `-u -d -o` |
| `date` `rdate` `hwclock` | set the system clock | `-s`, `-w`, `--systz` |
| `hostname` | system hostname | `HOSTNAME`, `-F` (`-s/-i/-d` read) |
| `sysctl` | kernel parameters | `-w`, `-p`, `KEY=VALUE` |
| `stty` | terminal/device settings | any setting arg (`-a`, `-g` read) |
| `devmem` `setconsole` `setkeycodes` `chvt` `deallocvt` `resume` `swaplabel` `fdformat` `fbset` `makedevs` `rtcwake` | devices, kernel maps, consoles, RTC alarm and sleep state | positional args, `-s SEC`, `-t TIME` |
| `microcom` `getty` | writes to a serial/tty device | `TTY` |
| `dpkg` `rpm` | install/remove packages system-wide | `-i`, `-r`, `-P` |
| `chroot` | changes root, runs `PROG` | `NEWROOT PROG` |
| `install` | copies and overwrites, sets owner/mode | always writes |
| `cpio` | extracts or creates archives | `-i`, `-o -F`, `-p DIR` |
| `fdisk` | partition table on a block device | `-l` only lists; every other mode writes |
| `mount` `umount` | mounts and unmounts filesystems | any argument (`mount` alone lists) |
| `ifconfig` `ip` `route` | interface addressing, links and routes | any mutation form (`ifconfig -a`, `ip a`, `route -n` read) |
| `pkill` `killall` | terminate processes by name | any invocation |
| `fuser` | with `-k`: kills what holds the file | `-k` (`-v`/`-u` only report) |
| `fatlabel` | FAT label on a block device | `BLOCKDEV LABEL` |
| `ftpd` `ftpput` `ftpget` `tftpd` `tftp` `telnet` `telnetd` `httpd` `inetd` `ssl_server` `tcpsvd` `udpsvd` | serve, upload or run remote-triggered commands | server/upload modes |
| `find` | deletes or runs commands | `-delete`, `-exec CMD ;` |
| `mim` | runs shell commands from a spec | `-f FILE` |
| `ash` `sh` `hush` | anything the script does | `-c SCRIPT`, script file |
| `sync` | flushes all buffers | no flags needed |
| `lpq` | cancels print jobs | `-d JOBID` |
| `lpd` | spool queue files | always writes |
| `getty` | utmp/wtmp, login | `TTY` |

## Runs a program you name (E)

Read-only *by themselves*; the effect is entirely the child's. `env`, `envdir`,
`nice`, `setsid`, `cttyhack`, `xargs` (`-a FILE` only reads), plus `find -exec`,
`awk system()`, `sed e`, `tar --to-command`, `vi !cmd`.

The agent-facing `run` and `job` applets belong here too: `run` execs whatever follows `--`, or a
shell line with `--shell`, and keeps the output in artifacts; `job` starts/stops detached background jobs. `lua` executes embedded Lua 5.4 code (including `bb.writefile`, `bb.sqlite_query`, `os.execute`). `bench` runs its command
N times and `check` runs the cases in its table, so both are E. `chpst`, `envuidgid`,
`setuidgid` and `softlimit` also run a program, with a changed uid/gid or limits.
`watch` runs its command repeatedly, so its effect is not once.

## BusyBox is not GNU

Before reaching for an applet that shadows a GNU tool, remember the flag gaps:
`grep` has no `-P`, `find` has no `-printf`, `sed -i` exists but `sed` lacks many
GNU extensions, `tar` has no `--exclude-from` in the same form, `xxd` accepts one
FILE, `ls` has no `--color=auto` nuance. Conversely, `busybox cat -A` works on macOS
where BSD `cat -A` fails (`illegal option -- A`). Avoid wrapping quoted heredocs
(`<<'EOF'` / `<<"EOF"`) inside `busybox sh -c '...'` — nested quoting is fragile (and
older `<0.8.1` `ash` builds injected `\x81` before `{`, `,`, `}` in quoted heredocs;
fixed in `0.8.1+`); run heredocs directly in plain bash. When a
GNU-compatible dedicated tool exists in this package (`rg`, `fd`, `bat`, `jq`, `scc`,
`difft`), use it instead.
