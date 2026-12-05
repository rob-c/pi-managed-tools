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
 * Background jobs for the model: a command that has to outlive one tool call.
 *
 * pi's bash tool has no background mode. A dev server started with a normal bash call
 * runs into the deadline and comes back as a TIMEOUT; one started with `&` keeps running
 * and its output is gone. `busybox_job` starts the command under its own `busybox run`,
 * detached from the call that started it, and reads the run's capture files — which `run`
 * appends to as the bytes arrive — whenever the model asks.
 *
 * What was measured against the packaged binary, and what this module therefore relies on:
 *
 * - `<root>/R1/stdout` and `<root>/R1/stderr` grow live, an unterminated line included;
 * - `<root>/R1/meta` exists from the first moment as a *placeholder* (`exit_code=0`,
 *   `duration_ms=0`, `pgid=0`) and is rewritten in place when the run ends. Its presence
 *   says nothing, and its `exit_code=0` while running is not a result: only a meta with a
 *   process group in it is final;
 * - `<root>/R1/timeline` is written once, when the run ends, so it cannot serve a live
 *   view. The two stream files are read instead, which costs the exact order *between*
 *   the streams (it is as fine as the polling interval) and nothing else;
 * - `--pgid` prints at exit too, so the child's process group is not known while it runs;
 * - SIGTERM to `run` makes it stop the child's process group (TERM, then KILL after its
 *   two-second grace) and record `cancelled=1`; its own deadline records `timed_out=1`;
 * - a multi-line command is written into `meta` verbatim after `cmd=`, so a line of the
 *   command can look like a field. The real fields follow it: the last one wins.
 *
 * The pure parts — the unread buffer, the labelled view, the literal watch, the meta
 * parser and the sentences — are exported so they can be tested without a binary.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { closeSync, constants, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runAppletJson } from "./agentops.ts";
import { busyboxAvailable, busyboxBinaryPath } from "./agenttools.ts";
import { blockReason, guardEnabled, guardVerdict, toolCommandReason, toolCommandVerdict } from "./guard.ts";
import { UNBUFFERED_ENV } from "./wrap.ts";

/** How many jobs may be running at once. */
export const JOB_LIMIT = 8;
/** The byte budget of one returned view, unless `max_bytes` says otherwise. */
export const DEFAULT_VIEW_BYTES = 6000;
/** The largest `wait_s`: under pi's own two-minute deadline for a tool call. */
export const MAX_WAIT_SECONDS = 110;
/** How long `start` waits for a first sign of life, unless told otherwise. */
export const DEFAULT_START_WAIT_SECONDS = 5;
/** A job nobody stopped ends after this long. */
export const DEFAULT_MAX_RUNTIME_SECONDS = 3600;
/** How long `stop` gives `run` to end the command itself before the fallback. */
export const STOP_GRACE_MS = 5_000;

/** How long `run` is given to end the command's group by itself: its SIGTERM, its 2 s grace, its SIGKILL. */
const RUN_GRACE_MS = 3_000;
/** Output nobody has asked for yet is kept in memory up to this size; the files keep all of it. */
export const UNREAD_LIMIT_BYTES = 1024 * 1024;
/** How often a job's capture files are read, in ms: the granularity of the order between streams. */
const POLL_MS = 100;
/** Ended jobs stay listed so a late `status` gets an answer; beyond this the oldest are forgotten. */
const REMEMBERED_JOBS = 24;
const MIN_VIEW_BYTES = 200;
const MAX_VIEW_BYTES = 200_000;

export type StreamName = "out" | "err";

/** A run of output from one stream, in the order it was read. */
export interface Segment {
	stream: StreamName;
	text: string;
}

/**
 * The output of a job that has not been returned to the model yet.
 *
 * Adjacent pieces of one stream are joined, so a line that arrived in two reads is one
 * line again. Past the limit the oldest bytes are dropped and counted: a job nobody
 * polls for an hour must not grow without bound, and the view says how much is missing.
 */
export class UnreadOutput {
	private segments: Segment[] = [];
	private bytes = 0;
	private dropped = 0;
	private readonly limit: number;

	constructor(limit: number = UNREAD_LIMIT_BYTES) {
		this.limit = limit;
	}

	push(stream: StreamName, text: string): void {
		if (text === "") return;
		const last = this.segments[this.segments.length - 1];
		if (last && last.stream === stream) last.text += text;
		else this.segments.push({ stream, text });
		this.bytes += Buffer.byteLength(text);
		while (this.bytes > this.limit) {
			const head = this.segments[0] as Segment;
			const over = this.bytes - this.limit;
			const size = Buffer.byteLength(head.text);
			if (size <= over) {
				this.segments.shift();
				this.bytes -= size;
				this.dropped += size;
				continue;
			}
			// A character is at least a byte, so `over` characters cover the excess; a
			// surrogate pair is not cut in half.
			let cut = Math.min(over, head.text.length);
			const code = head.text.charCodeAt(cut);
			if (code >= 0xdc00 && code <= 0xdfff) cut += 1;
			const gone = Buffer.byteLength(head.text.slice(0, cut));
			head.text = head.text.slice(cut);
			this.bytes -= gone;
			this.dropped += gone;
		}
	}

	/** What is waiting, without taking it. */
	peek(): readonly Segment[] {
		return this.segments;
	}

	/** Take everything: the next call starts from here. */
	take(): { segments: Segment[]; droppedBytes: number } {
		const taken = { segments: this.segments, droppedBytes: this.dropped };
		this.segments = [];
		this.bytes = 0;
		this.dropped = 0;
		return taken;
	}
}

/** One line of the view, with the stream it came from. */
export interface ViewLine {
	stream: StreamName;
	text: string;
	/** Bytes of the job's output this line stands for, its newline included. */
	rawBytes: number;
}

/**
 * Cut the segments into lines, each belonging to one stream.
 *
 * A line left unfinished by one stream and followed by the other stream ends there: the
 * view is labelled per line, and a line that mixed both streams could carry no label.
 */
export function toLines(segments: readonly Segment[]): ViewLine[] {
	const lines: ViewLine[] = [];
	let open: ViewLine | undefined;
	for (const segment of segments) {
		const parts = segment.text.split("\n");
		for (let index = 0; index < parts.length; index++) {
			const part = parts[index] as string;
			const isTerminated = index < parts.length - 1;
			if (!open || open.stream !== segment.stream) {
				// What follows the last newline of a segment is empty: not a line.
				if (part === "" && !isTerminated) continue;
				open = { stream: segment.stream, text: "", rawBytes: 0 };
				lines.push(open);
			}
			open.text += part;
			open.rawBytes += Buffer.byteLength(part) + (isTerminated ? 1 : 0);
			if (isTerminated) open = undefined;
		}
	}
	return lines;
}

/** What marks a stderr line in the view. stdout lines carry nothing. */
export const STDERR_LABEL = "err| ";

export interface View {
	/** The labelled lines, joined by newlines; empty when there is nothing to show. */
	text: string;
	lines: number;
	/** Bytes of the job's own output that are shown. */
	shownBytes: number;
	/** Bytes of the job's own output that are not: the start, when it was over budget. */
	droppedBytes: number;
}

/**
 * Render output for the model: stderr lines labelled, the end kept when over budget.
 *
 * The end, because what a server printed last is what says whether it is up. The number
 * of bytes left out is exact, in the job's own bytes, so the view never passes for whole.
 */
export function renderView(segments: readonly Segment[], maxBytes: number = DEFAULT_VIEW_BYTES): View {
	const lines = toLines(segments);
	const total = lines.reduce((sum, line) => sum + line.rawBytes, 0);
	const shown: string[] = [];
	let used = 0;
	let shownBytes = 0;
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index] as ViewLine;
		const label = line.stream === "err" ? STDERR_LABEL : "";
		const cost = Buffer.byteLength(label) + Buffer.byteLength(line.text) + (shown.length > 0 ? 1 : 0);
		if (used + cost <= maxBytes) {
			shown.unshift(label + line.text);
			used += cost;
			shownBytes += line.rawBytes;
			continue;
		}
		// Not even the last line fits: its end is shown, cut on a character boundary.
		if (shown.length === 0) {
			const room = Math.max(0, maxBytes - Buffer.byteLength(label) - Buffer.byteLength("…"));
			const bytes = Buffer.from(line.text);
			let from = Math.max(0, bytes.length - room);
			while (from < bytes.length && ((bytes[from] as number) & 0xc0) === 0x80) from += 1;
			const tail = bytes.subarray(from);
			shown.unshift(`${label}…${tail.toString("utf8")}`);
			shownBytes += tail.length + (line.rawBytes - bytes.length);
		}
		break;
	}
	return { text: shown.join("\n"), lines: shown.length, shownBytes, droppedBytes: total - shownBytes };
}

