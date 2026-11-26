---
title: "`/reload` re-reads the plugin from disk — including a local-path install"
kind: "instruction"
summary: "`/reload` clears pi's extension cache and re-imports modules with jiti moduleCache:false, so editing a local-path install and reloading picks the change up; npm only updates when the registry has a newer match."
tags: [reload, hot-reload, local-path, npm, pi-extension, dev-loop]
created: "2026-11-26T19:08:16.184Z"
updated: "2026-11-26T19:08:16.184Z"
---
Yes — `/reload` re-executes this plugin's code from disk, including a **local-path package**. It is not a warm cache that keeps the old module: pi's resource loader clears the extension factory cache, reloads settings (so a changed `packages` list is re-read) and re-imports each extension module through jiti with `moduleCache: false`.

```text
agent-session.reload()            refuses while a response or compaction is running,
  → session_shutdown(reason:"reload")     then rebinds extensions
resource-loader.reload()          clearExtensionCache()  → bumps a generation counter
                                  settingsManager.reload() → packages re-resolved
loader.loadExtensionModule()      createJiti(..., { moduleCache: false }).import(path)
                                  → the .ts file is re-read and re-executed
session_start(reason:"reload")    the extension sees a fresh start (and can rebuild state)
docs/extensions.md:9              "Extensions in auto-discovered locations can be
                                  hot-reloaded with /reload" — same code path serves
                                  configured packages (local path, npm, git)
```

## What that means in practice

- Editing `src/*.ts` in a **local-path** install and running `/reload` picks the change up in the running session — no restart, no re-install. (A local path is never re-downloaded; the directory *is* the package.)
- A **switch** (`pi remove npm:@rob-c/pi-managed-tools` then `pi install ../../src/pi-managed-tools`) is also picked up by `/reload`, because settings are reloaded and the package list is re-resolved — but confirm it, since a failed install at that moment is skipped with a warning rather than failing loudly.
- An **npm** source only changes on reload when the registry has a newer version matching the spec; an exact pin (`@0.25.0`) is never re-checked. So for npm, reload ≠ update — use `pi update --extension <source>`.
- Reload is refused mid-response ("Wait for the current response to finish before reloading"), so a queued prompt or a running tool must finish first.

## How to prove it took effect

Ask for a marker only the new code can emit, in the same session: `rg TODO file` returning `TODO one` (no `1:` prefix, 0.25.0+), `seq 1 20` returning `[0.012s] [out] 1` (dense form), or `managed_tools status` showing the build line. If the marker is missing, the reload did not take — check `jq -r '.packages[]' ~/.pi/agent/settings.json` for which source is actually configured, since a fresh process (and a reload) both follow settings, not the checkout.
