---
name: busybox-lua
description: "Built-in Lua 5.4.7 scripting inside `busybox lua` with zero-dependency `bb.*` helpers: JSON (`bb.json_decode`/`bb.json_encode`), PCRE2 regex (`bb.pcre_match`/`bb.pcre_gsub`), embedded SQLite 3 (`bb.sqlite_query`), tree-sitter AST across 14 languages (`bb.treesitter_sexp`), atomic file I/O (`bb.readfile`/`bb.writefile`), `bb.sha256`, `bb.glob`, and Zstd (`bb.zstd_compress`/`bb.zstd_decompress`). Load when writing fast one-shot data transforms, JSON/NDJSON/log scripts, regex extractions, SQLite queries, or AST inspections without host Python/Node dependencies."
---

# Built-in Lua scripting (`busybox lua`)

`busybox lua` embeds **Lua 5.4.7** inside the static `busybox` binary, preloaded with a
global `bb` table for JSON, PCRE2, SQLite 3, tree-sitter, SHA-256, Zstd, globbing, and
atomic file writes. It starts in milliseconds, needs no virtualenv or `node_modules`, and
behaves identically on macOS and Linux.

Invoke it as **`busybox lua`** (bare `lua` is not symlinked into `busybox-applets`).

## When to reach for `busybox lua`

- **Use `busybox lua`** for fast, self-contained data transforms, NDJSON/log parsing,
  PCRE2 extraction, in-memory SQLite joins/aggregations, tree-sitter parse-tree checks,
  Zstd/SHA-256 utilities, and multi-file reports — especially when you would otherwise
  write an ad-hoc `python3 -c` or `node -e` snippet.
- **Do not use `busybox lua`** to replace a project's own Python/Node test runtime, or to
  patch source files when `edit`, `busybox_replace` (version-guarded transactional edits),
  or `busybox_writefile` (precondition-guarded writes) is cleaner and safer.

## CLI invocation

```sh
busybox lua -v                              # Lua 5.4.7 (busybox)
busybox lua -e 'print(bb.sha256("hello"))'  # inline code (repeatable -e)
busybox lua -l mod script.lua arg1 arg2     # require module into global `mod`, pass arg[1..N]
busybox lua - arg1 arg2 <<'LUA'             # read script from stdin with arguments
print(arg[1], arg[2])
LUA
```

**Heredoc rule:** Run `busybox lua - <<'LUA'` directly in bash — **never** wrap a quoted
heredoc inside `busybox sh -c '...'` (`busybox ash` currently corrupts `{`, `,`, `}` in
quoted heredocs).

## Built-in `bb` helper table

All 12 helpers live on the global `bb` table. On failure they return `nil, errmsg`
instead of throwing, so wrap with `assert(...)` or check the error return.

| Function | Signature | Returns | Notes / gotchas |
|---|---|---|---|
| `bb.sha256` | `bb.sha256(str)` | 64-char hex string | Works on arbitrary binary strings |
| `bb.readfile` | `bb.readfile(path)` | `string` or `nil, err` | Reads whole file as bytes |
| `bb.writefile` | `bb.writefile(path, str)` | `true` or `nil, err` | **Mutates:** atomic temp+rename write |
| `bb.json_decode` | `bb.json_decode(str)` | Lua value or `nil, err` | JSON `null` decodes to Lua `nil` (can leave sparse array holes) |
| `bb.json_encode` | `bb.json_encode(val)` | JSON string or `nil, err` | Sequential 1-based tables encode as JSON arrays |
| `bb.pcre_match` | `bb.pcre_match(pattern, subject)` | `full, cap1, cap2, …` or `nil` | **`pattern` is 1st, `subject` is 2nd** (PCRE2 syntax, e.g. `\d+`) |
| `bb.pcre_gsub` | `bb.pcre_gsub(pattern, subject, repl)` | `new_str, count` | **`pattern` 1st, `subject` 2nd, `repl` 3rd**; supports `$1`, `$2` |
| `bb.sqlite_query` | `bb.sqlite_query(db_path, sql)` | array of row tables or `nil, err` | Supports `":memory:"`, multi-statement SQL, JSON1 & FTS5; use single quotes `'...'` for SQL strings |
| `bb.treesitter_sexp` | `bb.treesitter_sexp(lang, source)` | S-expression string or `nil, err` | **`lang` is 1st, `source` is 2nd** (14 languages below) |
| `bb.glob` | `bb.glob(pattern)` | sorted array of path strings | Shell-style glob (`skills/*/SKILL.md`) |
| `bb.zstd_compress` | `bb.zstd_compress(data [, level])` | binary string | Optional compression level |
| `bb.zstd_decompress` | `bb.zstd_decompress(data)` | binary string or `nil, err` | Decompresses Zstd frames |

