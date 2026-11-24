---
title: "npm publish now needs a manual OTP: the masked-URL EOTP dead end"
kind: "gotcha"
summary: "With a valid session, npm publish fails EOTP with a masked URL and no browser path: run `npm publish --access public --otp=<code>` or publish from the user's own terminal; do the commit and tag first."
tags: [npm, publish, otp, 2fa, release, eotp]
created: "2026-11-24T17:57:17.179Z"
updated: "2026-11-24T17:57:17.179Z"
---
`npm publish` on this machine now fails with **EOTP and a masked auth URL** when run non-interactively, which breaks the background-job publish recipe that worked for 0.24.0 and 0.24.1. The commit and tag for a release still go through; only the upload needs a human-supplied one-time password.

```text
npm publish --access public                       (job) → EOTP, URL printed as ***
npm publish --access public --auth-type=web       (job) → same
busybox run -q --pty -- npm publish --access public(job) → sits silently at "Enter OTP:"
                                                           until stopped (103 s)
npm view @rob-c/pi-managed-tools version               → unchanged (0.24.1): nothing landed
```

Two working paths, both needing the human: `npm publish --access public --otp=<6 digits>` (code lives ~30 s, so it must be run the moment it is sent), or `npm publish --access public` in the user's own terminal where npm can prompt.

## Why the earlier recipe stopped working

The 0.24.x publishes hit the *web-login* flow: npm printed `Authenticate your account at: https://www.npmjs.com/auth/cli/<uuid>`, waited, and completed when the browser auth arrived — which is why handing that URL to the user was enough. With a valid session token the flow changes: npm demands an OTP for the write and prints the CLI URL only as a **token-retrieval** link (`/-/v1/done?authId=…`), masked as `***` because the process has no tty. The debug log under `~/.npm/_logs/` masks it too, so there is nothing to hand over. `--auth-type=web` does not change it, and a pty (which does reach npm's `Enter OTP:` prompt) shows no prompt text at all — the child is silent until a code is typed.

## What to do instead, in order

1. Try `--otp` with a code the user reads out — cheapest, no stored credential.
2. Otherwise ask the user to run the publish in their terminal.
3. Only then consider an npm granular access token with 2FA bypass: npm's own login output now warns that 2FA-bypass tokens are being restricted for direct publishing, so this is not a durable fix.

## Release order that keeps this cheap

Do everything independent of auth first — gates (`npx tsc -p . --noEmit`, `npm test`, `node scripts/testbench.mjs`), the three-place version bump (`package.json`, `USER_AGENT` in `src/extension.ts`, the changelog's `[Unreleased]` heading), the release commit and the annotated tag — and only then ask for the OTP. A blocked publish then costs one message instead of a half-finished release, and `npm view <name>@<version> dist.shasum --prefer-online` (compared with `npm pack --dry-run`) is the check that it landed.
