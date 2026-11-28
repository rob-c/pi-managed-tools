---
title: "A tool name that reads like a command invites `command not found`"
kind: "gotcha"
summary: "`busybox_job: command not found` came from wording that wrote the tool as `tool action=…`; mentions are now call shapes, a tool name in command position is refused, and `command not found` hints cover python/pip/applets."
tags: [guard, busybox_job, command-not-found, wording, python3]
created: "2026-11-28T16:24:38.197Z"
updated: "2026-11-28T16:24:38.197Z"
---
`busybox_job: command not found` was self-inflicted: this package's own prose wrote the tool as `busybox_job action=start shell=…`, which reads like a command line, so a model told to use it *instead of* `sleep` typed it into bash. Six occurrences across three sessions, every one preceded by that wording. Fixed both ways — the wording is now a call shape, and a tool name in command position is refused before it runs.

```text
wording    tool description, guidelines, refusals, wait-guard rewrite, both skills:
           {"action":"start","shell":"…"} — a tool call, never `tool action=…`
guard      detectToolAsCommand → busybox_job, busybox_run, busybox_peek, busybox_replace,
           managed_tools, docs_record, docs_lookup, handoff_check, ralph_*, web_search,
           generate_image, edit_image, upload_image, convert_document, subagent
           fires in command position only: quotes, comments, heredocs, `FOO=1` prefixes and
           arguments are ignored (`rg busybox_job src/` and `echo busybox_job` still run)
hints      missingCommandNotes answers the `command not found` this package knows:
           python/python2 → python3 (13 in 24 h) · pip → python3 -m pip
           a tool name → "a script cannot run it either"
           an applet → `busybox <applet>` works even when a script has a stripped PATH
```

## The general lesson

A tool whose name reads like a program invites `command not found`. Two defences are needed and neither alone is enough: write every mention as an obvious call (`{"action":…}`), *and* catch the name in command position, because the model may copy an old sentence from context (or a compaction summary) even after the text is fixed. The refusal also teaches: it names the call shape and the bash equivalent (`busybox run -- <cmd>`).

## Similar problems found in the same 24 h of logs

- **`python: command not found` ×13** — real: there is no `python` on this PATH. Fixed with a per-turn guideline line and a result hint; `uv run` covers the project case.
- **`setsid: command not found` ×1** — *not* a gap: `setsid` is linked in `<agent dir>/busybox-applets`. The hit came from a script started with a stripped `PATH`; the hint now says `busybox <applet>` works in that situation.
- **`CHANGELOG.md: command not found` ×2, `io_matrix`, `TSpline5`, `Nbins`, `GetRealPath`** — project noise from shell-parsing (a file name or a C++ symbol in command position), not tooling.
- **`mypy`, `mkdocs`, `genreflex` not found** — project dependencies; the skill's `uv run <tool>` advice covers it and no plugin change is warranted.

## Where the guard sits in the pipeline

Before the merge guard and the wait guard, because `busybox_job action=start …` should get the tool answer rather than a merge or wait diagnosis; the pre-run check is cheap (a split on `;`/`&&`/`|`/newline plus a name lookup) and runs on every bash call.
