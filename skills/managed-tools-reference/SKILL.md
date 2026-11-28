---
name: managed-tools-reference
description: "Exact flags and worked examples for the pinned fd, rg, bat, just, gron, shellcheck, ast-grep, ninja, prek and busybox binaries. Load before invoking any of them, especially for structural edits (ast-grep), build invocation (ninja, just) or reducing a long log (brief)."
---

# Managed tools — exact reference

Versions are fixed by `pi-managed-tools`; every flag listed exists in the
installed build and nothing else is needed.

fd 10.5.2 · rg 15.2.0 · bat 0.26.1 · just 1.59.0 · gron 0.7.1 ·
shellcheck 0.11.0 · ast-grep 0.51.3 · ninja 1.13.2 · prek 0.5.11
jq 1.8.2 · yq 4.54.3 · fzf 0.75.0 · uv 0.13.9 · gh 2.105.0 · bd 1.3.4
agent-browser 0.43.0 · ruff 0.17.6 · mise 2026.11.11
scc 4.1.0 · duckdb 2.0.1 · miller 6.22.0 · sd 1.1.0 · difftastic 0.72.0 · busybox 1.39.0

## Policy

Order: these binaries over the system ones, then `brief` when a log is long. Nothing
here decides *for* you what to keep: `brief -d` collapses identical records and `-k` keeps
the ones you name verbatim, and `busybox_run` keeps the full capture in an artifact, so a
reduction never destroys the evidence.

Precedence for every other task: `rg` over `grep`, `fd` over `find`, `bat` over
`cat`, `ast-grep` over regex on code, `gron` over ad-hoc JSON parsing, `just -l`
over guessing a recipe, `ninja -t targets`/`-n` over guessing a build step,
`shellcheck` for shell (advisory), `prek` for hooks.

## Why the bare name resolves to the packaged binary

Two independent mechanisms, and one way to defeat both.

| Mechanism | Where | Effect |
|---|---|---|
| `getShellEnv()` prepends `<agent dir>/bin` | `dist/utils/shell.js` | first entry on `PATH` for every bash call |
| `getToolPath()` checks `TOOLS_DIR` before `PATH` | `dist/utils/tools-manager.js` | pi's built-in `grep`/`find` use the managed `rg`/`fd` regardless of `PATH` |

```bash
command -v jq gh rg bat scc          # should all print <agent dir>/bin/<tool>
echo "$PATH" | tr ':' '\n' | head -1  # should be <agent dir>/bin
```

`getShellEnv()` only prepends **when the directory is not already in `PATH`**. If a
shell rc appends it (`PATH="$PATH:$HOME/.pi/agent/bin"`), the order is left alone and
a host copy can win for bash calls — while pi's built-in tools keep using the managed
ones, so the two paths diverge. Tell the user to prepend and restart pi; an
`export PATH=…` inside a bash call dies with that call, because each call is a new
`spawn(shell, [...args, command])`.

Never write an absolute binary path (`/usr/bin/jq`, `/opt/homebrew/bin/gh`) to run
work — it bypasses both mechanisms and pins the host's version forever. The only
legitimate use is deliberately inspecting the host copy for comparison.

## Read-only vs mutating

Assume a bare tool name mutates. `just`, `ninja`, `prek run`, `mise <task>`, `uv run`,
`sd`, `ruff format`, `agent-browser open`, `duckdb FILE` and any `bd` write verb all
change something with no flag needed.

Dry-run when unsure: `just -n` · `ninja -n` · `uv --dry-run` · `mise -n` ·
`prek run --dry-run` · `bd --readonly` · `duckdb -readonly` · `ast-grep` without `-U` ·
`sd -p`.

