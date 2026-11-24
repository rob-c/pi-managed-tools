---
title: "Applet symlinks must be absolute, or a symlinked parent makes them dangle"
kind: "gotcha"
summary: "Create busybox applet symlinks with an absolute target; relative ones resolve from the real directory, so under macOS /tmp (a symlink to /private/tmp) they dangle and nothing runs."
tags: [symlink, path, macos, busybox]
created: "2026-11-21T19:33:10.925Z"
updated: "2026-11-21T19:33:10.925Z"
---
Symlinks created into a directory under a symlinked parent (macOS `/tmp` → `/private/tmp`, many `/home` setups) must use an **absolute** target. A relative target is resolved by the kernel from the *real* directory, so `..` walks through the target side of the parent link and the link dangles, which surfaces as `sh: /tmp/x/xxd: not found` even though `readlink` prints a path that looks correct.

## How it was found

`syncBusyboxApplets()` first computed `relative(appletDir, busyboxPath)` so the applet directory and the bin directory could move together. Under a test temp dir `/tmp/bb-probe/applets` the link became `../../../Users/…/busybox`: from `/private/tmp/bb-probe/applets` that resolves to `/private/Users/…` and nothing runs. Relative links only work when no ancestor is itself a symlink.

## Rule

- Use `busyboxPath` (absolute) as the symlink target.
- Compare `readlinkSync(link)` against that target on every sync, so a moved agent directory is repaired on the next `session_start` instead of leaving dangling links.
- When testing link creation, exercise the applet through the link (`spawnSync(join(appletDir, name))`), not just `readlink`: only execution proves resolution.
