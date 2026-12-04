/*
 * pi-managed-tools — keep a set of developer binaries at their latest upstream release.
 * Copyright (C) 2026 Robert Currie
 *
 * This program is free software; you can redistribute it and/or modify it under
 * the terms of the GNU General Public License as published by the Free Software
 * Foundation; version 2 of the License only.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY
 * WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
 * PARTICULAR PURPOSE. See the GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along with this
 * program; if not, see <https://www.gnu.org/licenses/old-licenses/gpl-2.0.html>.
 */
/**
 * Standard input for the human's `!` commands, and their output while they run.
 *
 * Two things were missing between pi and the guest, both measured:
 *
 * 1. pi starts every shell command with its stdin closed (`stdio: ["ignore", …]`) and
 *    its backend has no stdin argument, so nothing a person types can reach a command.
 *    `busybox run` itself does forward input to the guest, pty or not — it just never had
 *    any. A `[y/N]` prompt read end-of-file and took its default, with exit 0.
 * 2. `busybox run -q` prints its capture when the command *exits*, so a `!` command
 *    showed nothing while it ran — not even the question it was asking.
 *
 * Both are closed from this side, with the binary as it is:
 *
 * - input goes through a named pipe: the wrapper is given `--stdin <fifo>`, this process
 *   holds the pipe's other end, and what the person types into pi's input dialog is
 *   written to it. pi's own backend still does the spawning, so process-group killing,
 *   Esc and the environment are exactly pi's;
 * - output is followed from the run's capture files, which `run` writes as the bytes
 *   arrive (an unterminated prompt included). The run gets a private artifact root so
 *   its one run directory is known, and what `run -q` prints at exit — the same bytes a
 *   second time — is dropped.
 *
 * `--jsonl` was the obvious way to get live output and does not serve: it emits a record
 * per *line*, so a prompt with no newline stays invisible until it has been answered.
 *
 * The pieces are separate so each can be tested without a terminal: the channel (pipe and
 * folder), the follower (files to bytes), the asker (when to show the dialog), and the
 * `exec` that ties them to pi's backend.
 */
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendControl } from "./jobs.ts";

/** pi's own shell backend, as far as this module uses it. */
export interface ShellExec {
	exec(
		command: string,
		cwd: string,
		options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv },
	): Promise<{ exitCode: number | null }>;
}

/** The part of `ctx.ui` this module asks through. */
export interface AskUi {
	/** `timeout` (ms) makes pi draw a countdown in the title and dismiss the dialog at zero. */
	input(title: string, placeholder?: string, options?: { signal?: AbortSignal; timeout?: number }): Promise<string | undefined>;
	notify?(message: string, level?: "info" | "warning" | "error"): void;
}

/** Where a live run's input comes from and where its capture is written. */
export interface LiveTarget {
	/** The named pipe to hand to `run --stdin`; absent when using `--ctl` or when nobody can type (no UI). */
	stdinFile?: string;
	/** 0600 control FIFO to hand to `run --ctl` on builds with `run-ctl`. */
	ctlFile?: string;
	/** Direct run folder to hand to `run --run-dir` on builds with `run-ready`. */
	runDir?: string;
	/** A private artifact root for `run --dir`: the run inside it is the only one. */
	artifactDir: string;
}

/**
 * How long the pipe is kept open after it was created, at least.
 *
 * `run` opens the pipe for reading when it starts. If this end were closed before that,
 * the open would wait for a writer that never comes. Half a second is far longer than the
 * spawn takes and far shorter than anyone presses Esc.
 */
const PIPE_SETTLE_MS = 500;

export interface InputChannel extends LiveTarget {
	/** Write to the guest's stdin; false when it could not be delivered. */
	send(text: string): boolean;
	/** End of input: the guest's next read returns end-of-file. */
	end(): void;
	/** Deliver a signal to the child's process group (available on `--ctl` channels). */
	signal?(name: string): boolean;
	/** Forward a PTY resize (`COLSxROWS`) to the child (available on `--ctl` channels). */
	resize?(cols: number, rows: number): boolean;
	/** Close the pipe and delete the folder with everything in it. */
	dispose(): void;
}