| tool | read-only | mutates (★ = destructive) |
|---|---|---|
| fd | everything | nothing itself; `-x`/`-X CMD` runs a child per result |
| rg | everything (`-r` only changes printed output) | nothing; `--pre CMD` runs a child per file |
| bat | everything, incl. `--diff` (reads git index) | `cache --build` writes `~/.cache/bat`; ★`cache --clear` deletes it; `--pager CMD` execs |
| gron | everything (`-u` prints JSON) | nothing |
| shellcheck | everything (`-f diff` prints a patch only) | nothing |
| jq | everything (1.8.2 has **no** `-i`) | nothing |
| mlr | every verb, all format flags | ★`tee FILE` overwrites; ★`split` writes/overwrites `split_*` in cwd; DSL `tee >`/`emit >`; `--prepipe CMD`; `--no-shell` disables |
| difft | everything (`--check-only` is a pure report) | nothing |
| fzf | everything, provided no `--history`/`--bind` | `--history FILE` writes; `--bind`/`--preview`/`--info-command` exec; `--listen` allows remote exec |
| scc | everything except the three below | `-o FILE`, `--format-multi`, `--report=PATH` write (bare `--report` prompts first) |
| ast-grep | `-p … -r …` only prints; `scan` has **no** `--fix` | ★`-U/--update-all` and `-i/--interactive` rewrite files |
| sd | `-p/--preview`; stdin to stdout | ★**in place by default** whenever file arguments are given |
| ruff | `check`, `check --diff`, `format --check`, `format --diff` | ★`format` rewrites by default; `check --fix`/`--unsafe-fixes`; ★`clean` deletes `.ruff_cache` |
| yq | default prints to stdout | ★`-i/--inplace` rewrites the **first file only**; ★`-s/--split-exp` creates files and dirs (cwd unless `--security-allow-write-any-path`) |
| duckdb | `-readonly`, `-c` with a plain SELECT | ★`duckdb FILE` creates or opens that db; SQL can CREATE/INSERT/COPY TO; `.shell`, `INSTALL`, `LOAD` |
| just | `-n/--dry-run`, `-l`, `-s`, `--summary`, `--dump`, `--fmt --check` | ★bare `just` runs the first recipe (arbitrary shell); `--fmt` rewrites the justfile; `--init` creates one; ★`--clean` deletes cached recipe metadata |
| ninja | `-n` (writes nothing), `-t targets`, `-t commands`, `-t query`, `-t graph`, `-t rules`, `-t deps` | ★bare `ninja` builds (outputs, `.ninja_log`); ★`-t clean`, ★`-t cleandead` delete outputs; `-t restat`, `-t recompact` rewrite the log |
| prek | `list`, `validate-config`, `validate-manifest`, `run --dry-run`, `cache dir` | `run` executes hooks (often auto-fixers); `install`/`uninstall` write or remove `.git/hooks`; `update` rewrites config revs; ★`cache clean`, ★`cache gc` delete; `self update` replaces the binary |
| mise | `ls`, `outdated`, `env`, `bin-paths`, `where`, `doctor`, `config ls`, `fmt -c`, any `-n/--dry-run` | `use`/`install` install toolchains and write config; ★`prune`, ★`uninstall --all`, ★`cache clear`, ★`implode` delete; `fmt` rewrites config; `trust`; `self-update`; ★`install-into` wipes the target path |
| uv | `pip list`, `pip freeze`, `pip tree`, `pip check`, `lock --check`, `python list`, `tree`, `--dry-run` forms | ★`run`/`sync`/`add`/`remove`/`lock` modify env and lockfile with no flag; `pip install`/`pip uninstall`; ★`venv --clear`; `python install`; `tool install`; ★`publish` (remote, irreversible); ★`cache clean`; `auth login`/`auth logout` |
| gh | subcommand decides; `gh api` is a GET unless `-f`/`-F`/`--input`/`-X` is given | `pr create`/`pr merge`, `issue`, `release`, `run rerun`, `secret set`, `auth login` (writes `hosts.yml`); ★`repo delete`, ★`release delete`, ★`cache delete`, ★`secret delete` |
| bd | `list`, `show`, `query`, `status`, `count`, `graph`, `history`, `stale`, `lint`; `--readonly` blocks writes | write verbs: `create`, `q`, `update`, `close`, ★`delete`, `comment`, `dep`, `label`; ★`init` also rewrites `AGENTS.md`; writes auto-commit by default |
| busybox | applet decides; R/M/M★ for all 236 are in `busybox-applets`. `busybox <applet>` only | ★`busybox --install -s DIR` (236 symlinks), ★`bb <mutating applet>` |
| agent-browser | `snapshot`, `get`, `read`, `vitals`, `console`, `errors` | `open`/`click`/`fill`/`type`/`eval` drive the live page; ★`screenshot` writes a file even with no path; `pdf`, `download`, `state save`, ★`close --all`; starts a background daemon |

## fd — files

`fd [opts] [pattern] [path...]` · regex by default, all entries with no pattern.

`-e EXT` · `-t f|d|l|x|e|s|p` type · `-d N` depth · `-H` hidden · `-I` no-ignore
`-L` follow links · `-g` glob pattern · `-s` case-sensitive · `-i` ignore case
`-a` absolute · `-0` NUL-separate · `-x CMD` run per result · `-X CMD` run once
`--exclude GLOB` · `--changed-within DUR`

```bash
fd -e ts . src               # pattern first: '.' = everything, then the path
fd -td -d 2                  # directories to depth 2 — the tree replacement
fd -H -I '\.env' -d 1        # hidden + ignored
fd -0 -e json | xargs -0 jq -r .name
fd -e sh -x shellcheck -f gcc # lint each match
```

`fd PATTERN PATH` — the first positional is the pattern, so a bare directory
name becomes a search term. Pass `.` to match everything in a path.

## rg — contents

`rg [opts] PATTERN [path...]`

`-i` ignore case · `-S` smart case · `-w` word · `-F` fixed string · `-n` line no
`-c` count · `-l` names only · `-o` match only · `-A/-B/-C N` context
`-t TYPE` · `-g GLOB` · `--hidden` · `-u` unrestrict (repeatable) · `-U` multiline
Skips hidden and `.gitignore`d files by default: use `--hidden -I` (or `-uu`) when a
search must see everything, or results silently go missing.
`-r REPL` · `-z` inside .gz · `--json` · `--stats` · `--files` · `--type-list`

```bash
rg -n -C2 'TODO' src
rg -l -t ts 'deprecated'
rg -F -f patterns.txt          # patterns from a file
rg --json 'x' | jq -r 'select(.type=="match") | .data.path.text' | sort -u
```

## bat — view

`bat [opts] FILE...` · always add `--paging=never` here; stdout is not a TTY.

