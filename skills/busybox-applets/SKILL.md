---
name: busybox-applets
description: "All 279 Darwin BusyBox applets with a read-only vs mutating classification: which applets never change anything, which write, which are destructive or system-level, and which flags cause the write. Load before running any busybox applet that is not obviously an inspection command."
---

# BusyBox applets

`busybox <applet> [args]` — 279 applets in the Darwin build inside one static binary
(v1.39.0.git, project release 0.4.0).
BusyBox dispatches on **argv[0]**, so the installed file must stay named `busybox`;
if you copy or rename it, `busybox` no longer works and the new name is treated as
the applet name.

**Never run `busybox --install -s <dir>` yourself.** In pi's bin directory — which is
first on `PATH` for every bash command — that would create 279 symlinks ahead of the
real coreutils, and busybox `sed`, `grep`, `find`, `tar`, `awk` and `xxd` are not
GNU-compatible. Every later command in the session, including the other tools in
this package, would silently change behaviour.

The package already exposes a curated subset, which is why some of these applets are
bare names: `<agent dir>/busybox-applets` holds a symlink per applet in `core`
(62 of them — `xxd`, `hexdump`, `od`, `strings`, `sha*sum`, `base64`, `gzip`,
`unzip`, `cpio`, `dpkg-deb`, `rpm2cpio`, `timeout`, `setsid`, `nproc`, `realpath`,
`seq`, `nl`, `paste`, `ts`, `peek`, `waitfor`, `doctor`, `brief`, `why`, `patchcheck`, ...),
and it sits on `PATH` *after* `<agent dir>/bin` so the dedicated builds still win. `sed`, `grep`, `find`, `awk`, `tar`, `diff`, `ls`,
`cp`, `rm`, `stat`, `date`, `patch`, `tree` and `sh` are deliberately left out: use
`busybox <applet>` for those. `replace`, `run`, `log`, `bench`, `check`, `json`,
`snapshot` and `brief` are also not linked - some run a command, some write a file, and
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

Two applets decide what an agent actually *sees* on a busy machine, and they are
mutually exclusive in this build (see the note below).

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

`-R` matches literal text (not a regex) and `-B 0` means a *zero* budget, not "no limit" —
two flags whose names suggest more than they do.

Three properties decide whether a reduction is trustworthy, and all three are in the
marker: a record is shown **whole or not at all** (the budget drops records, never
truncates one); `-s` groups lines that differ only in digits, which is what actually
collapses a real log (`-d` needs byte-identical lines); and `truncated_by` says *why* the
view is short — `budget`, `selection` (everything that matched, nothing cut) or
`record_size`. `-F json` carries the same numbers plus a summary sentence and `hints[]`
naming the flag that would change the answer. The full flag set and worked examples are in
`managed-tools-reference`.

**`--timestamps` wins over `--brief` here**: `busybox run -t -b both` prints the timeline and
ignores the brief flags entirely, because the timeline branch is taken first. Pick one.

## Agent-facing applets

Fifteen applets exist for a coding agent rather than for a shell. They share one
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
| `peek FILE -l A:B` or `-a STR` | numbered lines *and* the file's `sha256` version, taken from the bytes it printed; continues at `--from-byte N` when truncated; flags binary input instead of dumping it | invent line numbers, skip content when truncating, match a regex unless `-r` |
| `replace FILE --old S --new S` | literal replacement validated against the whole file first; `--expect N` (default 1), `--sha256` precondition, atomic write, `--dry-run` diff | chain one edit into the next, apply a partial batch, edit through a symlink without `--follow`, or coordinate with an editor that ignores `flock` |
| `run -- CMD...` | exec argv verbatim (or `--shell` for a shell line), separate stdout/stderr artifacts, bounded head+tail view, own deadline and process-group cleanup; `-x/--effects` reports files created/changed/removed under the run's cwd (JSON output: `effects: [{op, path, size}]`, bounded) | record cross-stream ordering, or keep a grandchild that detaches from the process group |
| `log RUN` | re-read a captured run: `--lines`, `--match` (literal), `--context`, `--stream`, `--meta` | read anything the capture quota dropped (`capture_complete=false` says so) |
| `waitfor` | bounded readiness: `--file`, `--tcp`, `--unix`, `--http` + `--expect` | prove *application* readiness from a TCP connect, or speak `https://` (use `wget --spider`) |
| `doctor` | cwd, argv[0] resolution, shell, writable temp storage, `--deps a,b` paths | dump the environment or a variable's value |
| `brief` | reduce a log to its shape: `-s` masks digits so repeats collapse, `-o`/`-x` select, `-R` makes a record span lines, `-k` keeps records verbatim; the `[brief]` marker says what was merged and dropped | cut a record in half (the budget drops records), or treat `-R` as a regex |
| `busybox json` | query a document: `-f FILE`, `-g '.a.b[2]'`, then `-k` keys / `-t` type / `-n` count; `-c` validates (`INVALID_JSON at byte N: …`, exit 1); **write guarded**: `-g PATH --set --value STR` (or `--json-value JSON`), `-g PATH --delete`, `--dry-run` shows without writing — parses first, missing parent refused exit 1, temp+rename | parse JSON with `awk`/`sed`, read YAML as JSON, or hand-roll a python one-liner to edit a document |
| `busybox mark NAME` | name this moment in the current run's timeline (`<run>/marks`, read with `busybox log <R> --marks`); outside a run it prints | replace timestamps the model needs to compute itself |
| `busybox outline FILE` | a file's definitions with line, byte offset and a version each (`-f json`) — the index `peek`/`replace` work from | read the whole file to find where a symbol lives |
| `busybox patchapply` | apply a unified diff with every hunk verified first; `-c PATH=HASH` refuses on drift, `-n` previews, temp+rename | apply a patch whose hunks were never checked (`patch`), or skip `patchcheck` first |
| `busybox snapshot` | hash a tree in one pass (`<sha256> <bytes> <path>` per file), `-o FILE` to save, `--diff A B` to compare (`added=1 removed=0 changed=0`) | tell you *what* changed inside a file — it compares content hashes |
| `patchcheck` | check every `*.patch` in a directory parses: `ok <file>` lines and `checked=N bad=M` | prove a patch *applies* — a patch that parses but would conflict still reports `ok` |
| `busybox bench` | time a command N times with warmup: `run=1 ms=5.530 status=0` lines plus `runs= ok= failed= min_ms= median_ms= max_ms=` | account for what the command printed (it is discarded) |
| `why` | say whether an applet is in this binary and which config line decided it (`-C .config`, `-p prune list`) | work without a `.config`: with none it answers `unknown … (no GREP entry in .config)` and exits 0 |