Supported `bb.treesitter_sexp` languages (14): `c`, `cpp`, `python`, `javascript`,
`typescript`, `tsx`, `go`, `rust`, `bash`, `java`, `json`, `yaml`, `html`, `css`.

Full Lua 5.4.7 standard libraries are also loaded: `string`, `table`, `math`, `utf8`,
`io`, `os`, `coroutine`, `debug`, `package`, plus `arg`.

## Worked recipes

### 1. Query and transform JSON (with atomic write)

```sh
busybox lua - <<'LUA'
local raw = assert(bb.readfile("package.json"))
local pkg = assert(bb.json_decode(raw))
print(pkg.name, pkg.version, "sha256=" .. bb.sha256(raw):sub(1, 12))
LUA
```

Write a modified JSON artifact atomically:

```sh
busybox lua - <<'LUA'
local data = assert(bb.json_decode(assert(bb.readfile("/tmp/in.json"))))
data.updated = true
assert(bb.writefile("/tmp/out.json", assert(bb.json_encode(data)) .. "\n"))
LUA
```

### 2. Multi-file PCRE2 extraction with `bb.glob` and `bb.pcre_match`

```sh
busybox lua - <<'LUA'
for _, path in ipairs(bb.glob("src/*.ts")) do
  local src = assert(bb.readfile(path))
  local _, fn = bb.pcre_match("export\\s+(?:async\\s+)?function\\s+(\\w+)", src)
  if fn then print(path .. ": " .. fn) end
end
LUA
```

Normalize or rewrite text with `bb.pcre_gsub` (`$1` capture references):

```sh
busybox lua -e '
local out, n = bb.pcre_gsub("v(\\d+)\\.(\\d+)", "from v1.2 to v3.4", "[$1:$2]")
print(n, out)
'
```

### 3. In-memory or file-backed SQLite queries

```sh
busybox lua - <<'LUA'
local rows = assert(bb.sqlite_query(":memory:", [[
  CREATE TABLE runs(name TEXT, ms INT);
  INSERT INTO runs VALUES ('a', 12), ('b', 45), ('a', 18);
  SELECT name, count(*) AS n, avg(ms) AS avg_ms FROM runs GROUP BY name ORDER BY avg_ms DESC;
]]))
print(bb.json_encode(rows))
LUA
```

You can also query an existing SQLite database (such as `.bb-index.sqlite` created by
`busybox index build`) directly by passing its path instead of `":memory:"`.

### 4. Tree-sitter AST inspection

```sh
busybox lua - <<'LUA'
local src = assert(bb.readfile("src/ledger.ts"))
local tree = assert(bb.treesitter_sexp("typescript", src))
print("nodes:", select(2, tree:gsub("%(", "")))
print(tree:sub(1, 200))
LUA
```

### 5. Stream NDJSON from stdin

```sh
cat events.ndjson | busybox lua - <<'LUA'
local counts = {}
for line in io.lines() do
  local obj = bb.json_decode(line)
  if obj and obj.type then counts[obj.type] = (counts[obj.type] or 0) + 1 end
end
print(bb.json_encode(counts))
LUA
```

### 6. Zstd round-trip + SHA-256 verification

```sh
busybox lua -e '
local data = assert(bb.readfile("package.json"))
local z = assert(bb.zstd_compress(data))
local back = assert(bb.zstd_decompress(z))
assert(bb.sha256(data) == bb.sha256(back))
print(string.format("%d -> %d bytes (%.1f%%)", #data, #z, 100 * #z / #data))
'
```

## Read-only vs mutating

- **Read-only:** `bb.sha256`, `bb.readfile`, `bb.json_decode`, `bb.json_encode`,
  `bb.pcre_match`, `bb.pcre_gsub`, `bb.treesitter_sexp`, `bb.glob`, `bb.zstd_compress`,
  `bb.zstd_decompress`, and `bb.sqlite_query(":memory:", …)` or `SELECT` on a DB file.
- **Mutating:** `bb.writefile`, `io.open(path, "w"|"a")`, `os.remove`, `os.rename`,
  `os.execute`, and DDL/DML statements in `bb.sqlite_query(file_path, …)`. Confirm before
  modifying tracked files with a script, or prefer `busybox_replace` / `busybox_writefile`
  when version guards apply.
