---
title: "Advertise every agent applet, and say which are bare on PATH"
kind: "instruction"
summary: "Document all twelve agent-facing applets across the three skills, state which six are bare on PATH, and guard with a test that fenced examples carry the busybox prefix."
tags: [skills, busybox, applets, advertising]
created: "2026-11-23T11:59:02.825Z"
updated: "2026-11-23T11:59:02.825Z"
---
All twelve agent-facing applets in busybox 0.5.0 are now advertised in the skills, and three of the notes describing them were wrong until checked against the binary: the applets skill said "six applets" and still warned that `run --format json` produces invalid output (0.4.0 fixed that), and several examples used unlinked applet names as if they were on PATH.

```text
linked as bare names (symlinked into <agent dir>/busybox-applets)
  peek  waitfor  doctor  brief  why  patchcheck
reached as `busybox <applet>`
  replace  run  log  json  snapshot  bench  check
```

## Where each one is advertised

- **Always-on skill** (`managed-tools`): a decision table for the "otherwise a `python3 -c` one-liner" jobs — `waitfor` for readiness, `busybox json -g` for a value, `busybox snapshot --diff` for a tree, `patchcheck` for a patch series, `busybox bench` for timing, `why` for a missing applet, `doctor` for what CLI you are on. The description (936/1024 chars) names `waitfor`, `json` and `snapshot`.
- **Reference** (`managed-tools-reference`): `### The other agent-facing applets` — one row per applet with its flags, one worked example, and the caveat that matters (see below) — plus `### The three pi tools, and which applet each wraps`.
- **busybox-applets**: the classification table now has twelve rows with does / does-not, plus a line naming which are bare and which need the prefix.

## Caveats that had to be verified, not assumed

- `json -c` validates and prints nothing on success, `INVALID_JSON at byte N: …` and exit 1 on failure.
- `snapshot --diff` compares content hashes: `added=1 removed=0 changed=0` plus paths, but not *what* changed inside a file.
- `patchcheck` checks that each patch **parses**; one that parses but would conflict still reports `ok`.
- `bench` discards the command's output; `-w` warmup runs are not counted.
- `why` without a `.config` answers `unknown <applet>` and exits **0** while the JSON payload says `"status":"error","code":"NOT_FOUND"` — read the payload.

A test now fails if a fenced example shows an unlinked applet without the `busybox ` prefix, or if the linked/unlinked split in the skills drifts from `CORE_APPLETS`.