`-p` plain · `-pp` plain + no paging · `-n` numbers · `-A` non-printing chars
`-r A:B` line range · `-H/--highlight-line N:M` highlight lines · `--diff` git diff
`-l LANG` · `--style plain,numbers,header,grid,changes` (header = filename)
`--decorations=always` — required, or style is dropped when stdout is a pipe

```bash
bat --paging=never -r 40:80 src/app.ts
bat --paging=never --diff --diff-context 3 src/app.ts   # vs git index
bat --paging=never --decorations=always --style header,numbers src/app.ts
```

`-H` is `--highlight-line`, not a filename header — use `--style header` for that.

## just — task runner

`just [opts] [recipe] [args...]`

`-l` list recipes · `--summary` names only · `-s RECIPE` show recipe source
`-n` dry run · `-f FILE` · `-d DIR` · `--set VAR VAL` · `--choose` picker

```bash
just -l                       # discover before assuming
just -s build                 # read what a recipe does
just test -- --nocapture      # args after -- reach the recipe
just -n deploy                # dry run
```

## gron — JSON to greppable

`gron [opts] [file|URL|-]`

`-u` reverse (assignments → JSON) · `-v` values only · `-s` stream JSONL
`-j` JSON stream · `-m` monochrome · `--no-sort` · `-k` skip TLS verify

```bash
gron data.json | rg 'users'
gron data.json | gron -v | rg -c .    # -v reads assignments, so pipe into it
gron -u out.gron > restored.json
```

`-v` filters *assignments* on stdin; it does not read a JSON file on its own.

## shellcheck — shell lint, advisory

`shellcheck [opts] FILES`

`-f checkstyle|diff|gcc|json|json1|quiet|tty` · `-e CODES` exclude
`-i CODES` include only · `-S error|warning|info|style` · `-s sh|bash|dash|ksh|busybox`
`-x` follow sources · `-a` include sourced warnings · `-o all` optional checks
`-P PATH` source path · `--norc` · `--rcfile FILE`

```bash
shellcheck -f gcc -S warning scripts/*.sh
shellcheck -s bash -e SC1091 -f json1 script.sh
```

Never use `-f diff` to rewrite: report findings and let the user decide.

## ast-grep — structural search and rewrite

`ast-grep run -p 'PATTERN' -l LANG [paths]` · `$VAR` = one node, `$$$` = many.

`-p/--pattern` · `-l/--lang` · `-r/--rewrite` · `-A/-B/-C N` context · `-i` interact
`--json[=STYLE]` · `--globs GLOB` (there is no `-g`) · `-A/--after N` · `-B/--before N`
`--strictness cst|smart|ast|relaxed|signature|template` · `--selector KIND`

Subcommands: `run` · `scan` (rule files) · `test` · `outline` · `lsp` · `new`

```bash
ast-grep run -p 'console.log($A)' -l ts src            # preview first
ast-grep run -p 'console.log($A)' -l ts -r 'logger.info($A)' src
ast-grep run -p 'if ($C) { $$$B }' -l go               # multi-statement body
ast-grep outline src/app.ts                            # symbols, imports, members
```

Preview without `-r`, then add `-r`. Never regex a codebase you intend to edit.

The archive also installs `sg`, a deprecated alias that **execs `ast-grep`**: it
only works while `ast-grep` is present and runnable. Use `ast-grep` in new
commands. `sg` shadows util-linux's `/usr/bin/sg` on Linux; delete
`<agent dir>/bin/sg` if you need the system one.

## ninja — build

`ninja [opts] [targets...]` · no target builds `default`.

`-C DIR` · `-f FILE` (default `build.ninja`) · `-j N` · `-k N` · `-l N` load avg
`-n` dry run · `-v` verbose · `--quiet` · `-t TOOL` subtool · `-d MODE` · `-w FLAG`

Subtools: `-t targets` · `-t commands` · `-t query TARGET` · `-t graph`
`-t compdb RULES` · `-t clean` · `-t list`

```bash
ninja -t targets all | head
ninja -n -v                   # dry run before a real build
ninja -C build -j8
ninja -t compdb cc cxx > compile_commands.json
```

`-t` ends option parsing; later flags belong to the subtool.

## prek — git hooks (pre-commit compatible, Rust)

`prek [opts] [HOOK|PROJECT]... [COMMAND]`

Commands: `run` · `install` · `list` · `init` · `update` · `prepare-hooks`
`uninstall` · `validate-config` · `validate-manifest` · `cache` · `try-repo` · `exec`

`-a/--all-files` · `--files PATH...` · `--files0-from FILE` · `--last-commit`
`--skip HOOK` · `--stage STAGE` · `-v`

```bash
prek list                     # configured hooks
prek run --all-files
prek run ruff --files src/x.py
```

`install` writes `.git/hooks` — confirm with the user before running it.

## jq — JSON

`jq [opts] FILTER [file...]` · input from stdin or files.

`-r` raw output (no quotes) · `-c` compact · `-e` exit status from filter · `-s` slurp
`-n` null input · `-j` join without newlines · `-S` sort keys · `-f FILE` filter file
`--arg k v` string var · `--argjson k v` JSON var · `--slurpfile` · `-C` colour · `-M` monochrome

