---
title: "`!` commands: stdin through a named pipe, output followed from the capture files"
kind: "instruction"
summary: "pi starts every command with stdin closed and `run -q` prints only at exit, so a `!` command could be neither watched nor answered. Feed it with `run --stdin <fifo>` from pi's input dialog and follow `<--dir>/R1/stdout|stderr` for live output; `--jsonl` is per line and hides prompts."
tags: [user-bash, stdin, fifo, interactive, live-output, busybox-run, pi-integration]
created: "2026-11-24T12:32:19.000Z"
updated: "2026-11-24T12:32:19.000Z"
---
A `!` command can now be watched and answered. Both halves were missing, and both were measured before anything was written.

```text
hop                       measured                                                  verdict
busybox run -> guest      `printf 'alice\n' | busybox run [--pty-split|--pty] -- sh -c 'read x'`
                          -> guest reads `alice`; with nothing piped it reads EOF     works
pi -> busybox             spawn(..., { stdio: ["ignore","pipe","pipe"] }); BashOperations.exec
                          (command, cwd, {onData, signal, timeout, env}) has no stdin  no channel
end to end (pi backend)   `read` -> EOF at once; python input() -> EOFError, exit 1;
                          `Proceed? [y/N]` -> answer=[] exit 0                         silent default
real TUI                  typed text never reaches the command                         confirmed
output timing, `run -q`   all of it arrives in one chunk when the command exits        not live
output timing, `--jsonl`  one record per LINE: `Proceed? [y/N] ` appears only after
                          it has been answered                                         no use here
capture files             <root>/R<n>/stdout and stderr grow as bytes arrive, an
                          unterminated prompt included                                 followable
```

## What was built (src/userstdin.ts)

- **Input**: a private folder (mkdtemp, 0700) with a named pipe made by the packaged `busybox mkfifo -m 600`. This process opens it `O_RDWR | O_NONBLOCK` — read-write so the open never blocks and the reader sees no EOF until we close; non-blocking so a guest that stopped reading cannot freeze pi. The wrapper gets `--stdin <fifo>`. pi's local backend still spawns, so kill-the-tree, Esc and env are pi's.
- **Output**: the wrapper also gets `--dir <folder>/runs`, so the run is the only one there (`R1`) and its files can be followed (50 ms poll). What `run -q` prints at exit is the same bytes again and is dropped — unless no run directory ever appeared, in which case it is `run`'s own error and is shown.
- **When the dialog opens**: output stopped on an unfinished line for 0.4 s (a prompt), or 3 s of silence (1.2 s once the person has typed something). Not at once: a dialog flashing over every `!ls` would be worse than none.
- **Esc in the dialog** = end of input (the guest reads EOF), editor returns, command keeps running; a second Esc is pi's normal abort.
- **A question waits 300 s for its answer** (`DEFAULT_STDIN_TIMEOUT_SECONDS`, `PI_MANAGED_TOOLS_STDIN_TIMEOUT`; 0 = for ever), deliberately longer than the 120 s deadline of a model's command: it times a person. The clock exists only while the dialog is open — per question, restarted by each answer — so a working `!` command still has no deadline. The wait is handed to `ctx.ui.input` as `timeout` (pi draws `(299s)` in the title) *and* kept by our own timer, since pi resolves a timed-out dialog and an Esc alike (`undefined`) and other UIs may ignore the option. On expiry the command is **stopped** through the same signal pi's backend kills on; the backend's `aborted` throw is swallowed and `{ exitCode: 124 }` returned, with a `[stopped: the command waited 5m for input …]` line appended to the output. Not EOF: `Do you want to continue? [Y/n]` reads end-of-file as yes.
- **Typed text is not echoed into the output.** That output is recorded in the session and read by the model; a password must stay out of it. Only a line break is added, and only after a prompt.

## Traps met on the way

1. **`cmd < fifo` (shell redirect of busybox's stdin) did not deliver EOF** when the writer closed — the command hung until pi's timeout. **`--stdin <fifo>` does.** Use the flag.
2. **Closing the pipe before `run` has opened it would hang `run`'s open** (no writer left). `end()` therefore waits until the pipe is at least 500 ms old.
3. **With no UI there must be no pipe at all**: nobody will ever write or close it, so the guest would wait forever. Headless, stdin stays empty (as before) and only the live output is new.
4. **`--prune` under `-q` prints `pruned=N keep=20` into the human's output** (and so into context). The live path has a private root and no `--prune`; the old path still has the leak.
5. **The "stdin gets no EOF (it is a pty)" guideline was false** on both the 0.6.1 release and the local build: `run` feeds stdin through the master and ends it with VEOF (BUSYBOX-CONTRACT already said so). It was telling the model to expect a hang that does not happen, and the `IDLE` notice named it as the most common cause.

## What a busybox-side change would replace

The file-following is a workaround for `run` having no live output mode. A `run --live` (or `--tee`) that passes bytes through as they arrive, partial lines included, while still capturing, would let the `!` path keep its run in the shared root (so `busybox log` works again) and drop the poller. The pipe would stay: pi has no stdin to give.

## Verification

`tests/userstdin.test.ts` (28, a stand-in plays `run`); testbench `user-wrap` 26/26 against the real binary (live output, typed answer reaching a guest whose stdin is a tty, Esc → EOF, an unanswered `[Y/n]` stopped at the wait with exit 124 and nothing left running, headless, the off switch, the model's EOF, `busybox_run` stdin); and the real TUI driven by `expect`: two prompts answered in the dialog → `answer=[y] name=[alice]`, `(exit 3)`; Esc → `r=[] rc=1`; with the wait set to 6 s the title counted `(6s)…(1s)` and the row ended `[stopped: the command waited 6s …]`, `(exit 124)`. Not exercised: a real password prompt (`sudo`, `ssh`), Windows (no `mkfifo`; the old path is used), and the kitty keyboard protocol — `expect` gives pi a legacy terminal.
