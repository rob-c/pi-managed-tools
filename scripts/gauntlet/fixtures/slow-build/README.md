# app

    ./build.sh      # builds dist/app
    dist/app        # prints "app <version> words=0"

A build should take about three seconds, nearly all of it the compiler.

## Steps

`buildsys/driver.py` runs, in order: `fetch-manifest`, `resolve-deps`, `codegen`,
`compile`, `link`, `package` (`buildsys/steps.py`).

## The dependency cache lock

`resolve-deps` writes `.cache/deps.json` under `.cache/deps.lock`, because the IDE's
indexer reads that cache. The lock comes from `platformkit/lockutil.py`, the platform
team's lock helper. What a build can rely on:

- The lock is held only while `.cache/deps.json` is written, and is released afterwards.
- The lock file holds the owner's PID. A lock whose PID is not a running process is
  stale -- left by a build that was killed -- and is taken over at once, without waiting.
- A lock held by a live process is waited for.
