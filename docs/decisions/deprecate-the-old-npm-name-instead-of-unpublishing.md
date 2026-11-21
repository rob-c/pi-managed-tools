---
title: "Deprecate the old npm name instead of unpublishing it"
kind: "decision"
summary: "Rename npm packages with `npm deprecate`, not unpublish: unpublish is irreversible, breaks existing installs, and the 72h window (this case: 25 min, zero downloads) only decides legality, not wisdom."
tags: [npm, unpublish, deprecate, rename, scoped-package]
created: "2026-11-21T13:28:47.008Z"
updated: "2026-11-21T13:28:47.008Z"
---
Renaming this package to a scope is a *new* npm name, not a move, so the old unscoped `pi-managed-tools` does not need to be unpublished — deprecate it instead. An unpublish is irreversible, breaks any existing install including this workstation's own `npm:pi-managed-tools` entry, and buys nothing that one `npm deprecate` command does not.

## Why deprecation is the default

`npm deprecate pi-managed-tools@'*' 'renamed to @rob-c/pi-managed-tools'` makes every install of the old name print a warning naming the replacement, keeps the name resolving, and keeps it in the owner's hands. Unpublishing instead removes the name for everyone, puts it under a 24h republish block, and shows a 404 rather than a redirect — a worse signal for a package whose value is being trusted to overwrite binaries.

## The rules that decide what is even possible

- npm's unpublish window for a package with no dependents is **72 hours** after publish; `pi-managed-tools` was 25 minutes old with zero downloads when this was decided, so unpublish was legal, not required.
- Versions are scoped to a name, so `0.15.1` being consumed on `pi-managed-tools` does not block `0.16.0` on `@rob-c/pi-managed-tools`.
- A scoped package's first publish defaults to restricted: `npm publish --access public` is mandatory or the gallery and anonymous installs cannot read it.
- Both publish and unpublish require the account's one-time password, so unpublish is not the cheaper path — see the EOTP gotcha doc.

## Order that cannot strand you

```text
npm publish --access public                                  1. new name exists
pi remove npm:pi-managed-tools \n  && pi install npm:@rob-c/pi-managed-tools   2. settings point at it
npm deprecate pi-managed-tools@'*' 'renamed to …'            3. tombstone, not removal
```

Removing the old name first (publish → unpublish → install) leaves the working install unresolvable for however long step 2 takes. Publish-then-switch-then-deprecate never has a broken window.