/**
 * Make the folder, and the pipe when someone can type into it.
 *
 * On builds with `run-ctl` (`options.useCtl`), `run --ctl <path>` creates the 0600 control
 * FIFO itself — no `mkfifo` subprocess and no `PIPE_SETTLE_MS` close race, plus `sig` and
 * `resize` support. Otherwise falls back to a private `mkfifo` handed to `run --stdin`.
 *
 * Undefined when either cannot be made (no `mkfifo` applet, a read-only temp folder): the
 * caller then runs the command the way it did before.
 */
export function openInputChannel(options: {
	busybox: string;
	withInput: boolean;
	base?: string;
	/** Use native `run --ctl` instead of spawning `mkfifo` + `run --stdin`. */
	useCtl?: boolean;
	/** Use native `run --run-dir` directly instead of scanning `artifactDir` for `R<n>`. */
	useRunDir?: boolean;
}): InputChannel | undefined {
	let dir: string | undefined;
	let fd: number | undefined;
	try {
		// mkdtemp makes it 0700: the pipe carries what a person types, passwords included.
		dir = mkdtempSync(join(options.base ?? tmpdir(), "pi-user-run-"));
		const artifactDir = join(dir, "runs");
		const runDir = options.useRunDir ? join(dir, "run") : undefined;
		if (!options.withInput) {
			const folder = dir;
			return {
				artifactDir,
				...(runDir ? { runDir } : {}),
				send: () => false,
				end: () => {},
				dispose: () => rmSync(folder, { recursive: true, force: true }),
			};
		}
		if (options.useCtl) {
			const folder = dir;
			const ctlFile = join(folder, "ctl");
			let ended = false;
			return {
				ctlFile,
				artifactDir,
				...(runDir ? { runDir } : {}),
				send(text) {
					if (ended || !existsSync(ctlFile)) return false;
					const hex = Buffer.from(text, "utf8").toString("hex");
					return sendControl(ctlFile, [`stdin_raw ${hex}`]).ok;
				},
				end() {
					if (ended) return;
					ended = true;
					if (existsSync(ctlFile)) sendControl(ctlFile, ["eof"]);
				},
				signal(name) {
					if (!existsSync(ctlFile)) return false;
					return sendControl(ctlFile, [`sig ${name.trim().toUpperCase()}`]).ok;
				},
				resize(cols, rows) {
					if (!existsSync(ctlFile) || cols <= 0 || rows <= 0) return false;
					return sendControl(ctlFile, [`resize ${Math.floor(cols)}x${Math.floor(rows)}`]).ok;
				},
				dispose() {
					ended = true;
					rmSync(folder, { recursive: true, force: true });
				},
			};
		}
		const fifo = join(dir, "stdin");
		// Node has no mkfifo; the packaged busybox does, the same on macOS and Linux.
		execFileSync(options.busybox, ["mkfifo", "-m", "600", fifo], { stdio: "ignore", timeout: 5_000 });
		// Read-write, so the open never waits for the other side and the reader sees no
		// end-of-file until this descriptor is closed. Non-blocking, so a guest that has
		// stopped reading can never freeze pi on a write.
		fd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
	} catch {
		if (dir) rmSync(dir, { recursive: true, force: true });
		return undefined;
	}
	const folder = dir;
	const openedAt = Date.now();
	let descriptor: number | undefined = fd;
	let closing: ReturnType<typeof setTimeout> | undefined;
	const close = () => {
		if (closing) clearTimeout(closing);
		closing = undefined;
		if (descriptor === undefined) return;
		try {
			closeSync(descriptor);
		} catch {
			// Already gone: nothing left to close.
		}
		descriptor = undefined;
	};
	return {
		stdinFile: join(folder, "stdin"),
		artifactDir: join(folder, "runs"),
		...(options.useRunDir ? { runDir: join(folder, "run") } : {}),
		send(text) {
			if (descriptor === undefined || closing) return false;
			try {
				const data = Buffer.from(text, "utf8");
				return writeSync(descriptor, data) === data.length;
			} catch {
				// A full pipe (the guest is not reading) or a closed one.
				return false;
			}
		},
		end() {
			if (descriptor === undefined || closing) return;
			const wait = openedAt + PIPE_SETTLE_MS - Date.now();
			if (wait <= 0) close();
			else closing = setTimeout(close, wait);
		},
		dispose() {
			close();
			rmSync(folder, { recursive: true, force: true });
		},
	};
}

