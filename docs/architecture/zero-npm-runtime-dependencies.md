---
title: "Zero npm runtime dependencies: three pi peers and Node builtins only"
kind: "architecture"
summary: "The plugin has no npm dependencies: three pi-supplied peers plus Node builtins, with all real weight in GitHub-release binaries under <agent dir>/bin."
tags: [dependencies, peer-dependencies, typebox, supply-chain, architecture]
created: "2026-11-24T14:11:58.705Z"
updated: "2026-11-24T14:11:58.705Z"
---
This package ships **zero npm runtime dependencies**: `package.json` has no `dependencies` key at all, only `peerDependencies` that pi itself provides and `devDependencies` for building. Everything imported is a Node builtin or a pi module, which is why `npm update @rob-c/pi-managed-tools` has nothing to update and why no third-party JavaScript ever runs inside a pi session because of this plugin.

```text
peerDependencies (pi supplies; never installed here)
  @earendil-works/pi-coding-agent   extension API, createBashToolDefinition,
                                    createLocalBashOperations, isBashToolResult, getAgentDir
  @earendil-works/pi-tui            the collapsed/expanded result renderer
  typebox                           tool parameter schemas (Type.Object …)
devDependencies (never shipped)     typescript ^5, @types/node ^22
engines                             node >=22.19.0   ← the real floor
src/*.ts imports                    node:fs node:path node:os node:child_process node:crypto
                                    node:stream node:stream/promises node:string_decoder
scripts/ tests/ add                 node:test node:assert/strict node:url
```

## Check it rather than trusting the summary

```sh
jq '{dependencies, peerDependencies, devDependencies, engines}' package.json
rg -o 'from "[^.][^"]*"' src/*.ts | sed 's/.*from "//;s/"//' | sort | uniq -c | sort -rn
```

The second line lists every bare import; anything not starting with `node:` is a peer dependency, and a new one appearing there without a matching `peerDependencies` entry is a packaging bug (the published tarball would fail to load).

## The dependency that actually matters is binaries

Runtime weight lives in the **managed executables**, downloaded from GitHub releases into `<agent dir>/bin`: `fd rg bat jq yq fzf uv gh bd agent-browser ruff mise scc duckdb mlr sd difft just ninja prek shellcheck ast-grep`, plus the packaged `busybox`. Not npm, not vendored — so a supply-chain compromise would have to be a release binary, and `package.json` staying dependency-free keeps the JavaScript surface at what pi already ships.

## Two false signals to ignore

`npm update @rob-c/pi-managed-tools` reporting "up to date, audited 126 packages" with `protobufjs` / `@google/genai` install-script warnings is about `@lunaroute/pi-extension` in whatever directory it ran in — this repo has no `node_modules` and nothing to update. And updating the npm package would not change what a local-path install runs: pi loads `../../src/pi-managed-tools` directly, so the working tree is the version.
