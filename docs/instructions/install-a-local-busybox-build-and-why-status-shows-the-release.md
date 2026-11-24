---
title: "Installing a local busybox build, and why state still names the release"
kind: "instruction"
summary: "Copy a local dist build over <agent dir>/bin/busybox; trustTagVersion keeps the released tag in state, so status also prints busybox --caps for the real build identity."
tags: [busybox, release, state, status]
created: "2026-11-22T13:34:12.877Z"
updated: "2026-11-22T13:34:12.877Z"
---
The busybox-static repo builds agent-ops binaries that are **not yet published**: as of 2026-11-22 the only GitHub release is `v1.39.0-aac079e` (236 applets) while `~/src/busybox-static` builds 269 applets from patches 0006-0008. Installing such a build by hand leaves the plugin's state file disagreeing with the binary.

```text
release asset  busybox-static-1.39.0-aac079e-darwin-universal   236 applets
local build    ~/src/busybox-static/dist/darwin-universal/bin/busybox   269 applets
state file     installed.busybox = "1.39.0-aac079e"   (trustTagVersion: the banner
               "1.39.0.git" cannot be compared with a tag, so the tag is recorded)
```

## How to install a local build

```sh
cp ~/src/busybox-static/dist/darwin-universal/bin/busybox ~/.pi/agent/bin/busybox
chmod 755 ~/.pi/agent/bin/busybox
~/.pi/agent/bin/busybox --caps          # version, applet count, features
```

`dist/darwin-universal/bin/busybox` is a 2-arch Mach-O (1.7 MB); `dist/darwin-arm64/bin/busybox` is single-arch. Neither is signed or notarised, which is fine for a local copy but is why the release pipeline signs the checksums.

## What to expect afterwards

Nothing reinstalls it, and `managed_tools status` shows the *release* it came from, not the build on disk — which is why status since 0.18.0 also prints `busybox --caps`. Do not hand-edit the recorded version to force a comparison: when the release is cut, `managed_tools update` compares the recorded tag with the new one and replaces the binary, and the applet links are re-synced because the extension re-syncs after any install or update.