```bash
jq -r '.items[].name' data.json
jq -c 'select(.level == "error")' log.jsonl
jq -e '.ok' <<< '{"ok":true}' >/dev/null && echo pass
jq -S --arg n "$USER" '. + {user: $n}' in.json
```

`-r` is the difference between usable and quoted output in a pipeline. Prefer `gron`
for exploring an unknown document and `jq` for a filter you already know.

## yq — YAML/JSON/XML

`yq [opts] EXPRESSION [file...]` · **mikefarah/yq v4** (Go). kislyuk/yq is a
different Python tool with different flags; do not mix their syntax.

`-r` raw · `-o json|yaml|props|xml|csv|tsv` output format · `-i` in place
`-e` exit status · `-N` no doc separator · `-P` pretty print · `-I N` indent
`env(NAME)`/`strenv(NAME)` read the environment (there is no `--arg`) · `-n` null input

```bash
yq '.services.web.image' compose.yaml
yq -o json '.spec' k8s.yaml | jq .replicas
yq -i '.version = "2"' chart/Chart.yaml
yq -r '.users[].email' users.yaml
```

`-i` writes the file: print first, then re-run with `-i`.

## fzf — fuzzy select

`fzf [opts]` · **needs a TTY for interactive use**, which pi's bash does not provide.
Interactive selection fails; filtering does not.

`--filter TEXT` non-interactive match · `-f` alias · `--select-1` · `--exit-0`
`-1/--first` · `-n` field index · `--delimiter` · `-q` query · `--height` · `--preview`

```bash
fd -e ts | fzf --filter auth          # works without a TTY
fd -e ts | fzf --filter auth -1        # best single match
rg -l TODO | fzf --filter '' --select-1
```

There is no pipe-friendly interactive mode: use `--filter` to narrow, or ask the user.

## uv — Python packaging

`uv <cmd>` · also installs `uvx` (run a tool without installing it globally).

`uv run` · `uvx` · `uv pip install|sync|compile` · `uv venv` · `uv add|remove`
`uv lock` · `uv sync --frozen` · `uv python install|pin` · `uv tool install`

```bash
uv run pytest -q                     # project env, no activation
uvx ruff check .                     # ephemeral tool run
uv sync --frozen                     # exactly the lockfile
uv pip compile requirements.in -o requirements.txt
```

`uv` creates Python toolchains and caches outside this bin directory. Prefer
`uv run <cmd>` so the project's own pinned version is used.

## gh — GitHub CLI

`gh <cmd>` · **credential-bearing**: it stores an OAuth token in `~/.config/gh/hosts.yml`.

`gh pr|issue|repo|run|release|api|search|auth` · `--json FIELDS` · `-q JQ`
`gh api` for anything the porcelain lacks · `GH_TOKEN` overrides stored auth

```bash
gh pr list --json number,title --jq '.[].title'
gh run list --limit 5
gh api repos/{owner}/{repo}/pulls --jq '.[].title'
gh pr diff 123
```

`gh pr diff` is content you must read as written.

## bd — issue tracker

`bd <cmd>` · gastownhall/beads, a Dolt-backed issue tracker stored in `.beads/`
in the current project. Dolt is embedded, so the single binary is enough.

Reading (safe): `list` · `show <id>` · `status` · `count` · `search TEXT` ·
`query <expr>` · `graph` · `children <id>` · `stale` · `lint` · `history <id>`

Writing: `create` · `q` (quick capture, prints only the ID) · `update` ·
`close` · `reopen` · `comment` · `note` · `dep` · `label` · `priority` · `assign`

Sync: `bd dolt push` / `bd dolt pull`

```bash
bd list --status open
bd show bd-42
bd q "login button does nothing on safari"    # prints just the new ID
bd query 'status=open priority>2'
bd graph
bd comment bd-42 --body "reproduced on main"
```

**`bd init` mutates the project.** It creates `.beads/` with a Dolt database,
**rewrites `AGENTS.md` by default**, and installs editor/agent integration files
unless given `--skip-agents` or `--stealth`. `bd setup <tool>` writes those
integration files too (`--global` writes into your home directory). Ask before
running either; prefer the read-only commands otherwise.

Not present: there is no `.beads/` until someone runs `bd init`, so an empty
`bd list` usually means "not initialised", not "no issues".

`bd` sends **anonymous usage metrics by default** (command names, version, OS —
not issues, paths or identities). Set `DO_NOT_TRACK=1` to disable it; that is the
user's call, not something to set for them.

## agent-browser — browser automation

`agent-browser <command>` — drives a real browser through a **daemon**, so the
page survives between separate invocations.

`open <url>` · `read [url]` · `snapshot` (accessibility tree with `@eN` refs) ·
`click @eN` · `fill @eN TEXT` · `type` · `press KEY` · `wait <sel|ms>` ·
`screenshot [path]` · `pdf <path>` · `eval <js>` · `close [--all]`
`get text|html|value|attr <name>|title|url|count|box|styles`
`--session NAME` · `--restore` · `session id|info` · `--profile Default` ·
`connect <port|url>` (CDP) · `chat "..."`

```bash
agent-browser open example.com && agent-browser snapshot -i
agent-browser fill @e1 "user@example.com" && agent-browser click @e2
agent-browser read https://example.com
agent-browser screenshot /tmp/shot.png
```

