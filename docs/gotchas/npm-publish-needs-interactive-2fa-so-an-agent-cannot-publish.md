---
title: "EOTP does not mean the npm publish failed — check the registry"
kind: "gotcha"
summary: "An npm publish that fails with EOTP can still land after the browser auth completes — verify with `npm view <name> --json` and compare the shasum; \"cannot publish over previously published versions\" is the confirmation."
tags: [npm, publish, eotp, 2fa, scoped-package, ci]
created: "2026-11-21T13:11:18.239Z"
updated: "2026-11-21T13:30:26.971Z"
---
When the web-auth session has simply *expired* (the 0.16.0-era login gone stale), `npm publish` fails instantly with **E404 Not Found on PUT** — not EOTP, no browser URL — because the registry answers "no permission" as "no such package" for scopes it cannot see. `npm whoami` returning 401 is the tell. The fix is interactive: `npm login` (opens the browser), then retry the publish.

`npm publish` failing with `EOTP` does **not** mean the upload failed: once the browser auth completes, the publish can land afterwards, and the next attempt then fails with `You cannot publish over the previously published versions`. Treat EOTP as "check the registry" rather than "not published". A scoped package also defaults to restricted on first publish, so `--access public` is mandatory.

## The sequence that actually happened

```text
npm publish --access public   -> npm error code EOTP + browser URL
   ...browser auth completed...
npm view @rob-c/pi-managed-tools -> 0.16.0  (13:26:29Z, shasum 6b2cb7a0... == local tarball)
npm publish --access public   -> "You cannot publish over the previously published versions: 0.16.0"
```

The second error is the *confirmation*, not a new problem. So after any EOTP, before retrying or bumping the version, run `npm view <name> --json | jq '{versions, time}'` and compare `dist.shasum` against `npm pack --dry-run`.

## What makes a publish unattended-safe

- `npm config ls -l | grep auth-type` → `web` plus `otp = null` means writes always need an interactive one-time password; a `~/.npmrc` `_authToken` alone does not bypass it.
- An npm **automation/granular token** with 2FA-bypass does publish without OTP, but stores a publishing credential on the workstation.
- CI `npm publish --provenance` needs `permissions: id-token: write` *and* trusted-publisher settings that live on the existing package page — so the first version of a name still goes up by hand or by token.

## Renaming a package

A published name stays burned (unpublish is 72h and the number is not reused), so a rename is a new package, not a move. Internal identifiers — state file, tool name, status key — do not have to follow the package name, and here they deliberately did not, because renaming `.pi-managed-tools.json` would orphan every recorded version and force a full re-download.