export interface LiteralWatch {
	/** Feed the next piece of a stream; true once the literal or pattern has been seen. */
	feed(stream: StreamName, text: string): boolean;
	readonly seen: boolean;
	readonly matchedBy?: string;
}

/**
 * Watch for a literal string in output that arrives in pieces.
 *
 * The files are read in whatever chunks the job wrote, so `listening on` can arrive as
 * `listen` and `ing on`. Each stream keeps the last few characters it saw — one fewer
 * than the literal is long — which is exactly enough to find a match across the join,
 * and the two streams are kept apart: a match is never made of both.
 */
export function watchLiteral(literal: string, seed: Partial<Record<StreamName, string>> = {}): LiteralWatch {
	// `seed` is how each stream's already-returned output ended. A line can straddle two
	// results (`listen` returned by start, `ing on :3000` arriving later), and a watch that
	// began empty would never see `listening on`. Only the last length-1 characters are
	// kept, so a match still needs at least one character that is new.
	const keep = (text: string) => (literal.length > 1 ? text.slice(-(literal.length - 1)) : "");
	const carry: Record<StreamName, string> = { out: keep(seed.out ?? ""), err: keep(seed.err ?? "") };
	let isSeen = false;
	return {
		feed(stream, text) {
			if (isSeen || literal === "") return isSeen;
			const hay = carry[stream] + text;
			if (hay.includes(literal)) isSeen = true;
			else carry[stream] = keep(hay);
			return isSeen;
		},
		get seen() {
			return isSeen;
		},
	};
}

/**
 * Watch for any of several literals (OR semantics) and/or a regex across both streams.
 *
 * Keeps a bounded rolling overlap per stream so a literal or line-level regex split across
 * chunks or across tool-call boundaries still matches once new bytes arrive.
 */
export function watchPatterns(
	options: { literals?: readonly string[]; regex?: RegExp },
	seed: Partial<Record<StreamName, string>> = {},
): LiteralWatch {
	const literals = (options.literals ?? []).filter((s) => s.length > 0);
	const regex = options.regex;
	const maxLit = literals.reduce((best, s) => Math.max(best, s.length), 0);
	const keepLen = regex ? Math.max(maxLit > 1 ? maxLit - 1 : 0, 2048) : maxLit > 1 ? maxLit - 1 : 0;
	const keep = (text: string) => (keepLen > 0 ? text.slice(-keepLen) : "");
	const litKeep = (text: string) => (maxLit > 1 ? text.slice(-(maxLit - 1)) : "");
	// Seed only the tail for literals (exact length-1 overlap) or last partial line for regex
	// so already-returned output cannot re-trigger a match until new bytes complete it.
	const seedRegex = (text: string) => {
		const nl = text.lastIndexOf("\n");
		return (nl >= 0 ? text.slice(nl + 1) : text).slice(-512);
	};
	const litCarry: Record<StreamName, string> = { out: litKeep(seed.out ?? ""), err: litKeep(seed.err ?? "") };
	const rxCarry: Record<StreamName, string> = { out: seedRegex(seed.out ?? ""), err: seedRegex(seed.err ?? "") };
	let isSeen = false;
	let matched: string | undefined;
	return {
		feed(stream, text) {
			if (isSeen || text === "" || (literals.length === 0 && !regex)) return isSeen;
			if (literals.length > 0) {
				const hay = litCarry[stream] + text;
				for (const lit of literals) {
					if (hay.includes(lit)) {
						isSeen = true;
						matched = lit;
						return true;
					}
				}
				litCarry[stream] = litKeep(hay);
			}
			if (regex) {
				const hay = rxCarry[stream] + text;
				regex.lastIndex = 0;
				const hit = regex.exec(hay);
				if (hit) {
					isSeen = true;
					matched = hit[0];
					return true;
				}
				rxCarry[stream] = keep(hay);
			}
			return isSeen;
		},
		get seen() {
			return isSeen;
		},
		get matchedBy() {
			return matched;
		},
	};
}

/** What `run` recorded about a run, as far as a job reads it. */
export interface JobMeta {
	/** The command's status; -1 when a signal ended it. */
	exitCode: number;
	signal: number;
	timedOut: boolean;
	cancelled: boolean;
	durationMs: number;
	/** Elapsed ms when the child itself exited, distinct from when inherited stream fds closed. */
	childExitMs?: number;
	/**
	 * False for the placeholder `run` writes when it starts (`state=running`, or no process
	 * group yet on older builds): its `exit_code=0` is not a result.
	 */
	isFinal: boolean;
}

/**
 * Read a run's `meta` (key=value lines).
 *
 * The last value of a key wins: the command comes first, verbatim, and a line of a
 * multi-line command may look like a field. Undefined when there is no `exit_code` at all.
 */
export function parseMeta(text: string): JobMeta | undefined {
	const fields = new Map<string, string>();
	for (const line of text.split("\n")) {
		const at = line.indexOf("=");
		if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1));
	}
	if (!fields.has("exit_code")) return undefined;
	const number = (key: string) => {
		const value = Number.parseInt(fields.get(key) ?? "", 10);
		return Number.isFinite(value) ? value : 0;
	};
	const flag = (key: string) => {
		const raw = (fields.get(key) ?? "").trim();
		return raw === "1" || raw === "true";
	};
	const state = fields.get("state")?.trim();
	const isFinal = state !== undefined ? state === "done" : number("pgid") > 0;
	const childExitRaw = fields.get("child_exit_ms");
	const childExitParsed = childExitRaw !== undefined ? Number.parseInt(childExitRaw, 10) : Number.NaN;
	return {
		exitCode: number("exit_code"),
		signal: number("signal"),
		timedOut: flag("timed_out"),
		cancelled: flag("cancelled"),
		durationMs: number("duration_ms"),
		...(Number.isFinite(childExitParsed) && childExitParsed >= 0 ? { childExitMs: childExitParsed } : {}),
		isFinal,
	};
}

export type EndingKind = "exited" | "signalled" | "runtime-limit" | "stopped" | "cancelled" | "unknown" | "not-started";

/** How a job ended, as a kind for the details and words for the text. */
export interface Ending {
	kind: EndingKind;
	/** Reads after the job id: "exited with code 0". */
	text: string;
	/** What else is known, or what the ending must not be mistaken for. */
	note?: string;
	/** The command's own status, when it had one. */
	exitCode?: number;
}

const SIGNAL_NAMES: Record<number, string> = { 1: "SIGHUP", 2: "SIGINT", 6: "SIGABRT", 9: "SIGKILL", 11: "SIGSEGV", 13: "SIGPIPE", 15: "SIGTERM" };

const signalName = (signal: number): string => SIGNAL_NAMES[signal] ?? `signal ${signal}`;

/**
 * Say how a job ended, from what is known and no more.
 *
 * The three things a nonzero-looking end can be are kept apart, because the model acts
 * differently on each: the command failed, the runtime limit stopped it, or `stop` did.
 * When `run` itself was killed before it could record anything, the status is unknown
 * and is called that — the placeholder's `exit_code=0` is never repeated as a result.
 */
export function describeEnding(options: {
	meta?: JobMeta;
	/** Whether a run directory ever appeared. */
	started: boolean;
	stopRequested: boolean;
	maxRuntimeS: number;
	/** How the `run` process itself ended, as Node reported it. */
	wrapperCode?: number | null;
	wrapperSignal?: string | null;
	spawnError?: string;
	/** This module ended the job at `max_runtime_s` itself (see `endAtLimit`). */
	limitReached?: boolean;
}): Ending {
	const { meta } = options;
	if (options.spawnError !== undefined) return { kind: "not-started", text: "could not be started", note: options.spawnError };
	// Before anything read from `meta`: when the limit is enforced from here, `run` records
	// a cancellation (it was signalled), or nothing at all if it had to be killed.
	if (options.limitReached && !options.stopRequested) {
		return {
			kind: "runtime-limit",
			text: `killed at the runtime limit (max_runtime_s=${options.maxRuntimeS})`,
			note: "the limit, not a failure of the command",
		};
	}
	if (!options.started && !options.stopRequested) {
		return {
			kind: "not-started",
			text: "could not be started",
			note: `\`busybox run\` exited with code ${options.wrapperCode ?? "unknown"} before running the command`,
		};
	}
	if (!meta || !meta.isFinal) {
		const how = options.wrapperSignal
			? `\`busybox run\` was killed by ${options.wrapperSignal}`
			: options.wrapperCode !== undefined && options.wrapperCode !== null
				? `\`busybox run\` exited with code ${options.wrapperCode} without recording a final result`
				: "`busybox run` ended without recording a result";
		return options.stopRequested
			? { kind: "stopped", text: "stopped", note: `${how}; the command's exit status is unknown` }
			: { kind: "unknown", text: "ended with an unknown status", note: how };
	}
	if (meta.timedOut) {
		return {
			kind: "runtime-limit",
			text: `killed at the runtime limit (max_runtime_s=${options.maxRuntimeS})`,
			note: "the limit, not a failure of the command",
		};
	}
	const own =
		meta.exitCode >= 0
			? `the command exited with code ${meta.exitCode}`
			: meta.signal > 0
				? `the command was ended by ${signalName(meta.signal)}`
				: "the command's exit status is unknown";
	if (meta.cancelled) {
		return options.stopRequested
			? { kind: "stopped", text: "stopped", note: own, ...(meta.exitCode >= 0 ? { exitCode: meta.exitCode } : {}) }
			: { kind: "cancelled", text: "cancelled from outside this tool", note: `\`busybox run\` was signalled; ${own}` };
	}
	if (meta.exitCode >= 0) return { kind: "exited", text: `exited with code ${meta.exitCode}`, exitCode: meta.exitCode };
	if (meta.signal > 0) return { kind: "signalled", text: `killed by ${signalName(meta.signal)}` };
	return { kind: "unknown", text: "ended with an unknown status" };
}

