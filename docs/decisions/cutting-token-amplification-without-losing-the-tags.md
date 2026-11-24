---
title: "Cutting token amplification without losing the stream tags"
kind: "decision"
summary: "Short output is dated once instead of stamped per line (−54% on 200 short lines) when the stamp costs more than the line; rg ignores the pty; the merge guard allows searches but still refuses the bare 2>&1 reflex."
tags: [tokens, stamps, ripgrep, guard, format, measurement]
created: "2026-11-24T17:50:08.795Z"
updated: "2026-11-24T17:50:08.795Z"
---
Token amplification was the standing complaint against Pi-Time, so it was measured and cut, and two related frictions were fixed: `rg` no longer believes the pty, and the merge guard no longer blocks a search. Commit `50dec7a`, testbench 229/229 over 24 scenarios, 462 unit tests.

```text
                    before            after
seq 1 200 (short)   4,453 bytes       2,062 bytes      -54%   (content is 692)
40-char lines       6,352             6,352            unchanged (stamp is <1/3 of line)
sparse/slow output  full stamp        full stamp        unchanged
one-line result     [0.010000000 out] x   [0.010s] [out] x
rg under pty        1:TODO one        TODO one          (--no-line-number --no-heading)
guard               blocked make|tee, $(…)  allowed; bare `cmd 2>&1` still refused
```

## The rule that decides the form

Minimise when the mean content length per stamped line is **under 32 bytes** — that is, when the ~19-byte stamp costs more than the text it labels — and at least two lines are stamped. Then the burst is dated once (`[0.010s] [out] 1`), later lines carry only their tag (`[out] 2`, `[err] warn`), and `[+0.512s]` appears where a gap of half a second or more makes timing a fact worth reading. Three designs were tried and rejected on measurement: absolute offset counts (wrong — `seq` flushes every ~2 lines, 88 offsets for 200 lines), burst-ratio counting (same failure), and dropping the per-line tag (correct for size, but it breaks stream identity, the one fact the wrapper exists to keep).

## What must be updated when a result format changes

`src/display.ts` (strip both forms for the human), `src/context.ts` (the age-out path, which turns `[err] x` into `err| x`), the per-turn guideline text, and the testbench's format assertions. The renderer leak was caught by a testbench check ("the human still sees the command's own lines") — that check exists because prefixes reaching the human is a regression, not a cosmetic difference.

## Guard rule, precisely

Allow when: two or more merge tokens; the merge sits inside `$( )`/backticks; or anything after the merge tokens on the last line is `|` or `>`. Refuse only the bare reflex (`make -j8 2>&1`), where the merged stream *is* the view. Remove the merge tokens before testing for `>` — the `>` inside `2>&1` otherwise reads as a redirect and everything passes (that bug allowed all merges on the first attempt).

## Two process notes

A concurrent session reverted `scripts/testbench.mjs` mid-edit (mtime back to HEAD): re-apply and verify with a grep in the same command before building on a patch. And the [#Unreleased] changelog entry was written by hand because the version was not bumped — publishing still needs a human's browser 2FA.
