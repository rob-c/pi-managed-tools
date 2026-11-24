---
title: "The tail-merge guard, and results that state their own holes"
kind: "architecture"
summary: "Guard: refuse a stream merge in the command's tail before running, override with # pitime-safe, deep scripting untouched; results name what a command discarded or backgrounded. PI_MANAGED_TOOLS_GUARD=off disables."
tags: [guard, 2-1, pi-time, tool-call-hook, notes, view-correctness]
created: "2026-11-23T21:59:37.580Z"
updated: "2026-11-23T21:59:37.580Z"
---
A stream merge at the command's tail is now refused **before it runs**: the `tool_call` hook returns `{ block: true, reason }` (pi's supported mechanism — blocked calls still reach `tool_execution_end` with an error result), the `busybox_run` tool applies the same check to its `shell` argument, and the model gets the rewrite instead of a lying capture. Pure logic in `src/guard.ts`; guard scenario in the testbench (9/9).

```text
scope (deliberate, per the reflex the benchmark measured):
  checked:   tail of the command — last 2 lines, last ~24 chars of each
              catches `cmd >srv.log 2>&1 &` and `server … 2>&1 &\necho started`
  ignored:    a merge buried deep in a heredoc/script the model authored
  override:   append `# pitime-safe` → runs, result says its tags are not evidence
  opt-out:    PI_MANAGED_TOOLS_GUARD=off
notes on the result name what it cannot show:
  `>/dev/null` → "stdout was discarded … unknown to you"
  `2>/dev/null` → stderr ditto; `&` without wait/waitfor → background warning
  fully `command`-escaped call → "no timeline, no stream tags, no timing"
```

## Why the tail only, and why notes instead of blocks elsewhere

The benchmark found the reflexes at the command's end (`>/dev/null 2>&1`, `>srv.log 2>&1 &`, `lsof >/dev/null 2>&1 &&`). A guard that flags every `2>&1` nags inside long authored scripts and gets disabled by its users; the tail zone catches the habit where it lives. Discards and backgrounding are *not* blocked — they are sometimes right — but the result must say what was thrown away, because the timeline shows what arrived, never what did not. That is the rest of "the model's view is 110% correct": the guard stops lies, the notes name the gaps.

## Where things live

- `src/guard.ts`: `detectTailMerge`, `hasOverride` (`# pitime-safe`), `blockReason`, `resultNotes`, `guardEnabled` (`PI_MANAGED_TOOLS_GUARD=off` disables; notes are unaffected).
- `src/extension.ts`: the hook returns the block before wrapping; per-call notes are stashed in a `Map` keyed by `toolCallId` (both `tool_call` and `tool_result` carry it) and appended to the result.
- `src/agenttools.ts`: `busybox_run` executes refuse a tail merge in `shell` with the same reason text (`details.blocked` records the label).
- Tests: `tests/guard.test.ts` (11 — zone borders, override, notes); testbench scenario `guard` (blocked hook verdict, declared merge runs, deep script untouched, busybox_run both ways). The testbench's `bash()` helper ignores hook return values, so the scenario calls `pi.handlers.tool_call[0]` directly — and `JSON.stringify(undefined).slice()` throws, so detail expressions need `?? "not blocked"` guards.