Snapshot first, then act on the `@eN` refs it returns — do not guess selectors.

Three things this build does not give you: it needs a local Chrome/Chromium (or an
existing browser via `connect`), it leaves a daemon running (stop it with
`close --all`), and **`agent-browser skills get core` fails** — the release binary
ships no skills directory despite what `--help` says. No win32-arm64 build.

## ruff — Python lint and format

`ruff check [paths]` · `ruff format [paths]`

`--select CODE` · `--ignore CODE` · `--fix` · `--diff` (preview) · `--unsafe-fixes`
`--output-format concise|json|github|gitlab|junit|sarif` · `--statistics` ·
`--no-cache` · `--line-length N` · `--check` (format only)

```bash
ruff check --statistics .
ruff check --diff --fix .          # preview the fix, change nothing
ruff format --check .
ruff check --select E,F --output-format json .
```

Most repositories pin ruff in their own environment. Prefer `uv run ruff ...` so
the pinned version decides the rules; use the managed copy for a quick check
outside a project environment, and never let it rewrite files the project's own
version would format differently.

## mise — dev tool and task runner

`mise <cmd>` — installs toolchains and runs project tasks. It is a **version
manager**, and pi's `bash` never sources rc files, so `mise activate` is inert
here: use `mise exec` instead.

`mise exec -- CMD` (alias `x`) · `mise run TASK` · `mise ls` · `mise current` ·
`mise env` · `mise install` · `mise use` · `mise trust` · `mise doctor` ·
`mise bin-paths` · `mise tasks`

```bash
mise exec -- node --version
mise run test
mise ls --current
mise doctor
```

Ask before `mise install`, `mise use` or `mise trust`: they write `mise.toml` and
install toolchains under `~/.local/share/mise`, outside this bin directory.
`mise exec --` is the only form that reliably picks up a project's pins from here.

## scc — lines of code

`scc [flags] [paths...]` · ignores vendor/generated files by default.

`-f/--format tabular|wide|json|json2|csv|sql|html|openmetrics` · `--by-file` ·
`-i/--include-ext` · `-x/--exclude-ext` · `--exclude-dir` · `--no-gen` ·
`-c/--no-complexity` · `--no-cocomo`

```bash
scc .
scc --by-file -f csv . | head
scc -i go,ts --no-gen .
```

## duckdb — SQL over files

`duckdb [OPTIONS] [FILENAME] [SQL]` · no filename means an in-memory database, and
CSV/Parquet/JSON are queryable directly by path.

`-c COMMAND` run and exit · `-csv` · `-json` · `-jsonlines` · `-header` · `-f FILE` ·
`-no-agent` · dot-commands via `.help`

```bash
duckdb -c "select 1"
duckdb -csv -no-agent -c "select * from 'data.csv' limit 5"
duckdb -json -c "select count(*) n from read_parquet('x.parquet')"
duckdb -c "create table t as select * from 'a.csv'; select count(*) from t"
```

Agent mode prints a banner before every result when `AI_AGENT` is set and stdout is
not a terminal — i.e. always here — so pass `-no-agent` (or `DUCKDB_AGENT_MODE=0`)
when the banner would pollute the output.

## miller — CSV, TSV and JSON

`mlr [flags] [verb] [verb options] [files...]` · with no verb it behaves like `cat`;
chain verbs with `then`.

`--csv` · `--tsv` · `--json` · `--icsv`/`--ojson` · `--c2j` · `-N` no header ·
verbs: `cut` `filter` `put` `sort` `join` `stats1` `count-distinct` `nest`
`flatten` `head` `tail`

```bash
mlr --csv cut -f name,email users.csv
mlr --c2j cat data.csv
mlr --csv filter '$qty > 10' then sort -f sku data.csv
mlr --csv stats1 -a mean -f price sales.csv
```

## sd — find and replace

`sd [OPTIONS] <FIND> <REPLACE_WITH> [FILES]...` · regex by default ·
**rewrites files in place**; with no files it filters stdin to stdout.

`-p/--preview` · `-F/--fixed-strings` · `-n/--max-replacements N` · `-f/--flags` ·
`-A/--across`

```bash
sd -p '\d+' 'N' file.txt        # preview, changes nothing
sd 'foo' 'bar' src/*.ts         # rewrites in place
sd -F 'a.b' 'a-b' file.txt      # literal, not regex
echo 'x=1' | sd 'x' 'y'
```

Always preview with `-p` first: without it the matched files are rewritten.

## busybox — 276 applets in one binary

`busybox <applet> [args]` · v1.39.0, statically linked. Dispatches on **argv[0]**, so
the installed file must stay named `busybox`.

```bash
busybox --list                 # all 276 applet names
busybox hexdump -C file.bin
busybox sha256sum file
busybox unzip archive.zip
busybox date -u +%FT%TZ
```

Per-applet read-only vs mutating classification, including which flags cause a
write, is in the `busybox-applets` skill — load it before running any applet that
is not obviously an inspection command.

**Do not run `busybox --install -s <dir>`.** In pi's bin directory (first on `PATH`)
it would put 276 applets ahead of the real coreutils, and busybox `sed`, `grep`,
`find`, `tar` and `awk` are not GNU-compatible. Prefer this package's dedicated
tools (`rg`, `fd`, `bat`, `jq`, `scc`, `difft`) and use busybox for what nothing
else covers: `hexdump`, `xxd`, `unzip`, `gzip`, `patch`, `cpio`, `dpkg-deb`,
`sha*sum`, `date`, `hostname`.

