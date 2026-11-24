---
title: "Verify a pi package is actually live, local path or npm"
kind: "instruction"
summary: "Local-path packages ignore `pi update --extensions`; verify code is live via the role=system message in `pi --mode json`, and after switching to npm, silence from `pi update` means installed == registry."
tags: [pi, extensions, npm, verification, changelog]
created: "2026-11-21T02:47:10.407Z"
updated: "2026-11-21T13:33:57.562Z"
---
For a package installed as a **local path** (`pi install ./dir`), `pi update --extensions` prints nothing about it and downloads nothing — the working tree *is* the installed version, so bumping `version` in `package.json` is the whole update. After moving that same package to an npm source, the command becomes meaningful and only reports packages whose registry version differs. pi decides whether to show a changelog by comparing the installed version against `extensionChangelogVersions` in `~/.pi/agent/settings.json`, keyed like `{"source":"npm:@scope/name","scope":"user"}`.

Verifying new code is live needs no model cooperation: extension hooks that fire unconditionally leave a trace in the JSON event stream.

```text
pi --mode json -p "Reply with exactly: ok"  > out.jsonl
   └─ message_end with role=system  ──> contains text injected by
                                        before_agent_start / promptGuidelines

pi --mode json -p "Run verbatim: /usr/bin/jq --version"
   └─ output says 1.8.2 while /usr/bin/jq --version says 1.7.1  ──> tool_call rewrite live
```

## Recipe

```sh
node -e 'console.log(require("./package.json").version)'   # working tree version
pi update --extensions                                     # expect a no-op for local paths
pi --mode json -p "Reply with exactly: ok" > out.jsonl
node -e 'const fs=require("fs");for(const l of fs.readFileSync("out.jsonl","utf8").split("\n")){let r;try{r=JSON.parse(l)}catch{continue}if(r.type==="message_end"&&r.message?.role==="system")console.log(JSON.stringify(r.message).includes("MY MARKER TEXT"))}'
```

Do not infer "installed" from `pi list` alone — it lists configured packages, not loaded code — and do not infer it from a model transcript, because a model may simply follow the same rule you were trying to inject.

## After switching a package from a local path to npm

The old source's `extensionChangelogVersions` key stays behind and is harmless dead weight (`{"source":"../../src/pkg","scope":"user"}` pointing at a path that is no longer installed). The new npm source gets its own key only once pi shows that package's changelog, so the first launch after the switch is expected to announce an update. Editing `settings.json` by hand to clean the stale key while pi is running risks having pi rewrite the file from memory on exit — leave it, or clean it with pi closed.

A switch is confirmed by three things together, not by `pi list`: the source string changed, the resolved directory moved under `<agent dir>/npm/node_modules/`, and the installed `package.json` version matches `npm view <name> version`. `pi update --extensions` then listing *nothing* for that package is the positive signal — it means installed == registry.
