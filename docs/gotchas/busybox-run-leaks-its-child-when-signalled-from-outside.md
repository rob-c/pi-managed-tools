---
title: "busybox run used to leak its child when signalled from outside"
kind: "gotcha"
summary: "Fixed in 0.5.0: run's handler sat on the wrong signals and the child sat in its own group; keep the N-1 deadline anyway, it costs nothing."
tags: []
created: "2026-11-22T20:55:40.569Z"
updated: "2026-11-23T01:14:12.929Z"
---
**Fixed in busybox-static 0.5.0.** A SIGTERM to `run` used to exit 143 and leave the child alive: `bb_signals()` takes `1 << signo`, `run` passed `1 << (signo - 1)`, so the handler sat on SIGHUP/SIGALRM, and the child's `setpgid(0,0)` put it in a group a group-kill of `run` could not reach. 0.5.0 fixes the mask and adds a watchdog in its own process group that kills the command's group when the wrapper disappears for any reason, SIGKILL included.

```text
before 0.5.0                          with 0.5.0
kill -TERM run  -> exit 143            kill -TERM run  -> exit 3, cancelled=true
                   sleep 31337 alive                     no survivor
kill -9   run   -> sleep 31337 alive   kill -9   run   -> no survivor (watchdog)
```

## Verified on 0.5.0

```sh
run -t -- sh -c 'sleep 31337' & kill -TERM $!
run -t -- sh -c 'sleep 31337' & kill -9   $!
```

## What still applies to a wrapper

- Keep taking the harness deadline over one second earlier (`--timeout N-1`): the applet then owns the deadline and still prints the timeline, and it costs nothing.
- Keep the tool-side backstop (stop waiting a few seconds after TERM) so a wedged wrapper cannot hold a tool call open.
- Two concurrent runs in one artifact root used to collide on a run id and truncate each other's artifacts; also fixed in 0.5.0, which matters because pi issues bash calls in parallel.