### The three pi tools, and which applet each wraps

The tools are registered by this package; `/managed-tools status` says whether the wrapper is
on and at which verbosity/pty mode.

| tool | wraps | use it when |
|---|---|---|
| `busybox_peek` (a tool, not a command) | `peek PATH --lines/--around … --format json` as its parameters | you need the file's `sha256` to guard an edit, lines around a literal match, or a byte-bounded read with a continuation cursor |
| `busybox_replace` (a tool, not a command) | the `busybox replace` applet's flags as its parameters | you have a version from `busybox_peek` and want stale-input rejection, `dry_run` diffs, and all edits validated before any write |
| `busybox_run` (a tool, not a command) | `busybox run --timestamps --pty-split --format json`'s options, and `busybox log RUN` when `run_id` is given | you need the structured record rather than the timeline: separate stdout/stderr, artifacts, `--stream timeline`, or a retrieval by `lines`/`match` |

Both `--sha256` and the tools' `sha256` accept the 12-character prefix `peek` prints. A
`match` with no `stream` searches stdout and then stderr before reporting NOT_FOUND.

### brief — reduce a log to its shape, without cutting it

`brief [OPTS] [FILE]` · stdin or a file · text by default, `-F json` for schema 1.
It reduces **records**, and a record is one line — or, with `-R STR`, every line up to the
next match, so a stack trace, a commit or a test failure is one record. A record is shown
whole or not at all: the byte budget drops records, it never truncates one.

| flag | effect |
|---|---|
| `-d` | group identical records, print `Nx <line>` |
| `-s` | group records equal **after masking digits** (implies `-d`) — the flag that fires on real logs |
| `-t N` | order groups by count, highest first |
| `-m N` | only groups seen at least N times |
| `-o STR` / `-x STR` | show only / drop records containing STR (repeatable, OR) |
| `-R STR` | a record *starts* at each line containing STR — **literal, not a regex**; `-R '^FAILED'` matches nothing |
| `-k STR` | keep records containing STR verbatim, never merged |
| `-c LIST` | group by these 1-based fields (`1`, `3-4`) and count them |
| `-f LIST` | show only these fields; `-i SEP` input separators, `-S SEP` join |
| `-q` | bare records: no `Nx ` and no `+ ` prefix (for piping on) |
| `-B N` | output budget, default 8000 bytes. Must exceed the body you want: `-B 0` shows **nothing** in this build, so use a number larger than the input for "everything" |
| `-n N` | maximum distinct records kept, default 2000 |
| `-a N` | samples per group, 1–8, printed with a `+ ` prefix so they cannot read as repeats |

```bash
brief -o error -o FAILED build.log      # the failures, whole, nothing merged
brief -s -t 10 pytest.log               # the ten most frequent shapes
brief -s -k FAILED pytest.log           # collapse repeats, keep failures verbatim
brief -R FAILED pytest.log              # each failure with its traceback and summary (literal match)
brief -o error -c 1 -t 10 -i : tsc.log  # ten files with the most errors
brief -B 500000 -q build.log | sort -u  # hand the whole body to another command (note: -B 0 shows nothing)
brief -s -F json pytest.log             # numbers, a summary sentence, and hints
```

Measured on a 646-line pytest log (33 500 B): `-s` returned 8 records in 381 B
(`merged=638`); `-d` alone left 162 records and hit the budget, because every line had a
different index. `-o error` returned the 40 diagnostic lines exactly (`truncated_by=selection`).

Two build behaviours to know before trusting a number: `-R` matches **literal** text, so an anchored pattern reports `matched=1, shown_lines=0` and shows nothing, and `-B 0` is a *zero* budget — it prints the marker and no records, even though the JSON hint calls it "no limit". Verify with the marker rather than the hint.

**The marker line is the honest part.** `[brief] lines_in=… records=… kept=… shown_lines=…
merged=… dropped_records=… dropped_lines=… nul=… bytes=… truncated=… shown_groups=…
projected=… bare=… top=… min=… matched=… in_bytes=… truncated_by=…`. Read `merged` (what
collapsed), `dropped_records` (what was not shown, including records before the first `-R`
match), and `truncated_by`: `budget` (raise `-B`), `selection` (that *is* everything that
matched), `record_size` (a single record did not fit or had no match) or `-` (nothing cut).

