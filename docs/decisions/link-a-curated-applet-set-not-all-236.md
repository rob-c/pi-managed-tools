---
title: "Link a curated busybox applet set, never all 236"
kind: "decision"
summary: "Expose a curated 57 busybox applet names on PATH rather than all 236 or a host-probed gap list, and subtract managed names so a dedicated build can never be shadowed."
tags: [busybox, path, shadowing]
created: "2026-11-21T19:33:30.525Z"
updated: "2026-11-21T19:33:30.525Z"
---
The applet directory links a curated 57-name default (`CORE_APPLETS` in `src/tools.ts`), not all 236 applets, even though the directory sits ahead of the host's `/usr/bin` and `/bin`. `PI_MANAGED_TOOLS_APPLETS` selects `core` (default), `all` (everything except a never-list) or `off`.

## The rejected options

- **`busybox --install -s <dir>`** — links all 236, including `sh`, `rm`, `mount`, `init`, `httpd` and `dpkg`, ahead of the real coreutils. A bare `sh` resolving to busybox ash changes every `sh -c` on the machine. Rejected outright, and the skills say so too.
- **Gap-filling by probing the host PATH** — "link only names the host does not have". Machine-dependent, stale the moment the host changes, and untestable without a live host.
- **All read-only applets** — still shadows `sed`, `grep`, `find`, `awk`, `tar`, `diff`, `ls`, `stat`, `date`, `patch`: names where the busybox flags are a subset. `tree -L 2` (busybox tree takes no flags) and `grep -P` are the kind of silent breakage this creates.

```mermaid
flowchart TD
  L["busybox --list<br/>236 names"] --> C{"policy"}
  C -->|core| K["CORE_APPLETS<br/>57 names"]
  C -->|all| A["every applet"]
  K --> S["minus NEVER_APPLETS<br/>minus managedBinaryNames()"]
  A --> S
  S --> D["symlinks in busybox-applets"]
  C -->|off| N["nothing linked"]
```

## Rule for the list

Link a name when the host may not have the tool at all (`cpio`, `dpkg-deb`, `rpm2cpio`, `nproc`, `setsid`, `sha3sum`, `uuidgen`, `ipcalc`, `wget`) or when busybox accepts the flags anyone actually passes (`xxd`, `hexdump`, `od`, `strings`, `gzip`, `unzip`, `timeout`). Everything else stays reachable as `busybox <applet>`, a deliberate act. `NEVER_APPLETS` (shells, boot/device admin, servers, package managers) is subtracted under every policy, and so is `managedBinaryNames()`: a future upstream applet can never shadow a dedicated build, because that ordering promise must not depend on upstream.