Bare names (linked into `<agent dir>/busybox-applets`): `peek`, `waitfor`, `doctor`, `brief`, `why`, `patchcheck`. Everything else here — `replace`, `run`, `log`, `json`, `snapshot`, `bench` — needs the `busybox ` prefix; the table above writes them that way.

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
[ [[ arch ascii base32 base64 basename bc blkid brief bzcat cal cat chat cksum
clear cmp column comm crc32 cut dc df diff dirname dnsdomainname doctor du
echo egrep expand expr factor false fgconsole fgrep fold free fuser getopt
grep groups hd head hexdump hostid id iostat ipcalc join json less log logname
ls lsattr lsblk lsof lspci lsscsi lsusb lzcat man mark md5sum mkpasswd more
mountpoint mpstat netstat nl nmeter nologin nproc nslookup od outline paste patchcheck
peek pgrep pidof ping ping6 pipe_progress printenv printf ps pscan pstree pwd
pwdx readahead readlink realpath resize rev rpm2cpio scriptreplay seq sha1sum
sha256sum sha384sum sha3sum sha512sum sleep stat strings sum svok tac tail
test top tr tree true ts tsort tty ttysize uname unexpand uptime usleep
uuencode uuidgen vmstat volname waitfor wc which whoami whois why xxd xzcat
yes zcat
```

Four caveats inside "read-only": `busybox xxd -r` only prints (it cannot write back),
`busybox find` is read-only **only** with its default `-print`, `busybox mark` writes
only the current run's own marks artifact (read it back with `busybox log <R> --marks`),
and `busybox json` is read-only until `--set`/`--delete` — those rewrite the document
(temp+rename, parsed first; a missing parent path is refused, exit 1).

## Writes files or state (M)

| applet | what it writes | how |
|---|---|---|
| `add-shell` | `/etc/shells` | appends each argument |
| `awk` | files anywhere | `print > file`, `>> file`, `system()` |
| `bootchartd` | `/var/log/bootchart.tgz` | `start`, `stop`, `init` |
| `chattr` | inode attributes | `-,+,=attr`, `-R` |
| `chgrp` `chmod` `chown` | ownership and mode bits | normal form, `-R` |
| `dos2unix` | the file, in place | any file argument |
| `dpkg-deb` | extracted tree | `-e DIR`, `-x DIR`, `-X DIR` |
| `fallocate` | allocates blocks in a file | `-l LEN`, any file argument |
| `fatattr` | FAT attributes | `-/+rhsvda` |
| `flock` | lock file (created if absent) | `FILE`, `FILE -c PROG` |
| `fsync` | flushes blocks (no content change) | any file argument |
| `link` | new hard link | `FILE LINK` |
| `ln` | links; removes an existing target | `-f`, `-b` |
| `logger` | syslog | always writes |
| `lpr` | print queue | any file argument |
| `mesg` | terminal write permission | `y` / `n` |
| `mkdir` `mkfifo` `mknod` `mktemp` | new filesystem entries | normal form, `-p`, `-m` |
| `nc` | hex-dump file | `-o FILE` |
| `nohup` | `nohup.out` | when stdout is a tty |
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
| `time` | result file | `-o FILE`, `-a` |
| `touch` | creates/updates timestamps | any file argument |
| `uniq` | truncated output file | second positional `OUTFILE` |
| `unix2dos` | the file, in place | any file argument |
| `uudecode` | output file | `-o FILE` |
| `wget` | downloads into cwd | `URL`, `-O FILE`, `-P DIR` |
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
| `unzip` `unxz` `unlzma` `gunzip` `xz` `gzip` `bzip2` `bunzip2` `lzma` `lzop` | write output and **delete the input** unless `-k` | `-f` forces overwrite; `-c`/`-t` are read-only |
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

The agent-facing `run` applet belongs here too: it execs whatever follows `--`, or a
shell line with `--shell`, and keeps the output in artifacts. `bench` runs its command
N times and `check` runs the cases in its table, so both are E. `chpst`, `envuidgid`,
`setuidgid` and `softlimit` also run a program, with a changed uid/gid or limits.
`watch` runs its command repeatedly, so its effect is not once.

## BusyBox is not GNU

Before reaching for an applet that shadows a GNU tool, remember the flag gaps:
`grep` has no `-P`, `find` has no `-printf`, `sed -i` exists but `sed` lacks many
GNU extensions, `tar` has no `--exclude-from` in the same form, `xxd` accepts one
FILE, `ls` has no `--color=auto` nuance. When the GNU-compatible tool exists in
this package (`rg`, `fd`, `bat`, `jq`, `scc`, `difft`), use it instead.
