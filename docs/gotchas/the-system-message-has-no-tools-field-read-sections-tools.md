---
title: "Verify a live extension via sections.tools — the system message has no tools field"
kind: "gotcha"
summary: "Verify a live pi extension with message.sections.tools (there is no message.tools array), and declare any pi-provided import in peerDependencies or a fresh clone loads nothing."
tags: [pi, extensions, verification, peer-dependencies]
created: "2026-11-23T01:36:28.899Z"
updated: "2026-11-23T01:36:28.899Z"
---
To confirm an installed pi extension is actually running, parse the `role=system` message from `pi --mode json -p "Reply with exactly: ok"` — but read **`message.sections.tools`** (markdown bullets, `- <name>: <description>`), not `message.tools`. There is no `tools` array on that message, so a check against `sys.tools` silently yields an empty list and looks like the extension failed to load when it loaded fine.

```text
message_end (role=system)
├── sections.preamble / rules / docs / skills / cwd
├── sections.tools              <- the tool list: "- name: description"   ← read this
├── sections.managed_tools_environment   <- text a before_agent_start hook injected
└── toolsAdded[]                <- full definitions; no `tools` array exists
```

```sh
pi --no-session --mode json -p "Reply with exactly: ok" > /tmp/live.jsonl
node -e '
const fs=require("fs"); let sys;
for (const l of fs.readFileSync("/tmp/live.jsonl","utf8").split("\n")){let r;try{r=JSON.parse(l)}catch{continue}
  if (r.type==="message_end" && r.message?.role==="system") sys=r.message;}
const tools=[...(sys?.sections?.tools??"").matchAll(/^- ([a-z_]+):/gm)].map(m=>m[1]);
console.log(tools.join(", "));
console.log(JSON.stringify(sys).includes("MY MARKER"));
'
```

A re-registered built-in keeps its name — `bash` stays `bash` — so presence proves the override loaded, not that it changed behaviour.

## Switching npm → local path is `remove` then `install`

`pi remove npm:@scope/name`, then `pi install /abs/path`. The settings entry stores the path relative to `~/.pi/agent` (`../../src/pi-managed-tools`) and `pi list` resolves it. `pi update --extensions` then ignores it, correctly. A **running** session keeps the old code in memory — extensions load at startup — so liveness can only be checked from a new process.

## The second trap: an undeclared import that resolves anyway

`src/bashtool.ts` imports `Text` from `@earendil-works/pi-tui`. It resolved in the working tree because pi ships it and a copy sat in `node_modules/`, so nothing failed — but a fresh clone has no such entry, and the whole extension would fail to load (no tools at all, not just the bash renderer). It is in `peerDependencies` now. When an extension imports something pi provides, declare it.
