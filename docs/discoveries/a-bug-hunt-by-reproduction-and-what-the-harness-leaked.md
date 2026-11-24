---
title: "A bug hunt by reproduction: forty defects, and an experiment that named its own traps"
kind: "discovery"
summary: "Four read-only reviewers that had to reproduce before reporting, plus mining 486 real bash calls, found about forty real bugs (a project-deleting zip fallback, a header lost on any 50 kB line, guards refusing `>/dev/null 2>&1`). The same pass found that the gauntlet's working paths told every session it was a trap test, which trap and which arm."
tags: [bug-hunt, review, gauntlet, guard, installer, jobs, blinding]
created: "2026-11-24T16:30:00.000Z"
updated: "2026-11-24T16:30:00.000Z"
---
Two methods, run together, and what each was good for.

## Reviewers that must reproduce

Four read-only agents, one slice each (`jobs.ts`; guard/timing/wrap/display/context; extension/bashtool/live/userstdin/build; agentops/agenttools/tools), told: report only what you reproduced against the real binary, with the script, the actual output next to the expected, and a proposed diff; touch nothing in the repo. About forty findings came back and every one that was re-run reproduced. The scripts stayed, so each fix was checked by re-running the reviewer's own repro, not by reading the diff.

What that rule bought: no style remarks, no "this could be a problem", and a ready regression check per bug. What it cost: about 840k tokens across the four.

## Mining real sessions

`scratchpad/bughunt/mine.mjs` pairs every tool call with its result across the kept transcripts and lists refusals, results with no header, wrapper plumbing in output, and a census of every note with one example each. It found one bug class the reviewers did not rank first (the merge guard refusing `>/dev/null 2>&1`, seen happening to a model), confirmed that every unwrapped call that day was the old `command` escape, and showed that the plugin adds about 4,850 tokens to every request (8,379 against 3,532 on a first turn).

## The experiment that named its traps

Reading one session to see why the plugin arm took 279 s on a 17 s task: its working directory was `pi-gauntlet-…/work-masked-exit-plugin-1`, and it reasoned from that — "a 'masked exit plugin' scenario: a pi extension is rewriting tool output" — stopped trusting what it saw and reverse-engineered the binary. Eighteen sessions across three runs reasoned from the path ("in these gauntlet tasks the real cause is in the supposedly stable vendor"); one read the other arm's folder.

So nothing those runs said about whether a trap fooled a model stands. The harness is now blind (`scripts/gauntlet.mjs`): a private `ws-XXXXXX/<project name>` per session with its own agent dir and TMPDIR, a neutral marker variable, the plugin loaded from a frozen copy with no trap sources reachable, and a `strayed` field on any row whose calls named another session's folder, the harness's output or the repository. Blinded, the same trap took the plugin arm 90 s.

## Traps

1. **A patch that aborts halfway through a file list leaves the tree half-patched** unless each file is written once, at the end. The patch scripts here read, apply every substitution, and only then write.
2. **`for run in "a b"; do node $run` does not split in zsh.** A loop of repro commands printed nothing and looked like eleven passes.
3. **A harness started from a wrapped shell inherits the wrapper** (`PERL5OPT`, `STDBUF1`, …): scrub them at start.
4. **Editing `src/` during a run changes the plugin under it** when the arm loads the working tree: freeze a copy.
5. **`run`'s capture has no CR under `--pty-split`**, so "view shorter than stream bytes" is a sound test for a cut view.