**`-F json`** adds `schema`, a one-sentence `summary` ("646 lines in, 8 records, all shown,
381 of 33500 body bytes, complete"), `pct_of_input`, and `hints[]` that name the flag which
would change the answer ("638 lines are repeats of a shown record: -t 10 ranks them first").
Per-group objects are `items[]: {n, lines, kept, line}`; `records` is a count, not the list.

Rules of thumb: `-s` before `-d`; `-t` when you want the shape rather than the list; `-k`
for anything you must see verbatim; never reduce the only copy of the evidence; and never
`brief` output you are about to parse or diff — that is what a pipe, a redirect and `busybox_run` are
for.

### The other agent-facing applets: waitfor, doctor, json, snapshot, patchcheck, bench, why, mark, outline, patchapply

The six applets with a full section above (`peek`, `replace`, `run`, `log`, `brief`) and the
three pi tools cover reads, edits and runs. These ten cover everything else a session
tends to hand-roll:

| applet | what it is for | example |
|---|---|---|
| `waitfor` | bounded readiness: `--file`, `--tcp host:port`, `--unix`, `--http url --expect 200`; `-T` deadline, `-i` poll interval | `busybox waitfor --tcp 127.0.0.1:8080 --timeout 20` |
| `doctor` | what this CLI is: `platform`, `cwd`, `exe`, `shell`, `tmp` writability, `--deps a,b` paths | `busybox doctor --deps git,python3` |
| `json` | query without `jq` (`-f FILE`, `-g '.a.b[2]'`, `-k`/`-t`/`-n`, `-c` validate) and now **edit guarded**: `-g PATH --set --value S` or `--json-value JSON`, `-g PATH --delete`, `--dry-run` previews; parses first, a missing parent is refused (exit 1), temp+rename | `busybox json -f pkg.json -g '.version' --set --json-value '"2.0.0"'`, `busybox json -f d.json -g '.stale' --delete --dry-run` |
| `snapshot` | hash a tree in one pass (`<sha256> <bytes> <path>` per file), `-o FILE`, `--diff A B` | `busybox snapshot -d src -o before.txt`, then `--diff before.txt after.txt` |
| `patchcheck` | every `*.patch` in a directory parses: `ok <file>` + `checked=N bad=M` | `busybox patchcheck -d patches` |
| `bench` | time a command N times after warmup: `run=1 ms=5.530 status=0` + `min/median/max` | `busybox bench -n 5 -w 1 -- ./build.sh` |
| `why` | is this applet in the binary, and which config line decided it (`-C .config`, `-p prune`) | `busybox why grep --format json` |
| `mark` | name a moment inside the current run's timeline (`<run>/marks`, µs + name) | `busybox mark built-ok` inside a script, then `busybox log <R> --marks` |
| `outline` | a file's definitions with line, byte offset and a version each — the index to `peek`/`busybox_replace` | `busybox outline -f json src/tools.ts` |
| `patchapply` | apply a unified diff with every hunk verified first; `-c PATH=HASH` refuses on drift; `-n` dry-run | `busybox patchapply -c src/a.ts=<sha256> fix.patch` |

Each takes `--format json` (schema 1) and follows the same exit codes (0 ok, 1 refused, 2
usage, 3 timeout). Details worth knowing before trusting an answer:

- `busybox json -c` prints nothing on success and `INVALID_JSON at byte N: …` with exit 1 on
  failure — validation, not a parse-then-report.
- `snapshot --diff` reports `added` / `removed` / `changed` counts and the paths; it compares
  content hashes, so it cannot say *what* changed inside a file.
- `patchcheck` checks that each patch **parses**. A patch that parses but would conflict
  still reports `ok`, so use it as a format gate, not an apply test.
- `bench` discards the command's output and reports timing only; `-w` warmup runs are not
  counted.
- `why` needs a `.config` (`-C`). With none it answers `unknown <applet>` plus `symbol=…` and
  `config: (no <APPLET> entry in .config)`, and exits **0** even though the JSON payload
  carries `"status":"error","code":"NOT_FOUND"` — read the payload, not the exit code.
- `waitfor --tcp` proves the port accepts connections, not that the application behind it is
  ready; `--http` is implemented for `http://` only.

### Agent-facing applets: peek, replace, run, log, waitfor, doctor

Six applets with one contract: text by default, `--format json` (`"schema":1`) on
request, byte budgets, and `shown_bytes`/`truncated` reported. Exit codes are the
same everywhere: **0** ok (truncation is still 0), **1** refused/failed, **2** usage,
**3** timeout or cancellation. Error codes in the payload decide the message
(`STALE_INPUT`, `AMBIGUOUS_MATCH`, `NOT_FOUND`, `INVALID_ARGUMENT`, `TIMEOUT`,
`CANCELLED`, `CAPTURE_INCOMPLETE`, `UNSUPPORTED`). Exit 3 from a kill is **not** the
command failing: every wrapped bash call has a 120s default deadline, and when it fires the
result says `TIMEOUT — not a failure of the command` and points at `busybox log <R>` for
the partial capture — recover (extend `timeout`, narrow the command) rather than debug.

`peek` — numbered lines plus the file's version; ranges are 1-based and inclusive:

```bash
busybox peek src/server.ts --lines 120:180          # 120 through 180
busybox peek src/server.ts --around handleConnection --context 20
busybox peek src/server.ts --around 'def \w+' --regex --context 5
busybox peek big.log --from-byte 2841 --max-bytes 16000   # continue a truncated read
busybox peek --request reads.json --format json     # batch, one shared budget
```

`replace` — literal, validated-before-write, atomic; `--expect` defaults to 1 and a
mismatch leaves the file byte-identical:

```bash
busybox replace a.ts --old 'const timeout = 1000;' --new 'const timeout = 5000;' --dry-run
busybox replace a.ts --old 'timeout = 1000' --new 'timeout = 5000' --sha256 <hex from peek>
busybox replace a.ts --old 'x' --new 'y' --expect 3
busybox replace --request edits.json --format json  # {"edits":[{"path","old","new","expect"}]}
```

`run`/`log` — argv is exec'd verbatim, or `--shell` for a shell line; stdout and
stderr are separate 0600 artifacts and the view is a bounded head+tail. `-t` is the
timeline (`[0.011354789 out] line`, ns stamps with `-n`, interleaved by arrival; a truncated view keeps the head and the tail and marks the cut between them), `-q` drops the summary,
`-b WHICH` reduces a stream through `brief`, `-e NAME=VALUE` sets one variable for the
child, `-P` prints the child's process group, `-i FILE` feeds stdin, `-r N` prunes old runs, `-W SECS` is an idle timeout (kill after silence; the wrapper always applies 120s), `-C N` bounds capture bytes per stream, `-d DIR` sets the child's cwd, `-x/--effects` reports files created/changed/removed under the run's cwd (**JSON output only** — text mode does not print it in this build), and `--format json` reports what the command *did*: `cpu_user_ms`/`cpu_sys_ms`, `max_rss_kb`, `binary`, `dropped_bytes`, `final_newline`, `cwd_start`, `argv`, `effects` and a re-runnable `replay` line
runs. `--timestamps` overrides `--brief` in this build. **Do not use `2>&1` in any command
here**: it points the child's fd 2 at stdout before the wrapper ever sees the bytes, so
stderr arrives tagged `[out]` and the timeline cannot tell a warning from program output
(`echo err >&2` alone is fine — that is a *demonstration* of the `err` tag; it is the merge
that destroys the fact). The two reflexes and their replacements, benchmarked on real
sessions: silencing noise → `cmd >/dev/null` or `cmd 2>/dev/null` (drop one stream, keep
the other tagged) instead of `cmd >/dev/null 2>&1`; filtering stderr → run plainly, read
the `[err]` lines, or `busybox log <R> --stream stderr --match <literal>` instead of
`cmd 2>&1 | grep …`; a background server's logs — `cmd >srv.log 2>srv.err &`, never
`>srv.log 2>&1 &`, so a crash read back from the log still reads as what it is:

**A blocking wait is refused too.** `sleep` of 60 s or more anywhere the shell will run it
— `sleep 300; tail log`, `sleep 900`, `sleep 2m` — is blocked before running, with the
rewrite: the `busybox_job` **tool** (`{"action":"start","shell":"<cmd>"}`, then
`{"action":"status","job":"J1","wait_for":"<line>"}` — a tool call, not a shell command), or in
bash `busybox waitfor -f PATH` / `-x "<check>"` / `-t host:port`. Measured over 48 h of
sessions: 508 such calls, median 300 s, longest 3,304 s, and the single thing a human most
often presses Esc on. A backgrounded `sleep 300 &`, a short sleep (`sleep 5`) and a
`# pitime-safe` marker are all left alone, and the silence watchdog stays armed for a wait
even when the call asked for a longer deadline.

The wrapper blocks a merge found in the command's *tail* (last two lines, ~24 chars each)
before running it — the blocked call returns the rewrite guidance above. Deep scripting is
out of its scope by design; declare a deliberate merge with `# pitime-safe` and the result
will say its tags are not evidence. Results also state their own holes: a discarded
stream, a backgrounded process, or a `# pitime-raw` call each earn a note saying
what is unknowable from them:

```bash
busybox run --timeout 120 -- python -m pytest -q
busybox run -t --pty-split --max-bytes 48000 -- sh -c 'make -j8; echo done >&2'
busybox run -q -t --env PYTHONUNBUFFERED=1 -- python3 app.py
busybox run --brief both --max-bytes 12000 -- pytest -q   # one call, both streams reduced
busybox run --format json -- sh -c 'echo out; echo err >&2'
busybox log R7 --stream timeline
busybox log R7 --match FAILED --context 8
busybox log R7 --lines 200:280 --stream stderr
busybox log R7 --meta
busybox log --diff R7:R8
busybox brief -d -t 5 -- less /tmp/build.log
```

`waitfor` — one deadline, poll interval backing off 20 ms → 200 ms; TCP means the
port accepts connections, not that the app is ready:

```bash
busybox waitfor --tcp 127.0.0.1:8080 --timeout 20
busybox waitfor --http http://127.0.0.1:8080/health --expect 200 --timeout 20
busybox waitfor --file /tmp/ready --timeout 5
```

`doctor` and `--caps` — what this build actually is, without dumping secrets:

```bash
busybox --caps --format json
busybox doctor --deps git,make,python3
```

**Known build bug:** `run --format json` prints an invalid payload when the view is
truncated (head and tail become two adjacent quoted strings). The metadata is intact
and the capture is complete — read the fields, then `busybox log RUN` for the view.
Never re-run the command to get a parseable answer.

## difftastic — structural diffs

`difft [OPTIONS] OLD-PATH NEW-PATH` · compares syntax trees; unknown languages fall
back to line diffs.

`--display inline|side-by-side|json` · `--color WHEN` · `--background dark|light` ·
`-c/--context N` · `--skip-unchanged` · `--check-only` · `--list-languages` ·
`--byte-limit N`

```bash
difft old.ts new.ts
difft --display inline --color never a.go b.go
difft --check-only a.py b.py
```
