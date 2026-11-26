---
title: "6h of logs: the fixes were right and unreachable — deployment is the gap"
kind: "discovery"
summary: "In 6h the session that polled with `sleep` 703 times had zero wait refusals, and an old session lost 26 turns to refusals 0.25.0 relaxes: the gap is deployment — add a staleness signal, and make a human's Esc teach the model."
tags: [logs, esc, deployment, staleness, reload, gates]
created: "2026-11-26T22:26:31.479Z"
updated: "2026-11-26T22:26:31.479Z"
---
The last **6 hours** (6 sessions, 14,708 bash calls, 28 aborted turns, 18 Esc'd calls) look worse than the 48-hour window — not because the tooling regressed, but because **the fixes were never deployed to the sessions that needed them**. The one session that did 703 `sleep ≥10 s` polls ran with zero wait refusals; an old session lost 26 turns to `2>&1 | tail` refusals that the 0.25.0 relaxation already allows.

```text
session                    dense-form  wait-refusals  new-recovery-text  merge-refusals
elm-office (treadmill)          146          0                0                0
xrdroot (old)                   123          0                0                3
xrdroot (dev, reloaded)          71          2                2                1
xrdroot (pre-0.25)                1          0                0               26
pi-managed-tools (dev)           50          8                5               15
```

`sleep ≥10 s`: **703** in 6 h (the 48 h window had 510 at ≥100 s). Esc'd calls: `sleep 1500; …` 1,057 s, `sleep 1700; …` 929 s, `sleep 870; …` 569 s, `sleep 900; …` 192 s — plus two short heredoc edits and one `--help` (impatience).

## What this says about tooling

1. **Sessions keep the code they started with, and nothing tells them.** A session started before a fix keeps the old guard forever; the human's heaviest session (146 dense-form results, so 0.25.0) had no wait guard because 0.26 has not shipped, and an older one kept refusing `2>&1 | tail` 26 times. The tooling answer is a **staleness signal**: the extension can note its own source mtimes at load and, when they change on disk, append one line to the result or the env section — "plugin source changed since this session loaded; `/reload` applies it". Cheap (a stat of `src/*.ts` per call, cached), and it converts "the fix didn't work" into "the fix isn't loaded".
2. **A human's Esc is invisible to the model.** On abort the plugin deliberately adds nothing ("a call pi itself aborted has no exit status to annotate"), so the model learns nothing from being stopped — and re-tries the same shape. It should say: "stopped by the human after N s; if that was a wait, use `busybox_job`/`waitfor`; if it was a long build, narrow it" — and escalate the wording for a second abort in the same session.
3. **The gates cost the most turns of anything measurable**: 36 `handoff_check` + 30 `docs_record` rejections in 6 h = 66 turns lost to validation messages. The rules are already in the tool descriptions, so this is a *compliance* cost; the fix is mechanical repair in the rejection ("summary is 268 chars, cut to ≤240: '<suggested>'"), and it belongs in pi-docs-first, not here.

## What this says about wording

The stale sessions were on 0.25.0, whose text still offers "raise `timeout` … or background it and poll with `waitfor`" — the sentence the 48-hour analysis blamed for the 3,700 long-deadline calls. 0.26's wording ("never wait inside a call", the job/`waitfor` rows) is written and tested but unreleased, so every session in this window read the old advice. Wording changes only count once deployed, which is the same lesson as point 1.
