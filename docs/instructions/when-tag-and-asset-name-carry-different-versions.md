---
title: "When the tag and the asset name carry different versions"
kind: "instruction"
summary: "Resolve the release asset by matching the release's asset list, and treat versions recorded under the old naming scheme as older — otherwise the update 404s, or never happens."
tags: [release, assets, versions, busybox]
created: "2026-11-22T20:55:46.446Z"
updated: "2026-11-22T20:55:46.446Z"
---
busybox-static changed two naming rules in 0.4.0, and either one silently defeats a naive updater: the **tag** became the project version (`v0.4.0`) while the **assets** kept the busybox build version (`busybox-static-1.39.0-aac079e-darwin-universal`), and versions recorded before that are from the old scheme, where `1.39.0-aac079e` sorts *above* `0.4.0`.

```text
tag                     v0.4.0                     <- project version
asset name              busybox-static-1.39.0-aac079e-darwin-universal   <- build version
state before upgrade    installed.busybox = "1.39.0-aac079e"
naive compare           compareVersions("1.39.0-aac079e","0.4.0") > 0  -> "up to date", never updates
naive asset name        busybox-static-0.4.0-darwin-universal          -> 404
```

## What the plugin does instead

- `assetPattern(target)` matches the name in the release's own asset list (`releaseAssets()`), anchored so `-pure` variants (which drop `nslookup`) never match.
- `legacyVersionPattern` marks a recorded version from the superseded scheme as older than any release, so the upgrade happens once and the state then records `0.4.0`.
- `needsUpdate()` is the single verdict used by both the update path and the status line, so they cannot disagree.

## When this recurs

Any project that bumps its own version while pinning an upstream build in asset names has the same shape. The general rule: when the tag and the asset name carry different versions, match the asset from the release listing and never construct it from the tag.
