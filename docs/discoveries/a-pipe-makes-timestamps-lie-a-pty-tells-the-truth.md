---
title: "A pipe makes timestamps lie; a pty tells the truth"
kind: "discovery"
summary: "Buffered writers make every line share one offset; run commands under a pty (stdout a tty) for real intervals, and keep env switches for the runtimes that have them."
tags: [pty, buffering, timing, busybox]
created: "2026-11-23T01:13:50.002Z"
updated: "2026-11-23T01:13:50.002Z"
---
A pipe makes a program lie about time. `printf` to a pipe is block-buffered, so a program that prints three lines 1.2 s apart lands all three at the same offset; on a tty the same code line-buffers and the offsets are real. The wrapper therefore runs every bash command under `busybox run --pty-split` (stdout a tty, stderr a pipe).

```text
C program, printf x3, 1.2s apart, no fflush:
  run -t                  -> [   3.740564 out] line 0 / line 1 / line 2   (all at exit)
  run -t --pty-split      -> [   0.004561 out] line 0
                             [   1.209525 out] line 1
                             [   2.414571 out] line 2
```

## Why both a pty and environment variables

- `PYTHONUNBUFFERED=1` fixes Python; the Ruby prelude (`RUBYOPT=-r…`, `$stdout.sync=true`) fixes Ruby. Those are cheap and should stay.
- C stdio, Java's `System.out` and Go's `bufio.Writer` have **no** environment switch. Only a terminal changes their buffering, so the pty is the general answer and the env vars are the targeted one.

## The cost, stated plainly

`isatty()` becomes true: programs take their interactive path (progress bars, colours — suppressed by `NO_COLOR`/`TERM=dumb`, pagers — `PAGER=cat`), and a confirming prompt reads EOF from the pty rather than hanging. `PI_MANAGED_TOOLS_PTY=off` restores plain pipes, and `command <cmd>` gives one byte-exact unwrapped call. `--pty-split` keeps stderr on its own pipe, so the `err` tag survives; plain `--pty` merges the streams and loses it.