export interface Follower {
	/** Emit whatever the capture files have gained since the last call. */
	poll(): void;
	/** Whether a run directory ever appeared: false means `run` never started the command. */
	started(): boolean;
	/** When output last arrived, in ms since the epoch; 0 before any. */
	lastOutputAt(): number;
	/** Whether the last byte shown left a line unfinished — what a prompt looks like. */
	isMidLine(): boolean;
	close(): void;
}

/**
 * Follow the one run under `root`, turning its growing capture files into output.
 *
 * `run` creates `<root>/R<n>/stdout` and `stderr` and appends to them as the guest
 * writes, so reading from where the last read stopped is the live output. The two
 * streams are read in turn; between them the order is as fine as the polling interval,
 * which is all a person watching needs.
 */
export function followRun(root: string | (() => string | undefined), onData: (data: Buffer, stream: "stdout" | "stderr") => void): Follower {
	let runDir: string | undefined;
	const streams = [
		{ name: "stdout", fd: undefined as number | undefined, offset: 0 },
		{ name: "stderr", fd: undefined as number | undefined, offset: 0 },
	];
	const chunk = Buffer.allocUnsafe(64 * 1024);
	let lastAt = 0;
	let lastByte = 0x0a;
	return {
		poll() {
			if (!runDir) {
				if (typeof root === "function") {
					// The caller knows which folder is the run’s (a shared root: see live.ts).
					runDir = root();
				} else {
					try {
						const found = readdirSync(root).find((name) => /^R\d+$/.test(name));
						if (found) runDir = join(root, found);
					} catch {
						// The root is made by `run` itself; until then there is nothing to read.
					}
				}
				if (!runDir) return;
			}
			// The stream written to longest ago is read first. The two captures are separate
			// files, so within one poll that is all there is to say which came first — and it
			// matters for the commonest pair: a warning on stderr, then a prompt on stdout with
			// no newline. Read stdout-first, the screen showed `Proceed? [y/N] warning: …` and
			// the last byte seen was the warning's newline, so the call did not look like one
			// waiting at a prompt. Equal times (a coarse filesystem clock) keep stdout first.
			const order: { stream: (typeof streams)[number]; writtenAt: bigint }[] = [];
			for (const stream of streams) {
				if (stream.fd === undefined) {
					try {
						stream.fd = openSync(join(runDir, stream.name), "r");
					} catch {
						continue;
					}
				}
				let writtenAt = 0n;
				try {
					writtenAt = fstatSync(stream.fd, { bigint: true }).mtimeNs;
				} catch {
					// Unreadable times leave the old order.
				}
				order.push({ stream, writtenAt });
			}
			order.sort((a, b) => (a.writtenAt < b.writtenAt ? -1 : a.writtenAt > b.writtenAt ? 1 : 0));
			for (const { stream } of order) {
				if (stream.fd === undefined) continue;
				for (;;) {
					let read = 0;
					try {
						read = readSync(stream.fd, chunk, 0, chunk.length, stream.offset);
					} catch {
						break;
					}
					if (read <= 0) break;
					stream.offset += read;
					lastAt = Date.now();
					lastByte = chunk[read - 1] as number;
					// A copy: the buffer is reused for the next read.
					onData(Buffer.from(chunk.subarray(0, read)), stream.name as "stdout" | "stderr");
				}
			}
		},
		started: () => runDir !== undefined,
		lastOutputAt: () => lastAt,
		isMidLine: () => lastByte !== 0x0a,
		close() {
			for (const stream of streams) {
				if (stream.fd === undefined) continue;
				try {
					closeSync(stream.fd);
				} catch {
					// Nothing to do about a descriptor that is already closed.
				}
				stream.fd = undefined;
			}
		},
	};
}