/**
 * How much of each stream `run` keeps. Its own default, passed explicitly so that this
 * module knows the number: past it `run` stops writing the file, and a job that only
 * follows the file would go on saying "no new output" about a stream that is still talking.
 */
export const CAPTURE_LIMIT_BYTES = 64 * 1024 * 1024;

/** Seconds past `max_runtime_s` at which `run`'s own deadline would fire: a backstop only. */
export const LIMIT_BACKSTOP_SECONDS = 15;

/**
 * Put in front of a job's command: stdin from /dev/null.
 *
 * Under `--pty-split` the command's stdin is the terminal, and `run` ends it by sending
 * one end-of-file character. That ends one read. Measured: `cat; echo first; cat; echo
 * second` printed `first` and then sat on the second `cat` until the runtime limit — and a
 * job has no silence watchdog. With stdin redirected, every read is at end-of-file, which
 * is what "the job's stdin is empty" promises. stdout stays the terminal.
 */
export const EMPTY_STDIN = "exec </dev/null; ";

/**
 * Format control commands for `busybox run --ctl PATH` (0600 control FIFO).
 *
 * `stdin <text>` delivers `<text>\n`; `stdin_raw <hex>` delivers exact bytes (used when
 * `raw` is set or `input` contains newlines/control bytes); `eof` sends VEOF / closes stdin;
 * `sig <NAME>` signals the child's process group; `resize COLSxROWS` updates the PTY size.
 */
export function formatControlCommands(options: {
	input?: string;
	raw?: boolean;
	eof?: boolean;
	signal?: string;
	resize?: string;
}): { ok: true; lines: string[] } | { ok: false; error: string } {
	const lines: string[] = [];
	if (options.input !== undefined) {
		if (options.raw === true) {
			lines.push(`stdin_raw ${Buffer.from(options.input, "utf8").toString("hex")}`);
		} else if (/[\r\n\0]/.test(options.input)) {
			const payload = options.input.endsWith("\n") ? options.input : `${options.input}\n`;
			lines.push(`stdin_raw ${Buffer.from(payload, "utf8").toString("hex")}`);
		} else {
			lines.push(`stdin ${options.input}`);
		}
	}
	if (options.eof === true) lines.push("eof");
	if (options.signal !== undefined) {
		const sig = options.signal.trim().toUpperCase();
		if (!/^(?:SIG)?[A-Z0-9]+$/.test(sig)) {
			return { ok: false, error: `invalid signal "${options.signal}": use a name like INT, TERM, HUP, USR1 or a number` };
		}
		lines.push(`sig ${sig}`);
	}
	if (options.resize !== undefined) {
		const size = options.resize.trim();
		if (!/^[1-9]\d*x[1-9]\d*$/.test(size)) {
			return { ok: false, error: `invalid resize "${options.resize}": use COLSxROWS, e.g. 120x40` };
		}
		lines.push(`resize ${size}`);
	}
	if (lines.length === 0) {
		return { ok: false, error: "send needs at least one of: input, eof, signal or resize" };
	}
	return { ok: true, lines };
}

/**
 * Write one or more control lines to a `run --ctl` FIFO without blocking.
 */
export function sendControl(ctlPath: string, lines: readonly string[]): { ok: true } | { ok: false; error: string } {
	let fd: number | undefined;
	try {
		fd = openSync(ctlPath, constants.O_WRONLY | constants.O_NONBLOCK);
		const payload = Buffer.from(`${lines.join("\n")}\n`, "utf8");
		const written = writeSync(fd, payload);
		if (written !== payload.length) return { ok: false, error: "control FIFO only accepted part of the command" };
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Already closed.
			}
		}
	}
}

/** The argv of the `run` that carries a job. */
export function jobArgs(options: {
	root: string;
	shell: string;
	cwd?: string;
	maxRuntimeS: number;
	/** Write artifacts directly into this path (`--run-dir`), skipping `R<n>` scanning. */
	runDir?: string;
	/** Use native `--no-stdin` instead of prepending `EMPTY_STDIN`. */
	noStdin?: boolean;
	/** Keep child stdin open for `run --ctl` (`action: "send"`). */
	interactive?: boolean;
	/** 0600 control FIFO path (`run --ctl PATH`). */
	ctlPath?: string;
}): string[] {
	const shellCommand = options.interactive || options.noStdin ? options.shell : EMPTY_STDIN + options.shell;
	return [
		"run",
		"--timestamps",
		"--stamp-ns",
		"--pty-split",
		...(options.runDir ? ["--run-dir", options.runDir] : ["--dir", options.root]),
		...(!options.interactive && options.noStdin ? ["--no-stdin"] : []),
		...(options.ctlPath ? ["--ctl", options.ctlPath] : []),
		// The limit is enforced by `endAtLimit`, which can also end what `run` cannot: a
		// descendant that left the command's process group. `run`'s own deadline stays, later.
		"--timeout",
		String(options.maxRuntimeS + LIMIT_BACKSTOP_SECONDS),
		"--capture-limit",
		String(CAPTURE_LIMIT_BYTES),
		...(options.cwd ? ["--cwd", options.cwd] : []),
		"--",
		"/bin/bash",
		"-c",
		shellCommand,
	];
}

/** The refusal for one job too many, or undefined when there is room. */
export function limitRefusal(running: number, limit: number = JOB_LIMIT): string | undefined {
	if (running < limit) return undefined;
	return (
		`Not started: ${running} jobs are already running and the limit is ${limit}. ` +
		"See them with the `busybox_job` tool (`{\"action\":\"list\"}`) and end one with `{\"action\":\"stop\",\"job\":\"<id>\"}` first — this is a tool call, never a shell command."
	);
}

/**
 * The refusal for a command ending in a stream merge, the same one bash calls get.
 *
 * A job's output is returned by stream; `2>&1` would hand all of it back as stdout.
 */
export function mergeRefusal(shell: string, env: NodeJS.ProcessEnv = process.env): { text: string; label: string } | undefined {
	if (!guardEnabled(env)) return undefined;
	// The same verdict the bash path uses: a merge the job then pipes or redirects is a
	// search, not a view. This path had its own narrower check, so `… 2>&1 | tail -40` was
	// refused inside a job while the identical bash call ran (measured: 7 in 24 h).
	const asCommand = toolCommandVerdict(shell);
	if (asCommand) return { text: toolCommandReason(asCommand), label: `${asCommand.name} as a command` };
	const merge = guardVerdict(shell);
	if (!merge) return undefined;
	return { text: blockReason(merge), label: merge.label };
}

