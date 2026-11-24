---
title: "How to teach `brief` in the skills: question → flag, then the marker"
kind: "instruction"
summary: "Advertise brief with a question→flag table, the marker fields that say what was dropped, and the two flags whose names overpromise: -R is literal and -B 0 is a zero budget."
tags: [brief, skills, reduction, busybox]
created: "2026-11-23T11:37:09.906Z"
updated: "2026-11-23T11:37:09.906Z"
---
`brief` reduces a log to its **shape** without cutting a record, and the three things a model needs to use it safely are: which flag answers which question, what the `[brief]` marker says was dropped, and two flags that lie about themselves (`-R` is literal, `-B 0` is a zero budget). The guidance now lives in all three skills — a decision table in the always-on one, the full flag surface and worked examples in `managed-tools-reference`, and the record/marker semantics in `busybox-applets`.

```text
646-line pytest log, 33 500 B
  brief -s            8 records,   381 B   merged=638      <- the flag that fires on real logs
  brief -d          162 records,  7 970 B   truncated_by=budget   (no two lines identical)
  brief -o error     40 records,  3 430 B   truncated_by=selection (all that matched)
  brief -o error -c 1 -t 10 -i :   5 groups, 80 B  -> "8x src/mod_0.py"
```

## The rules that went into the skills

- **`-s` before `-d`.** `-d` merges only byte-identical records; real logs differ by index, percentage or path, so `-s` (mask digits) is what collapses them — 646 lines became 8 records, while `-d` alone hit the budget at 162.
- **Pick by question, not by size.** what failed → `-o error -o FAILED`; what dominates → `-s -t 10`; which file is worst → `-o error -c 1 -t 10 -i :`; one failure with its trace → `-R FAILED`; these lines verbatim → `-k`.
- **Read the marker, not the prose.** `merged` = what collapsed, `dropped_records` = what was not shown (including records before the first `-R` match), `truncated_by=budget|selection|record_size|-` = why, `in_bytes` vs `bytes` = the saving.
- **Never reduce the only copy**, and never `brief` output you will parse or diff — that is what `command` and `busybox_run` are for.

## Two flags whose names overpromise (verified, reported upstream)

`-R STR` is a **literal** substring: `-R '^FAILED'` reports `matched=1, shown_lines=0` and shows nothing. `-B 0` is a **zero** budget — marker only, no records — while the JSON `hints[]` says "raise -B, or -B 0 for no limit". Both are documented as they behave, and a test forbids an anchored `-R` in any example line so the docs cannot drift back.