/** How long output must have stopped on an unfinished line before the dialog opens. */
export const PROMPT_QUIET_MS = 400;
/** How long a command may be silent, having printed nothing unfinished, before it opens anyway. */
export const SILENT_QUIET_MS = 3_000;
/** The same, once the person has already typed something to this command. */
export const ANSWERED_QUIET_MS = 1_200;
/** How close to the full wait a dismissed dialog must have been open to count as timed out. */
const TIMEOUT_SLACK_MS = 250;
/** The status a command stopped for an unanswered question exits with: `timeout(1)`'s. */
export const STDIN_TIMEOUT_EXIT = 124;

/** `5m`, `90s`, `2m 30s`: a wait in the words a person would use. */
export function describeWait(ms: number): string {
	const seconds = Math.round(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	const rest = seconds % 60;
	if (minutes === 0) return `${seconds}s`;
	return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

/**
 * The line added to a command's output when it was stopped for an unanswered question.
 *
 * In the output on purpose: that is what the session records and the model reads, and
 * "(exit 124)" alone would look like the command's own failure.
 */
export function stdinTimeoutNotice(ms: number): string {
	return `[stopped: the command waited ${describeWait(ms)} for input and none was typed. It was not a failure of the command. PI_MANAGED_TOOLS_STDIN_TIMEOUT=<seconds> changes the wait; 0 removes it.]`;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

/**
 * A command as a dialog title: one line, and short. pi draws "enter submit · escape
 * cancel" under it, so the title only has to say what cancel means here.
 */
export function inputTitle(command: string): string {
	const flat = command.replace(/\s+/g, " ").trim();
	const short = flat.length > 40 ? `${flat.slice(0, 39)}…` : flat;
	return `Input for: ${short}  (Esc ends its input)`;
}

/**
 * Offer the input dialog while the command runs, at the moments it looks like it is
 * waiting.
 *
 * Not from the first instant: most `!` commands never read anything, and a dialog that
 * flashed over every `ls` would be worse than no dialog. It opens when output has
 * stopped on an unfinished line (`Proceed? [y/N] `, `Password: `) for a moment, or when
 * the command has been silent for a few seconds — sooner once the person has already
 * typed to it. Each line the person submits goes to the guest; Esc ends the input (the
 * guest reads end-of-file) and gives the editor back, and the command keeps running
 * until it finishes or a second Esc stops it, as before.
 *
 * What is typed is not added to the output: the row is recorded in the session and read
 * by the model, and a password must not be. Only the line break the Enter key would have
 * produced is shown, and only after a prompt, so the next output starts on its own line.
 *
 * The wait is bounded: each time the dialog opens the person has `inputTimeoutMs` to
 * answer, with pi's countdown in the title. When it runs out `onTimeout` is called and
 * nothing more is asked. That is deliberately not "end of input": a `[Y/n]` that read
 * end-of-file would take *yes* for an answer nobody gave, so the caller stops the command
 * instead. The clock only runs while the dialog is open — a command that is working, or
 * that the person has already said Esc to, is never timed by it.
 */
export async function askWhileRunning(options: {
	ui: AskUi;
	title: string;
	channel: Pick<InputChannel, "send" | "end">;
	follower: Pick<Follower, "lastOutputAt" | "isMidLine">;
	/** Aborted when the command has ended. */
	done: AbortSignal;
	/** Called after a line was delivered in answer to a prompt, to end the prompt's line on screen. */
	onAnswered: () => void;
	startedAt?: number;
	promptQuietMs?: number;
	silentQuietMs?: number;
	answeredQuietMs?: number;
	/** How long one question may go unanswered; 0 or absent waits for as long as it takes. */
	inputTimeoutMs?: number;
	/** Called once when a question went unanswered for that long. */
	onTimeout?: () => void;
}): Promise<void> {
	const inputTimeout = options.inputTimeoutMs !== undefined && options.inputTimeoutMs > 0 ? options.inputTimeoutMs : 0;
	const promptQuiet = options.promptQuietMs ?? PROMPT_QUIET_MS;
	const silentQuiet = options.silentQuietMs ?? SILENT_QUIET_MS;
	const answeredQuiet = options.answeredQuietMs ?? ANSWERED_QUIET_MS;
	let quietFrom = options.startedAt ?? Date.now();
	let sentAt = 0;
	// A prompt is output that stopped mid-line *since the last answer*: the line an answer
	// was given to is finished, whatever its last byte was.
	const atPrompt = () => options.follower.isMidLine() && options.follower.lastOutputAt() >= sentAt;
	while (!options.done.aborted) {
		const since = Math.max(quietFrom, options.follower.lastOutputAt());
		const needed = atPrompt() ? promptQuiet : sentAt > 0 ? answeredQuiet : silentQuiet;
		const wait = since + needed - Date.now();
		if (wait > 0) {
			await pause(Math.min(wait, 100), options.done);
			continue;
		}
		// One dialog, dismissed by whichever comes first: the command ending, or the wait
		// running out. The wait is kept here as well as handed to pi (which draws the
		// countdown), so it holds under a UI that ignores the option.
		const openedAt = Date.now();
		const dialog = new AbortController();
		const onDone = () => dialog.abort();
		options.done.addEventListener("abort", onDone, { once: true });
		let isExpired = false;
		const clock =
			inputTimeout > 0
				? setTimeout(() => {
						isExpired = true;
						dialog.abort();
					}, inputTimeout)
				: undefined;
		let line: string | undefined;
		try {
			line = await options.ui.input(options.title, "", {
				signal: dialog.signal,
				...(inputTimeout > 0 ? { timeout: inputTimeout } : {}),
			});
		} finally {
			if (clock) clearTimeout(clock);
			options.done.removeEventListener("abort", onDone);
		}
		if (options.done.aborted) return;
		if (line === undefined) {
			// pi answers a timed-out dialog and a dismissed one alike, so the clock tells
			// them apart: only a dialog that was open for the whole wait timed out.
			if (isExpired || (inputTimeout > 0 && Date.now() - openedAt >= inputTimeout - TIMEOUT_SLACK_MS)) {
				// It printed while the dialog was open: it was working, not waiting for an answer.
				// (A build with one three-second pause used to be stopped five minutes later, mid-work,
				// as "waited for input and none was typed".)
				if (options.follower.lastOutputAt() > openedAt) {
					quietFrom = Date.now();
					continue;
				}
				options.onTimeout?.();
				return;
			}
			// Esc: nothing more will be typed, so the guest must not wait for it.
			options.channel.end();
			return;
		}
		const wasAtPrompt = atPrompt();
		if (!options.channel.send(`${line}\n`)) {
			options.ui.notify?.("The command is not reading its input: that line was not delivered.", "warning");
			options.channel.end();
			return;
		}
		if (wasAtPrompt) options.onAnswered();
		sentAt = Date.now();
		quietFrom = sentAt;
	}
}

/** How often the capture files are read, in ms: fast enough to feel live. */
const POLL_MS = 50;
/** The most of `run`'s own exit-time output that is kept in case the run never started. */
const HELD_LIMIT = 256 * 1024;

/**
 * An `exec` for the human's `!` commands that lets them see and answer the command.
 *
 * `local` is pi's backend and still runs everything. `fallback` is how the command ran
 * before this existed; it is used whenever the pipe or the folder cannot be set up, or
 * the command is one the wrapper leaves alone (the `command` escape).
 */
export function interactiveExec(options: {
	local: ShellExec;
	fallback: ShellExec["exec"];
	busybox: string;
	/** Build the wrapped command for a live run, or undefined to leave it unwrapped. */
	wrap(command: string, live: LiveTarget): string | undefined;
	/** The dialog to ask through; absent (no UI), stdin is empty, as it always was. */
	ui?: AskUi;
	base?: string;
	pollMs?: number;
	promptQuietMs?: number;
	silentQuietMs?: number;
	answeredQuietMs?: number;
	/** How long one question may go unanswered before the command is stopped; 0 never stops it. */
	inputTimeoutMs?: number;
	/** Use `run --ctl` instead of `mkfifo` + `run --stdin`. */
	useCtl?: boolean;
	/** Use `run --run-dir` directly instead of scanning `artifactDir`. */
	useRunDir?: boolean;
	/**
	 * Given what `run` itself printed when the command exited — its own view of the run,
	 * which the person's screen never shows because the capture files were followed
	 * instead. With a timeline-taking wrapper that is the timeline, for the model.
	 */
	onView?: (result: { command: string; view: string; notice?: string }) => void;
}): ShellExec["exec"] {
	return async (command, cwd, execOptions) => {
		const channel = openInputChannel({
			busybox: options.busybox,
			withInput: options.ui !== undefined,
			base: options.base,
			useCtl: options.useCtl,
			useRunDir: options.useRunDir,
		});
		if (!channel) return options.fallback(command, cwd, execOptions);
		const wrapped = options.wrap(command, {
			stdinFile: channel.stdinFile,
			ctlFile: channel.ctlFile,
			runDir: channel.runDir,
			artifactDir: channel.artifactDir,
		});
		if (!wrapped) {
			channel.dispose();
			return options.fallback(command, cwd, execOptions);
		}
		const startedAt = Date.now();
		const target = channel.runDir
			? () => (existsSync(join(channel.runDir as string, "meta")) || existsSync(join(channel.runDir as string, "stdout")) ? channel.runDir : undefined)
			: channel.artifactDir;
		const follower = followRun(target, execOptions.onData);
		const done = new AbortController();
		const timer = setInterval(() => follower.poll(), options.pollMs ?? POLL_MS);
		// The command is stopped through the signal pi's backend already kills on: the
		// person's Esc, or a question nobody answered in time.
		const stop = new AbortController();
		const onOuterAbort = () => stop.abort();
		if (execOptions.signal?.aborted) stop.abort();
		else execOptions.signal?.addEventListener("abort", onOuterAbort, { once: true });
		let isUnanswered = false;
		const asking = options.ui
			? askWhileRunning({
					ui: options.ui,
					title: inputTitle(command),
					channel,
					follower,
					done: done.signal,
					onAnswered: () => execOptions.onData(Buffer.from("\n")),
					startedAt,
					promptQuietMs: options.promptQuietMs,
					silentQuietMs: options.silentQuietMs,
					answeredQuietMs: options.answeredQuietMs,
					inputTimeoutMs: options.inputTimeoutMs,
					onTimeout: () => {
						isUnanswered = true;
						stop.abort();
					},
				}).catch(() => {})
			: Promise.resolve();
		// What `run -q` prints when the command exits is the capture, a second time. It is
		// only worth showing when no run ever started: then it is the reason why.
		const held: Buffer[] = [];
		let heldBytes = 0;
		let result: { exitCode: number | null } | undefined;
		let failure: unknown;
		try {
			result = await options.local.exec(wrapped, cwd, {
				...execOptions,
				signal: stop.signal,
				onData: (data) => {
					if (heldBytes >= HELD_LIMIT) return;
					held.push(data);
					heldBytes += data.length;
				},
			});
		} catch (error) {
			failure = error;
		} finally {
			clearInterval(timer);
			done.abort();
			execOptions.signal?.removeEventListener("abort", onOuterAbort);
			// The command has ended, so the files are complete: one last read.
			follower.poll();
			if (!follower.started()) for (const data of held) execOptions.onData(data);
			const wasMidLine = follower.isMidLine();
			follower.close();
			channel.dispose();
			await asking;
			const notice = isUnanswered ? stdinTimeoutNotice(options.inputTimeoutMs ?? 0) : undefined;
			if (notice) {
				// Said in the output, where the session records it and the model reads it;
				// on a line of its own, after the question it was stopped at.
				execOptions.onData(Buffer.from(`${wasMidLine ? "\n" : ""}${notice}\n`));
			}
			if (follower.started() && held.length > 0) {
				try {
					options.onView?.({ command, view: Buffer.concat(held).toString("utf8"), notice });
				} catch {
					// A view nobody could keep is not a reason to fail the command.
				}
			}
		}
		// Stopped for an unanswered question: the backend reports that as an abort, which
		// pi would show as a failed command. It is a timeout, with timeout(1)'s status.
		if (isUnanswered) return { exitCode: STDIN_TIMEOUT_EXIT };
		if (failure !== undefined) throw failure;
		return result as { exitCode: number | null };
	};
}
