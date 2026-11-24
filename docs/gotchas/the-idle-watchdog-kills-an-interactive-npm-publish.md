---
title: "The idle watchdog kills an interactive npm publish; the registry 404s for a minute after"
kind: "gotcha"
summary: "A wrapped `npm publish` dies at the 120s silence watchdog while awaiting browser 2FA: run it as a background job, hand the human the auth URL, and wait ~2 min before trusting a 404 from the registry."
tags: [npm, publish, idle-timeout, busybox-job, registry, 2fa]
created: "2026-11-24T14:07:52.224Z"
updated: "2026-11-24T14:07:52.224Z"
---
The 120s silence watchdog kills an interactive `npm publish` while it waits for the browser 2FA — the publish printed its `npmjs.com/auth/cli/...` URL and then went silent, which is indistinguishable from a hang. Publishing therefore has to run **outside** the wrapper's deadline, as a background job, with the auth URL handed to the human.

```text
wrong   busybox run -- npm publish --access public
        → prints the auth URL, waits, killed at 120s: "IDLE — the silence watchdog killed it"
          (nothing was published; the URL died with the process)

right   busybox_job start "npm publish --access public"   (no deadline, own process group)
        → wait_for "npmjs.com/auth/cli/" to hand the human the URL
        → the human clicks it; the job finishes by itself:
          "+ @rob-c/pi-managed-tools@0.23.0"  exit 0
verify  npm view <name>@<version> version --prefer-online     → 0.23.0
        npm view <name>@<version> dist.shasum --prefer-online → matches `npm pack --dry-run`
        npm pack <name>@<version> && tar -xzOf *.tgz package/package.json | jq -r .version
```

## Right after a publish the registry lies for a minute or two

`npm notice Your package is being processed and may take a few minutes` is literal: the version answers **404** and `npm view versions` omits it for ~1–2 minutes (measured: 404 at 14:06, present at 14:08). Never re-run the publish on that 404 — it becomes "cannot publish over the previously published versions", and the real check is `--prefer-online` a couple of minutes later. A `--prefer-online` read also bypasses the local npm cache, which otherwise keeps serving the pre-publish document.

## The auth URL is per attempt

Each publish attempt mints its own `npmjs.com/auth/cli/<uuid>`; an attempt that is killed invalidates its URL, so a killed run has to be restarted rather than resumed. `npm login` beforehand does not remove this second factor — here `npm whoami` returned `rob-c` and the publish *still* demanded a browser auth, which is why the job-and-URL handoff is the reliable shape for any agent-run release.