/** `1.2s`, `45s`, `3m 05s`, `1h 02m`: an age short enough for a list. */
export function describeAge(ms: number): string {
	const seconds = Math.max(0, ms) / 1000;
	if (seconds < 10) return `${seconds.toFixed(1)}s`;
	const whole = Math.round(seconds);
	if (whole < 60) return `${whole}s`;
	const minutes = Math.floor(whole / 60);
	if (minutes < 60) return `${minutes}m ${String(whole % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** A command as one short line. */
export function oneLine(command: string, limit = 120): string {
	const flat = command.replace(/\s+/g, " ").trim();
	return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** Why a wait ended. */
export interface JobLiveness {
	processes: number;
	cpuMs: number;
	cpuDeltaMs?: number;
	sockets: string[];
}

/**
 * Snapshot a running job's child process tree via `busybox procinfo --tree --fds -F json`.
 * Best-effort (1s cap): returns undefined if procinfo is unavailable or the process exited.
 */
export function sampleJobLiveness(binary: string, rootPid: number | undefined, prevCpuMs?: number): JobLiveness | undefined {
	if (rootPid === undefined || rootPid <= 1) return undefined;
	try {
		const raw = execFileSync(binary, ["procinfo", "--tree", "--fds", "-F", "json", String(rootPid)], {
			encoding: "utf8",
			timeout: 1_000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const parsed = JSON.parse(raw) as {
			processes?: Array<{ pid?: number; cpu_ms?: number; fds?: string[] }>;
		};
		const all = Array.isArray(parsed.processes) ? parsed.processes : [];
		if (all.length === 0) return undefined;
		// Exclude the `busybox run` supervisor itself when children exist so CPU/sockets reflect the workload.
		const children = all.filter((p) => p.pid !== rootPid);
		const target = children.length > 0 ? children : all;
		let cpuMs = 0;
		const sockets: string[] = [];
		const seenSock = new Set<string>();
		for (const proc of target) {
			if (typeof proc.cpu_ms === "number" && Number.isFinite(proc.cpu_ms)) cpuMs += proc.cpu_ms;
			if (!Array.isArray(proc.fds)) continue;
			for (const fd of proc.fds) {
				const m = /^\d+:((?:unix|tcp|udp):.+)$/.exec(fd);
				if (m && m[1] && !seenSock.has(m[1]) && sockets.length < 4) {
					seenSock.add(m[1]);
					sockets.push(m[1]);
				}
			}
		}
		const cpuDeltaMs = prevCpuMs !== undefined ? Math.max(0, cpuMs - prevCpuMs) : undefined;
		return { processes: target.length, cpuMs, ...(cpuDeltaMs !== undefined ? { cpuDeltaMs } : {}), sockets };
	} catch {
		return undefined;
	}
}

export function formatJobLiveness(liveness: JobLiveness): string {
	const procLabel = `${liveness.processes} process${liveness.processes === 1 ? "" : "es"}`;
	const cpuPart =
		liveness.cpuDeltaMs !== undefined
			? liveness.cpuDeltaMs > 0
				? `cpu=${liveness.cpuMs}ms (+${liveness.cpuDeltaMs}ms since last poll)`
				: `cpu=${liveness.cpuMs}ms (unchanged since last poll)`
			: `cpu=${liveness.cpuMs}ms`;
	const sockPart = liveness.sockets.length > 0 ? `, sockets: ${liveness.sockets.join(", ")}` : "";
	return `liveness: ${procLabel}, ${cpuPart}${sockPart}`;
}

export type WaitKind = "matched" | "exited" | "elapsed" | "cancelled";

export interface WaitOutcome {
	kind: WaitKind;
	/** How long the call waited, in ms. */
	ms: number;
	/** Which literal or regex substring matched when kind === "matched". */
	matchedBy?: string;
}

/**
 * The sentence for how a wait ended, or undefined when there is nothing to add.
 *
 * With `wait_for` or `wait_regex` it always says one of four things plainly — appeared, not
 * seen in time, the job exited first, the call was cancelled — because "no match" alone would
 * leave the model guessing which.
 */
export function describeWaitOutcome(
	outcome: WaitOutcome,
	options: { literal?: string; literals?: readonly string[]; regex?: string; waitS: number },
): string | undefined {
	const took = `${(outcome.ms / 1000).toFixed(1)}s`;
	const literals = options.literals && options.literals.length > 0 ? options.literals : options.literal !== undefined ? [options.literal] : [];
	const hasRegex = options.regex !== undefined;
	if (literals.length === 0 && !hasRegex) {
		if (outcome.kind === "cancelled") return `this call was cancelled after ${took}; the job is still running.`;
		if (outcome.kind === "elapsed" && options.waitS > 0) return `waited ${options.waitS}s; the job is still running.`;
		return undefined;
	}
	const label =
		literals.length > 0 && !hasRegex
			? "wait_for"
			: hasRegex && literals.length === 0
				? "wait_regex"
				: "wait";
	const quoted =
		outcome.kind === "matched" && outcome.matchedBy !== undefined
			? `\`${oneLine(outcome.matchedBy, 80)}\``
			: [
					...literals.map((lit) => `\`${oneLine(lit, 80)}\``),
					...(hasRegex ? [`/${oneLine(options.regex as string, 80)}/`] : []),
				].join(" or ");
	switch (outcome.kind) {
		case "matched":
			return `${label}: ${quoted} appeared after ${took}.`;
		case "exited":
			return `${label}: ${quoted} not seen: the job exited before it appeared.`;
		case "cancelled":
			return `${label}: ${quoted} not seen: this call was cancelled after ${took}; the job is still running.`;
		default:
			return options.waitS > 0
				? `${label}: ${quoted} not seen after ${options.waitS}s; the job is still running.`
				: `${label}: ${quoted} is not in the new output, and this call did not wait (wait_s=0); the job is still running.`;
	}
}

/**
 * The output section of a result.
 *
 * Says once how the streams are told apart, says "no new output" when there is none, and
 * says how many bytes were left out and where they still are.
 */
export function formatOutput(options: {
	view: View;
	maxBytes: number;
	/** `since the last call` for status, `so far` for start. */
	since: string;
	/** Where the whole capture can still be read, when it can. */
	captureNote?: string;
}): string {
	const { view } = options;
	if (view.shownBytes === 0 && view.droppedBytes === 0) return `no new output ${options.since}.`;
	const parts = [
		`--- new output ${options.since}: ${view.lines} line${view.lines === 1 ? "" : "s"}, ${view.shownBytes} bytes ` +
			`(stdout lines are bare, stderr lines start with \`${STDERR_LABEL}\`; the order between the two streams is approximate) ---`,
	];
	if (view.droppedBytes > 0) {
		parts.push(
			`[${view.droppedBytes} earlier bytes are not shown: only the end fits max_bytes=${options.maxBytes}.${options.captureNote ? ` ${options.captureNote}` : ""}]`,
		);
	}
	parts.push(view.text, "--- end of new output ---");
	return parts.join("\n");
}

interface StreamFollower {
	poll(): void;
	started(): boolean;
	runDir(): string | undefined;
	/** The capture files that have reached `CAPTURE_LIMIT_BYTES`: nothing later is in them. */
	full(): string[];
	close(): void;
}

/**
 * Follow the one run under `root`, saying which stream each piece came from.
 *
 * `followRun` in userstdin.ts does the same reading for a person watching, where the two
 * streams go to one screen; its callback does not carry the stream, and a job's view is
 * labelled by it. So the loop is repeated here with the name passed along.
 */
function followStreams(root: string, onData: (stream: StreamName, data: Buffer) => void, directRunDir?: string): StreamFollower {
	let runDir: string | undefined;
	const streams = [
		{ name: "out" as StreamName, file: "stdout", fd: undefined as number | undefined, offset: 0 },
		{ name: "err" as StreamName, file: "stderr", fd: undefined as number | undefined, offset: 0 },
	];
	const chunk = Buffer.allocUnsafe(64 * 1024);
	return {
		poll() {
			if (!runDir) {
				if (directRunDir) {
					if (existsSync(join(directRunDir, "meta")) || existsSync(join(directRunDir, "stdout"))) {
						runDir = directRunDir;
					}
				} else {
					try {
						const found = readdirSync(root).find((name) => /^R\d+$/.test(name));
						if (found) runDir = join(root, found);
					} catch {
						// Nothing to read until `run` has made its folder.
					}
				}
				if (!runDir) return;
			}
			for (const stream of streams) {
				if (stream.fd === undefined) {
					try {
						stream.fd = openSync(join(runDir, stream.file), "r");
					} catch {
						continue;
					}
				}
				for (;;) {
					let read = 0;
					try {
						read = readSync(stream.fd, chunk, 0, chunk.length, stream.offset);
					} catch {
						break;
					}
					if (read <= 0) break;
					stream.offset += read;
					// A copy: the buffer is reused for the next read.
					onData(stream.name, Buffer.from(chunk.subarray(0, read)));
				}
			}
		},
		started: () => runDir !== undefined,
		runDir: () => runDir,
		full: () => streams.filter((stream) => stream.offset >= CAPTURE_LIMIT_BYTES).map((stream) => stream.file),
		close() {
			for (const stream of streams) {
				if (stream.fd === undefined) continue;
				try {
					closeSync(stream.fd);
				} catch {
					// Already closed.
				}
				stream.fd = undefined;
			}
		},
	};
}

