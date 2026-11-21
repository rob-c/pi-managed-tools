---
title: "npm publish needs interactive 2FA, so an agent cannot publish"
kind: "gotcha"
summary: "npm publish from this machine fails with EOTP and a browser auth URL; a non-interactive agent run cannot finish it — hand the command to the user, and remember a scoped first publish needs --access public."
tags: [npm, publish, 2fa, scoped-package, ci]
created: "2026-11-21T13:11:18.239Z"
updated: "2026-11-21T13:11:18.239Z"
---
Publishing this package from a shell cannot be done unattended: the `rob-c` npm account requires a one-time password, so `npm publish` stops with `EOTP` and prints a browser URL instead of uploading. A scoped package also defaults to restricted on its first publish, so `--access public` is mandatory or the gallery and anonymous installs see nothing.

## What the failure looks like

```text
npm error code EOTP
npm error This operation requires a one-time password.
npm error Open this URL in your browser to authenticate:
npm error   https://www.npmjs.com/auth/cli/...
```

Tarball prep (`npm pack --dry-run`) and the full local preflight (`npm test`, `npm run typecheck`) succeed first and are worth doing before handing over — the only blocked step is the upload itself.

## Options, in order of durability

1. **User runs it interactively** — `npm publish --access public` (bump the version first if that version was already published under the name). Fastest, no infrastructure.
2. **GitHub Actions with provenance** — `npm publish --provenance` from a workflow with `permissions: id-token: write`, supplying `NPM_TOKEN` as a secret. Note the chicken-and-egg: npm's trusted-publisher (OIDC) settings live on the *existing* package page, so at least one version must be published by token or by hand before OIDC can be configured.
3. A granular **automation token** in `~/.npmrc` bypasses OTP, but puts a publishing credential on the workstation.

## Renaming a package

A published name stays burned forever (unpublish is 72h and the number is not reused). Renaming to a scope is therefore a *new* package, not a move: publish under the new name, then `npm deprecate <old>@'*' 'renamed to <new>'` so anyone landing on the old one is told where to go. Internal identifiers — state files, tool names, status keys — do not have to follow the package name, and here they deliberately did not, because renaming `.pi-managed-tools.json` would orphan every recorded version and force a full re-download.

```text
package name  ──> @rob-c/pi-managed-tools   (install spec: npm:@rob-c/pi-managed-tools)
state file    ──> .pi-managed-tools.json    (unchanged, on purpose)
tool/command  ──> managed_tools / /managed-tools (unchanged, on purpose)
```