interface Job {
	id: string;
	command: string;
	/** The private artifact root; undefined once it has been removed. */
	root: string | undefined;
	/** Direct run directory when started with `--run-dir`. */
	directRunDir?: string;
	/** 0600 control FIFO path when started with `--ctl`. */
	ctlPath?: string;
	/** Whether child stdin was left open for `action: "send"`. */
	interactive: boolean;
	child: ChildProcess;
	startedAt: number;
	endedAt?: number;
	maxRuntimeS: number;
	follower: StreamFollower;
	decoders: Record<StreamName, StringDecoder>;
	unread: UnreadOutput;
	watchers: Set<LiteralWatch>;
	timer: ReturnType<typeof setInterval> | undefined;
	ending?: Ending;
	isStopRequested: boolean;
	/** The final output and the ending have been returned once. */
	isReported: boolean;
	/** A result has told the model the capture files stay until `stop` or the session ends. */
	isCapturePromised: boolean;
	/** This module ended the job at its runtime limit. */
	isLimitReached: boolean;
	limitTimer: ReturnType<typeof setTimeout> | undefined;
	/** How each stream's already-returned output ended, for a `wait_for` that straddles two results. */
	returnedTail: Record<StreamName, string>;
	/** Some output was not valid UTF-8: what is shown stands for those bytes, and counts are of the text. */
	hasUndecodable: boolean;
	/** Consecutive status polls that returned zero new bytes while running. */
	emptyPolls: number;
	/** Last observed cumulative child CPU ms (for delta reporting on silent polls). */
	lastCpuMs?: number;
}

/** Every job of this process, by id. Ended ones stay until they are forgotten. */
const jobs = new Map<string, Job>();
let lastJobNumber = 0;

const runningJobs = () => [...jobs.values()].filter((job) => job.ending === undefined);

/** How many jobs are running now. */
export function runningJobCount(): number {
	return runningJobs().length;
}

function send(pid: number | undefined, signal: NodeJS.Signals): void {
	if (pid === undefined || pid === 0) return;
	try {
		process.kill(pid, signal);
	} catch {
		// Gone already, which is what the signal was for.
	}
}

function removeRoot(job: Job): void {
	job.follower.close();
	if (job.root === undefined) return;
	try {
		// `run` may still be writing its last files when a shutdown removes the folder.
		rmSync(job.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {
		// A folder in the temp directory that could not be removed is not worth failing for.
	}
	job.root = undefined;
}

function pollJob(job: Job): void {
	if (job.root === undefined) return;
	job.follower.poll();
}

/** The `run` process has exited (or never started): take the last output and the verdict. */
function finishJob(job: Job, exit: { code?: number | null; signal?: string | null; spawnError?: string }): void {
	if (job.ending !== undefined) return;
	if (job.timer) clearInterval(job.timer);
	job.timer = undefined;
	if (job.limitTimer) clearTimeout(job.limitTimer);
	job.limitTimer = undefined;
	job.endedAt = Date.now();
	// The files are complete now: one last read, and whatever half a character was held back.
	pollJob(job);
	for (const stream of ["out", "err"] as const) {
		const rest = job.decoders[stream].end();
		if (rest) deliver(job, stream, rest);
	}
	let meta: JobMeta | undefined;
	const runDir = job.follower.runDir();
	if (runDir) {
		try {
			meta = parseMeta(readFileSync(join(runDir, "meta"), "utf8"));
		} catch {
			// No meta: the ending is described as unknown.
		}
	}
	job.follower.close();
	job.ending = describeEnding({
		meta,
		started: job.follower.started(),
		stopRequested: job.isStopRequested,
		maxRuntimeS: job.maxRuntimeS,
		wrapperCode: exit.code,
		wrapperSignal: exit.signal,
		spawnError: exit.spawnError,
		limitReached: job.isLimitReached,
	});
}

function deliver(job: Job, stream: StreamName, text: string): void {
	if (text === "") return;
	if (!job.hasUndecodable && text.includes("\uFFFD")) job.hasUndecodable = true;
	job.unread.push(stream, text);
	for (const watch of job.watchers) watch.feed(stream, text);
}

function startJob(options: {
	binary: string;
	shell: string;
	cwd?: string;
	maxRuntimeS: number;
	runReady?: boolean;
	runCtl?: boolean;
	interactive?: boolean;
}): Job {
	const root = mkdtempSync(join(tmpdir(), "pi-job-"));
	const directRunDir = options.runReady ? join(root, "run") : undefined;
	const ctlPath = options.runCtl ? join(root, "ctl") : undefined;
	const interactive = options.interactive === true && ctlPath !== undefined;
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env.BUSYBOX_RUN_DIR;
	// The same quiet, unbuffered environment a bash call gets: under the pty a dev server
	// would otherwise colour its log, and the view would be escape codes.
	for (const [name, value] of UNBUFFERED_ENV) env[name] = value;
	let child: ChildProcess;
	try {
		// Detached: its own process group, so a Ctrl-C in pi's terminal does not reach it and
		// it does not hold pi open. Nothing is read from its pipes — the files are the output.
		child = spawn(
			options.binary,
			jobArgs({
				root,
				shell: options.shell,
				cwd: options.cwd,
				maxRuntimeS: options.maxRuntimeS,
				runDir: directRunDir,
				noStdin: options.runReady === true && !interactive,
				interactive,
				ctlPath,
			}),
			{ detached: true, stdio: "ignore", env },
		);
	} catch (error) {
		rmSync(root, { recursive: true, force: true });
		throw error;
	}
	child.unref();
	lastJobNumber += 1;
	const job: Job = {
		id: `J${lastJobNumber}`,
		command: options.shell,
		root,
		directRunDir,
		ctlPath,
		interactive,
		child,
		startedAt: Date.now(),
		maxRuntimeS: options.maxRuntimeS,
		follower: followStreams(root, (stream, data) => deliver(job, stream, job.decoders[stream].write(data)), directRunDir),
		decoders: { out: new StringDecoder("utf8"), err: new StringDecoder("utf8") },
		unread: new UnreadOutput(),
		watchers: new Set(),
		timer: undefined,
		isStopRequested: false,
		isReported: false,
		isCapturePromised: false,
		isLimitReached: false,
		limitTimer: undefined,
		returnedTail: { out: "", err: "" },
		hasUndecodable: false,
		emptyPolls: 0,
	};
	child.once("error", (error) => finishJob(job, { spawnError: error.message }));
	child.once("exit", (code, signal) => finishJob(job, { code, signal }));
	// Read between calls too: it keeps the order between the streams as fine as the
	// interval, and keeps a chatty job's backlog from being read in one go.
	job.timer = setInterval(() => pollJob(job), POLL_MS);
	job.timer.unref();
	job.limitTimer = setTimeout(() => void endAtLimit(job), options.maxRuntimeS * 1000);
	job.limitTimer.unref();
	jobs.set(job.id, job);
	forgetOldJobs();
	return job;
}

/**
 * Drop the oldest ended jobs once there are many.
 *
 * Reported ones first. A job whose ending was never returned is the only record of how
 * it ended — `start`, 24 more starts, then `status J2` used to answer "no job J2" with its
 * exit code and last output gone — so those go only when there are four times as many.
 */
function forgetOldJobs(): void {
	for (const mustBeReported of [true, false]) {
		const limit = mustBeReported ? REMEMBERED_JOBS : REMEMBERED_JOBS * 4;
		for (const job of [...jobs.values()]) {
			if (jobs.size <= limit) break;
			if (job.ending === undefined || (mustBeReported && !job.isReported)) continue;
			removeRoot(job);
			jobs.delete(job.id);
		}
	}
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

/**
 * Wait on a job: for the literal, for its exit, for the time to pass or for the call to
 * be cancelled — whichever is first, and the answer says which.
 */
async function waitOnJob(
	job: Job,
	options: { literals?: readonly string[]; regex?: RegExp; waitMs: number; signal?: AbortSignal },
): Promise<WaitOutcome> {
	const from = Date.now();
	const hasPat = (options.literals && options.literals.length > 0) || options.regex !== undefined;
	const watch = hasPat ? watchPatterns({ literals: options.literals, regex: options.regex }, job.returnedTail) : undefined;
	if (watch) {
		// What has arrived and not been returned yet counts: it is new to the model.
		for (const segment of job.unread.peek()) watch.feed(segment.stream, segment.text);
		job.watchers.add(watch);
	}
	try {
		for (;;) {
			pollJob(job);
			const ms = Date.now() - from;
			if (watch?.seen) return { kind: "matched", ms, matchedBy: watch.matchedBy };
			if (job.ending !== undefined) return { kind: "exited", ms };
			if (options.signal?.aborted) return { kind: "cancelled", ms };
			if (ms >= options.waitMs) return { kind: "elapsed", ms };
			await pause(Math.min(POLL_MS, options.waitMs - ms), options.signal);
		}
	} finally {
		if (watch) job.watchers.delete(watch);
	}
}

/** The process groups `run` started: its children lead their own (measured: pgid = pid). */
function childPids(pid: number): number[] {
	try {
		const out = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8", timeout: 1_000, stdio: ["ignore", "pipe", "ignore"] });
		return out
			.split("\n")
			.map((line) => Number.parseInt(line, 10))
			.filter((child) => Number.isInteger(child) && child > 1);
	} catch {
		// No children, or no pgrep: only the wrapper's own group can be reached.
		return [];
	}
}

/**
 * Every process below `pid`, however deep, as it stands now.
 *
 * Taken *before* a job is signalled. `run` ends the command's process group, and a
 * descendant that left that group (a launcher's `spawn(…, { detached: true })`, as browser
 * and dev-server launchers do) is not in it: once its parent is gone it belongs to pid 1,
 * nothing can find it from the wrapper any more, and it still holds the output pipes — so
 * `run` waits on it for ever. Measured: `max_runtime_s=2` and the job still "running" at
 * 6 s; `stop` reporting "stopped" with the process alive under pid 1.
 */
function descendants(pid: number | undefined, depth = 0): number[] {
	if (pid === undefined || depth > 12) return [];
	return childPids(pid).flatMap((child) => [child, ...descendants(child, depth + 1)]);
}

/** SIGKILL to each of `pids` and to the group it leads, deepest first. */
function killAll(pids: readonly number[]): void {
	for (const pid of [...pids].reverse()) {
		send(-pid, "SIGKILL");
		send(pid, "SIGKILL");
	}
}

/**
 * The fallback when `run` did not end the command itself: SIGKILL to everything that was
 * below the wrapper when the stop began, then to the detached wrapper's own group.
 */
function killHard(job: Job, tree: readonly number[]): void {
	const pid = job.child.pid;
	if (pid === undefined) return;
	killAll(tree);
	killAll(descendants(pid));
	send(-pid, "SIGKILL");
	send(pid, "SIGKILL");
}

async function waitForEnd(job: Job, ms: number, signal?: AbortSignal): Promise<void> {
	const until = Date.now() + ms;
	while (job.ending === undefined && Date.now() < until && !signal?.aborted) await pause(25, undefined);
}

/**
 * Stop a job: SIGTERM to `run`, which stops the command's process group itself (it owns
 * that group, and escalates to SIGKILL after its own grace); SIGKILL from here only when
 * that has not happened in time.
 */
async function stopJob(job: Job, options: { graceMs?: number; signal?: AbortSignal } = {}): Promise<void> {
	if (job.ending !== undefined) return;
	job.isStopRequested = true;
	await endJob(job, options);
}

/**
 * End a running job, for `stop` and for the runtime limit alike.
 *
 * `run` is given `RUN_GRACE_MS` to end the command's group on its own — long enough for its
 * SIGTERM, its two-second grace and its SIGKILL. If the wrapper is still there after that,
 * something outside the group is holding it, and everything that was below it is killed.
 * What was below it is killed in any case once it has gone: a detached descendant that held
 * no pipe lets `run` finish and would otherwise simply be left running behind a "stopped".
 */
async function endJob(job: Job, options: { graceMs?: number; signal?: AbortSignal } = {}): Promise<void> {
	const tree = descendants(job.child.pid);
	send(job.child.pid, "SIGTERM");
	await waitForEnd(job, Math.min(options.graceMs ?? STOP_GRACE_MS, RUN_GRACE_MS), options.signal);
	if (job.ending === undefined) {
		killAll(tree);
		// With the holders gone `run` reads end-of-file and records what it did.
		await waitForEnd(job, options.graceMs ?? STOP_GRACE_MS, options.signal);
	}
	if (job.ending === undefined) {
		killHard(job, tree);
		await waitForEnd(job, 1_000);
	} else {
		killAll(tree);
	}
	// Not even SIGKILL was confirmed: say so rather than wait for ever.
	if (job.ending === undefined) finishJob(job, { signal: "SIGKILL" });
}

/** The runtime limit, enforced from here: `run`'s own deadline cannot end what left its group. */
async function endAtLimit(job: Job): Promise<void> {
	if (job.ending !== undefined || job.isStopRequested) return;
	job.isLimitReached = true;
	await endJob(job);
}

/** Whether `run` has written its final record: the only sign of its exit that can be read without the event loop. */
function hasFinalRecord(job: Job): boolean {
	if (job.root === undefined) return true;
	try {
		const runDir = job.directRunDir ?? join(job.root, "R1");
		const raw = readFileSync(join(runDir, "meta"), "utf8");
		const parsed = parseMeta(raw);
		if (!parsed?.isFinal) return false;
		// Newer builds write `state=done` atomically and keep `timeline` open live; older
		// builds only create `timeline` on exit.
		return /^state=done$/m.test(raw) || existsSync(join(runDir, "timeline"));
	} catch {
		return false;
	}
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Stop every job and remove every job folder, for `session_shutdown`.
 *
 * Synchronous, so it works from a handler that is not awaited: SIGTERM to each `run`, up
 * to `graceMs` (a second) for them to finish in total, SIGKILL to whatever is left, then
 * the folders. Returns how many jobs were still running.
 */
export function stopAllJobs(graceMs = 1_000): number {
	const running = runningJobs();
	// Who is below each wrapper, asked before any of them is signalled (see `descendants`).
	const trees = new Map(running.map((job) => [job, descendants(job.child.pid)]));
	for (const job of running) {
		job.isStopRequested = true;
		send(job.child.pid, "SIGTERM");
	}
	const until = Date.now() + graceMs;
	// The exit events cannot arrive while this function runs, so the files are asked.
	while (Date.now() < until && running.some((job) => !hasFinalRecord(job))) sleepSync(20);
	for (const job of running) {
		// A session is ending: nothing a job started is left behind, whichever group it is in.
		if (hasFinalRecord(job)) killAll(trees.get(job) ?? []);
		else killHard(job, trees.get(job) ?? []);
	}
	for (const job of jobs.values()) {
		if (job.timer) clearInterval(job.timer);
		job.timer = undefined;
		if (job.limitTimer) clearTimeout(job.limitTimer);
		job.limitTimer = undefined;
		// A late exit event finds the job already ended and does nothing.
		job.ending ??= { kind: "stopped", text: "stopped at session shutdown" };
		job.endedAt ??= Date.now();
		removeRoot(job);
	}
	jobs.clear();
	return running.length;
}

/** One result shape, as in agenttools.ts. */
interface ToolOutcome {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown> | undefined;
	isError?: boolean;
}

const refuse = (text: string, details?: Record<string, unknown>): ToolOutcome => ({ content: [{ type: "text", text }], details, isError: true });

function clamp(value: number | undefined, fallback: number, low: number, high: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(high, Math.max(low, value));
}

/** One line for a job: its id, how it stands, for how long, and the command. */
export function headline(job: { id: string; command: string; startedAt: number; endedAt?: number; ending?: Ending }, now: number = Date.now()): string {
	const command = oneLine(job.command);
	if (job.ending === undefined) return `${job.id} running for ${describeAge(now - job.startedAt)} — ${command}`;
	const ran = job.ending.kind === "not-started" ? "" : ` after ${describeAge((job.endedAt ?? now) - job.startedAt)}`;
	return `${job.id} ${job.ending.text}${ran}${job.ending.note ? ` (${job.ending.note})` : ""} — ${command}`;
}

/**
 * Take a job's unread output and build the result around it.
 *
 * Once an ended job's last output has been returned its folder is removed — unless that
 * view was cut, in which case the files are the only place the rest can be read and they
 * stay until `stop` or the end of the session.
 */
function report(
	job: Job,
	options: { maxBytes: number; since: string; wait?: string; removing?: boolean; hint?: string; liveness?: JobLiveness },
): ToolOutcome {
	pollJob(job);
	const wasReported = job.isReported;
	const taken = job.unread.take();
	const view = renderView(taken.segments, options.maxBytes);
	view.droppedBytes += taken.droppedBytes;
	const hasEnded = job.ending !== undefined;
	const runDir = job.follower.runDir();
	// A capture a result has promised stays: "until stop or the end of the session" was
	// followed, one `status` later, by the folder being removed with 13 kB unread in it.
	const willRemove = options.removing === true || (hasEnded && view.droppedBytes === 0 && !job.isCapturePromised);
	const full = job.follower.full();
	let captureNote: string | undefined;
	if (view.droppedBytes > 0 && runDir && job.root !== undefined) {
		if (willRemove) captureNote = "The capture was removed with the job.";
		else {
			job.isCapturePromised = true;
			const whole = full.length > 0 ? "The capture (up to its limit) is in" : "The whole capture is in";
			captureNote = `${whole} ${join(runDir, "stdout")} and ${join(runDir, "stderr")} until the tool is called with {action:"stop", job:"${job.id}"}${hasEnded ? " or the end of the session" : ""}.`;
		}
	}
	// How the returned output ended, per stream: a later `wait_for` may complete a line from it.
	for (const segment of taken.segments) job.returnedTail[segment.stream] = (job.returnedTail[segment.stream] + segment.text).slice(-512);
	const lines = [headline(job)];
	if (full.length > 0) {
		lines.push(
			`${full.join(" and ")} reached the ${CAPTURE_LIMIT_BYTES / (1024 * 1024)} MiB capture limit: what the job has printed there since was not captured, so it is neither shown here nor seen by wait_for.`,
		);
	}
	if (job.hasUndecodable) lines.push("some of this job's output is not valid UTF-8: such bytes are shown as \uFFFD, and the byte counts below are of the text as shown.");
	// A second question about an ended job gets the same answer, marked as not news.
	if (hasEnded && wasReported) lines.push("(this ending and the job's last output were reported before)");
	if (options.wait) lines.push(options.wait);
	if (options.liveness) lines.push(formatJobLiveness(options.liveness));
	lines.push(formatOutput({ view, maxBytes: options.maxBytes, since: options.since, captureNote }));
	if (options.hint) lines.push(options.hint);
	if (hasEnded) job.isReported = true;
	if (willRemove) removeRoot(job);
	return {
		content: [{ type: "text", text: lines.join("\n") }],
		details: {
			paths: [],
			job: job.id,
			state: hasEnded ? "ended" : "running",
			...(job.ending ? { ending: job.ending.kind } : {}),
			...(job.ending?.exitCode !== undefined ? { exit_code: job.ending.exitCode } : {}),
			...(options.liveness ? { liveness: options.liveness } : {}),
			new_bytes: view.shownBytes,
			dropped_bytes: view.droppedBytes,
		},
		// A job that could not be started is the tool's failure; a job that failed is its own result.
		isError: job.ending?.kind === "not-started",
	};
}

function listJobs(now: number = Date.now()): string {
	if (jobs.size === 0) return 'no jobs. Start one with the `busybox_job` tool: {"action":"start","shell":"<command>"}.';
	const lines = [...jobs.values()].map((job) => headline(job, now));
	const running = runningJobCount();
	lines.push(`${jobs.size} job${jobs.size === 1 ? "" : "s"}, ${running} running (at most ${JOB_LIMIT} at once).`);
	return lines.join("\n");
}

function unknownJob(id: string | undefined): ToolOutcome {
	const known = [...jobs.keys()];
	const asked = id === undefined ? "this action needs 'job' (the id 'start' returned, e.g. J1)" : `no job ${id}`;
	return refuse(`${asked}; ${known.length > 0 ? `jobs: ${known.join(", ")}` : "there are no jobs"}. {action:"list"} shows them.`);
}

export const JOB_TOOL_DESCRIPTION =
	"Run a command as a background job that outlives this call: a dev server, a watcher, an interactive REPL/debugger, anything a normal bash call would hit its deadline on. " +
	"'start' runs 'shell' through bash -c under its own `busybox run` and returns a job id (J1) with its first output; " +
	"'status' returns only the output that is new since the last start/status call for that job, and whether it is still running or how it ended (exit code, runtime limit, stopped); " +
	"'send' delivers stdin (`input`, `raw`, `eof`), a signal (`signal`, e.g. INT/HUP), or a PTY `resize` (`COLSxROWS`) to a running job (pass `interactive: true` on start to keep stdin open); " +
	"'stop' ends the job and its whole process group and returns the last output; 'list' shows every job. " +
	"'wait_for' (a literal string, or an array of literals for OR matching) and/or 'wait_regex' (regex pattern) with 'wait_s' returns as soon as any pattern appears, and the result says which pattern matched, whether time ran out, or the job exited first. " +
	"On silent running polls, `status` reports live child process count, CPU time delta, and open socket endpoints via `busybox procinfo` so you can tell active work from a hang. " +
	"stdout lines come back bare, stderr lines start with `err| `. By default the job's stdin is empty unless `interactive: true` is set. " +
	`A job is killed at 'max_runtime_s' (default ${DEFAULT_MAX_RUNTIME_SECONDS}); at most ${JOB_LIMIT} run at once. ` +
	"A command that finishes on its own belongs in a normal bash call.";

export const JOB_TOOL_GUIDELINES: string[] = [
	"Use the `busybox_job` **tool** — `{\"action\":\"start\",\"shell\":\"<command>\"}`, a tool call and not a shell command — for a command that must outlive one call (a server, a watcher, a REPL): a normal bash call would end in a TIMEOUT, and `&` would lose the output. Anything that finishes on its own still belongs in a normal bash call.",
	"After starting a job, wait for readiness with `{\"action\":\"status\",\"job\":\"<id>\",\"wait_for\":\"<literal>\",\"wait_s\":30}` instead of `sleep`: it returns the moment the text appears and says whether it did.",
	"For an interactive job (REPL, debugger, prompt), pass `interactive: true` on `start` and use `{\"action\":\"send\",\"job\":\"<id>\",\"input\":\"<line>\"}` (or `eof: true`, `signal: \"INT\"`) to interact with it.",
	"Call it again with `{\"action\":\"stop\",\"job\":\"<id>\"}` when you are done: a job keeps running until stopped.",
];

/** Register `busybox_job`: start, watch, interact with, wait on and stop a long-running command. */
export function registerJobTool(pi: ExtensionAPI, binDir: string): void {
	let capsCache: { at: number; answer: Promise<{ runReady: boolean; runCtl: boolean }> } | undefined;
	const getCaps = (): Promise<{ runReady: boolean; runCtl: boolean }> => {
		if (!capsCache || Date.now() - capsCache.at > 600_000) {
			capsCache = {
				at: Date.now(),
				answer: runAppletJson<{ features?: unknown }>({ binDir, applet: "--caps", args: ["--format", "json"], timeoutMs: 10_000 }).then(
					(caps) => {
						const list = Array.isArray(caps.json?.features) ? (caps.json.features as unknown[]) : [];
						return { runReady: list.includes("run-ready"), runCtl: list.includes("run-ctl") };
					},
					() => ({ runReady: false, runCtl: false }),
				),
			};
		}
		return capsCache.answer;
	};
	pi.registerTool({
		name: "busybox_job",
		label: "BusyBox Job",
		description: JOB_TOOL_DESCRIPTION,
		promptSnippet: "Start a long-running command in the background, read its new output, send stdin/signals, wait for a line, stop it",
		promptGuidelines: JOB_TOOL_GUIDELINES,
		parameters: Type.Object({
			action: Type.Union([Type.Literal("start"), Type.Literal("status"), Type.Literal("send"), Type.Literal("stop"), Type.Literal("list")], {
				description: "start a job, read a job's new output (status), send stdin/signal/resize to a running job (send), stop a job, or list all jobs.",
			}),
			shell: Type.Optional(Type.String({ description: "start: the command line, run through bash -c. Do not background it with & and do not merge its streams." })),
			cwd: Type.Optional(Type.String({ description: "start: working directory for the command." })),
			interactive: Type.Optional(
				Type.Boolean({ description: "start: keep the job's stdin open so action 'send' can deliver input and eof (default false: stdin is /dev/null)." }),
			),
			job: Type.Optional(Type.String({ description: "status/send/stop: the job id that start returned, e.g. J1." })),
			input: Type.Optional(Type.String({ description: "send: text to deliver to the job's stdin (a trailing newline is added unless raw=true)." })),
			raw: Type.Optional(Type.Boolean({ description: "send: deliver 'input' bytes verbatim without adding a newline." })),
			eof: Type.Optional(Type.Boolean({ description: "send: deliver end-of-file to the job's stdin." })),
			signal: Type.Optional(Type.String({ description: "send: signal name or number to deliver to the job's process group (e.g. INT, HUP, USR1)." })),
			resize: Type.Optional(Type.String({ description: "send: resize the job's PTY to COLSxROWS (e.g. 120x40)." })),
			wait_for: Type.Optional(
				Type.Union(
					[
						Type.String({ description: "Literal string to wait for in unread output." }),
						Type.Array(Type.String(), { description: "Array of literal strings (OR semantics): returns as soon as any one appears." }),
					],
					{ description: "start/status/send: literal string or array of literals (OR match); returns as soon as any appears in unread output." },
				),
			),
			wait_regex: Type.Optional(
				Type.String({ description: "start/status/send: regular expression pattern; returns as soon as unread output matches." }),
			),
			wait_s: Type.Optional(
				Type.Number({
					description: `start/status/send: how long to wait for wait_for, or for the job to exit, before returning (default ${DEFAULT_START_WAIT_SECONDS} for start, 0 for status/send; max ${MAX_WAIT_SECONDS}).`,
				}),
			),
			max_runtime_s: Type.Optional(
				Type.Number({ description: `start: the job is killed after this many seconds (default ${DEFAULT_MAX_RUNTIME_SECONDS}).` }),
			),
			max_bytes: Type.Optional(
				Type.Number({ description: `Byte budget for the returned output; over it, only the end is shown (default ${DEFAULT_VIEW_BYTES}).` }),
			),
		}),
		async execute(_toolCallId, params, signal): Promise<ToolOutcome> {
			const maxBytes = Math.floor(clamp(params.max_bytes, DEFAULT_VIEW_BYTES, MIN_VIEW_BYTES, MAX_VIEW_BYTES));
			const waitLiterals: string[] = [];
			if (typeof params.wait_for === "string") {
				if (params.wait_for === "") return refuse("wait_for is empty: give the literal text to wait for, or leave it out");
				waitLiterals.push(params.wait_for);
			} else if (Array.isArray(params.wait_for)) {
				if (params.wait_for.length === 0 || params.wait_for.some((s) => typeof s !== "string" || s === "")) {
					return refuse("wait_for array must contain non-empty strings");
				}
				waitLiterals.push(...params.wait_for);
			}
			let waitRegex: RegExp | undefined;
			const waitRegexSource = params.wait_regex;
			if (waitRegexSource !== undefined) {
				if (waitRegexSource === "") return refuse("wait_regex is empty: give a regex pattern, or leave it out");
				try {
					waitRegex = new RegExp(waitRegexSource);
				} catch (error) {
					return refuse(`invalid wait_regex "${waitRegexSource}": ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			const hasWaitPattern = waitLiterals.length > 0 || waitRegex !== undefined;

			if (params.action === "list") {
				for (const job of jobs.values()) pollJob(job);
				return { content: [{ type: "text", text: listJobs() }], details: { jobs: jobs.size, running: runningJobCount() } };
			}

			if (params.action === "start") {
				const shell = params.shell;
				if (shell === undefined || shell.trim() === "") return refuse("start needs 'shell': the command line to run");
				// The same view-correctness guard as bash calls and busybox_run: a job's output
				// comes back by stream, and a merge at the tail would make all of it stdout.
				const merge = mergeRefusal(shell);
				if (merge) return refuse(merge.text, { blocked: merge.label });
				if (!busyboxAvailable(binDir)) {
					return refuse(`busybox is not installed at ${busyboxBinaryPath(binDir)} (or cannot run) - run managed_tools with action 'update', then start the job again`);
				}
				const full = limitRefusal(runningJobCount());
				if (full) return refuse(full, { running: runningJobCount() });
				const caps = await getCaps();
				if (params.interactive && !caps.runCtl) {
					return refuse("interactive jobs need a busybox build with `run-ctl` (`run --ctl`) - run managed_tools with action 'update' once the new release is available");
				}
				const maxRuntimeS = Math.ceil(clamp(params.max_runtime_s, DEFAULT_MAX_RUNTIME_SECONDS, 1, 7 * 24 * 3600));
				const waitS = clamp(params.wait_s, DEFAULT_START_WAIT_SECONDS, 0, MAX_WAIT_SECONDS);
				let job: Job;
				try {
					job = startJob({
						binary: busyboxBinaryPath(binDir),
						shell,
						cwd: params.cwd,
						maxRuntimeS,
						runReady: caps.runReady,
						runCtl: caps.runCtl,
						interactive: params.interactive === true,
					});
				} catch (error) {
					return refuse(`the job could not be started: ${error instanceof Error ? error.message : String(error)}`);
				}
				const outcome = await waitOnJob(job, { literals: waitLiterals, regex: waitRegex, waitMs: waitS * 1000, signal });
				return report(job, {
					maxBytes,
					since: "so far",
					wait: describeWaitOutcome(outcome, { literals: waitLiterals, regex: waitRegexSource, waitS }),
					...(job.ending === undefined
						? {
								hint: `Next (call the \`busybox_job\` tool, not bash): {"action":"status","job":"${job.id}","wait_for":"<literal>","wait_s":60}${job.interactive ? `, {"action":"send","job":"${job.id}","input":"…"}` : ""}, or {"action":"stop","job":"${job.id}"} when done.`,
							}
						: {}),
				});
			}

			const job = params.job !== undefined ? jobs.get(params.job.trim().toUpperCase()) : undefined;
			if (!job) return unknownJob(params.job);

			if (params.action === "send") {
				if (job.ending !== undefined) return refuse(`${job.id} has already ended (${job.ending.text}); nothing can be sent to it`);
				if (!job.ctlPath) {
					return refuse(`${job.id} has no control channel: this busybox build does not support \`run --ctl\``);
				}
				if ((params.input !== undefined || params.eof === true) && !job.interactive) {
					return refuse(
						`${job.id} was started with stdin closed (interactive=false): start it with interactive=true to send stdin or eof. Signals (signal="INT") work on any job.`,
					);
				}
				const formatted = formatControlCommands({
					input: params.input,
					raw: params.raw,
					eof: params.eof,
					signal: params.signal,
					resize: params.resize,
				});
				if (!formatted.ok) return refuse(formatted.error);
				// The control FIFO is created as soon as `run` starts; allow a brief settle if `send` immediately follows `start`.
				const waitUntil = Date.now() + 500;
				while (!existsSync(job.ctlPath) && job.ending === undefined && Date.now() < waitUntil) {
					await pause(20, signal);
				}
				const ended = job.ending as Ending | undefined;
				if (ended !== undefined) return refuse(`${job.id} ended before the command could be sent (${ended.text})`);
				const delivered = sendControl(job.ctlPath, formatted.lines);
				if (!delivered.ok) return refuse(`could not send to ${job.id}: ${delivered.error}`);
				const waitS = clamp(params.wait_s, hasWaitPattern ? DEFAULT_START_WAIT_SECONDS : 0, 0, MAX_WAIT_SECONDS);
				const outcome = waitS > 0 || hasWaitPattern
					? await waitOnJob(job, { literals: waitLiterals, regex: waitRegex, waitMs: waitS * 1000, signal })
					: undefined;
				return report(job, {
					maxBytes,
					since: "since the last call",
					wait: outcome ? describeWaitOutcome(outcome, { literals: waitLiterals, regex: waitRegexSource, waitS }) : `sent to ${job.id}.`,
				});
			}

			if (params.action === "stop") {
				const wasRunning = job.ending === undefined;
				await stopJob(job, { signal });
				return report(job, {
					maxBytes,
					since: "since the last call",
					removing: true,
					...(wasRunning ? {} : { wait: `${job.id} had already ended; its capture was removed.` }),
				});
			}

			const waitS = clamp(params.wait_s, 0, 0, MAX_WAIT_SECONDS);
			const outcome = await waitOnJob(job, { literals: waitLiterals, regex: waitRegex, waitMs: waitS * 1000, signal });
			const isSilentRunning = job.ending === undefined && job.unread.peek().length === 0;
			job.emptyPolls = isSilentRunning ? job.emptyPolls + 1 : 0;
			const liveness = isSilentRunning && busyboxAvailable(binDir)
				? sampleJobLiveness(busyboxBinaryPath(binDir), job.child.pid, job.lastCpuMs)
				: undefined;
			if (liveness) job.lastCpuMs = liveness.cpuMs;
			const pollHint =
				isSilentRunning && job.emptyPolls >= 2 && waitS < 60
					? `Tip: this job had no new output on ${job.emptyPolls} consecutive polls — pass wait_s: 60–110 (and wait_for/wait_regex if waiting for a specific line) instead of rapid polling.`
					: undefined;
			return report(job, {
				maxBytes,
				since: "since the last call",
				// On a job that had ended before this call there was nothing to wait for.
				wait: job.isReported ? undefined : describeWaitOutcome(outcome, { literals: waitLiterals, regex: waitRegexSource, waitS }),
				...(liveness ? { liveness } : {}),
				...(pollHint ? { hint: pollHint } : {}),
			});
		},
	});
}
