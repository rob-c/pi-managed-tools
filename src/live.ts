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
 * Live output for a command that runs under `busybox run`.
 *
 * `run` prints nothing of its own until the command has exited (measured: a two-second
 * command, first byte on `run`'s stdout at 2026 ms; `-P` and `--format json` the same).
 * That is right for the model, which gets one bounded, ordered view — and wrong for the
 * person watching, who saw an empty tool call for as long as the command took: a
 * five-minute `npm publish` showed nothing, including the URL it was waiting on.
 *
 * What *is* live is the capture: `run` appends the child's bytes to `stdout` and
 * `stderr` in its own folder as they arrive (55 ms after start, in the same
 * measurement), unterminated prompts included. So the person's view is read from there.
 *
 * Finding the folder is the one hard part — the artifact root is shared by every
 * session on the machine, and `run` only says which folder is its own when it exits.
 * The child knows, though: `run` exports `BUSYBOX_RUN_DIR` to it. One line at the front
 * of the guest script writes that path into a file only this call knows about:
 *
 *     { printf '%s\n' "$BUSYBOX_RUN_DIR" >'/tmp/…/pi-time-live-…/run'; } 2>/dev/null;
 *
 * Nothing here changes what the model is sent: the feed goes to pi's `onUpdate`, which
 * draws a running tool call and is replaced by the final result.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { followRun } from "./userstdin.ts";
import { readSwitch, shellQuote } from "./wrap.ts";

/**
 * Take the handshake line back out of a command as `run` recorded it.
 *
 * `busybox_run run_id=… meta=true` shows the model the command that ran. With the
 * handshake in front it read `sh -c { printf '%s\n' "$BUSYBOX_RUN_DIR" >'/…/pi-time-live-XXXX/run'; } 2>/dev/null; exec -- "$@" sh echo hi`
 * for an argv of `echo hi`.
 */
export function stripLivePrelude(text: string): string {
	return text
		.replace(/sh -c '?\{ printf '%s\\n' "\$BUSYBOX_RUN_DIR" >'[^']*pi-time-live-[^']*'; \} 2>\/dev\/null; exec -- "\$@"'? sh /g, "")
		.replace(/\{ printf '%s\\n' "\$BUSYBOX_RUN_DIR" >'[^']*pi-time-live-[^']*'; \} 2>\/dev\/null; /g, "");
}

/** How often the capture is read while a command runs. */
export const LIVE_INTERVAL_MS = 120;

/** How much of the output a running tool call shows: the newest of it. */
export const LIVE_TAIL_BYTES = 32 * 1024;

/** `PI_MANAGED_TOOLS_LIVE=off` (or `managedTools.live: false`) leaves a running call blank, as before. */
export function liveEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return readSwitch(env.PI_MANAGED_TOOLS_LIVE, true);
}

export interface LiveHandshake {
	/** Where the guest (or `run --ready-file`) writes the path of its run folder. */
	file: string;
	/** The line to put at the very front of the guest script (empty when using `--ready-file`). */
	prelude: string;
	/** Path to hand to `run --ready-file`, when using the native ready-file handshake. */
	readyFile?: string;
	/** The run folder, once the guest or `run --ready-file` has said which it is. */
	runDir(): string | undefined;
	/** Parsed `run`/`dir`/`pgid` from a `--ready-file` payload, once written. */
	readyInfo?(): { run?: string; dir?: string; pgid?: number } | undefined;
	cleanup(): void;
}

/**
 * Parse a `run --ready-file` payload (`run=R…\ndir=…\npgid=…`) or a legacy single-line path.
 */
export function parseReadyFile(text: string): { run?: string; dir?: string; pgid?: number } | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	const dirMatch = /^dir=(.+)$/m.exec(trimmed);
	if (dirMatch) {
		const dir = (dirMatch[1] as string).trim();
		if (!isAbsolute(dir)) return undefined;
		const run = /^run=(.+)$/m.exec(trimmed)?.[1]?.trim();
		const pgidRaw = /^pgid=(\d+)$/m.exec(trimmed)?.[1];
		const pgid = pgidRaw ? Number(pgidRaw) : undefined;
		return { dir, ...(run ? { run } : {}), ...(pgid !== undefined ? { pgid } : {}) };
	}
	if (isAbsolute(trimmed)) return { dir: trimmed };
	return undefined;
}

/**
 * A private file for one call, and the line that fills it in.
 *
 * Its own folder (0700, from `mkdtemp`), so nothing else on the machine can point the
 * feed at a file of its choosing. When `options.readyFile` is true (`run --ready-file`),
 * no shell prelude is injected at all — `run` atomically writes `run/dir/pgid` directly
 * to `readyFile` once the child starts. Undefined on Windows, where the guest is not a
 * POSIX shell; the call then simply has no live view.
 */
export function liveHandshake(plat: string = process.platform, options: { readyFile?: boolean } = {}): LiveHandshake | undefined {
	if (plat === "win32") return undefined;
	let folder: string;
	try {
		folder = mkdtempSync(join(tmpdir(), "pi-time-live-"));
	} catch {
		return undefined;
	}
	const useReady = options.readyFile === true;
	const file = join(folder, useReady ? "ready" : "run");
	let found: { run?: string; dir?: string; pgid?: number } | undefined;
	const readReady = (): { run?: string; dir?: string; pgid?: number } | undefined => {
		if (found) return found;
		let text: string;
		try {
			text = readFileSync(file, "utf-8");
		} catch {
			return undefined;
		}
		const parsed = parseReadyFile(text);
		// Half-written, empty (the variable was unset: an old build) or not a folder: not yet.
		if (!parsed?.dir || !existsSync(parsed.dir)) return undefined;
		found = parsed;
		return found;
	};
	return {
		file,
		// When `run --ready-file` is used, nothing is prepended to the guest script.
		// Otherwise the braces matter: a redirect that cannot be opened is reported by the
		// shell itself, on the stderr in force *around* the command — which `2>/dev/null` on
		// the same command does not cover, and the message would land in the command's own stderr.
		prelude: useReady ? "" : `{ printf '%s\\n' "$BUSYBOX_RUN_DIR" >${shellQuote(file)}; } 2>/dev/null; `,
		...(useReady ? { readyFile: file } : {}),
		runDir() {
			return readReady()?.dir;
		},
		readyInfo() {
			return readReady();
		},
		cleanup() {
			rmSync(folder, { recursive: true, force: true });
		},
	};
}

/**
 * The newest `limit` bytes of a stream of text, cut at a line start.
 *
 * A terminal's carriage returns are resolved the way a terminal would show them: `\r\n`
 * is a line end, and a bare `\r` returns to the start of the line, so of a progress bar
 * redrawn fifty times only the last drawing is kept.
 */
export class LiveTail {
	private text = "";
	private dropped = false;
	private readonly limit: number;

	constructor(limit: number = LIVE_TAIL_BYTES) {
		this.limit = limit;
	}

	push(data: Buffer | string): void {
		this.text += typeof data === "string" ? data : data.toString("utf-8");
		if (this.text.length > this.limit * 2) this.trim();
	}

	private trim(): void {
		if (this.text.length <= this.limit) return;
		const cut = this.text.indexOf("\n", this.text.length - this.limit);
		this.text = cut === -1 ? this.text.slice(-this.limit) : this.text.slice(cut + 1);
		this.dropped = true;
	}

	view(): string {
		this.trim();
		const lines = this.text.replace(/\r\n/g, "\n").split("\n").map((line) => {
			// The last redraw wins; a trailing `\r` (cursor parked at column 0) hides nothing.
			const body = line.endsWith("\r") ? line.slice(0, -1) : line;
			const at = body.lastIndexOf("\r");
			return at === -1 ? body : body.slice(at + 1);
		});
		return (this.dropped ? "… (earlier output is in the capture)\n" : "") + lines.join("\n");
	}
}

export interface LiveFeed {
	/** Read once more, then stop. */
	stop(): void;
}

/**
 * Follow one run's capture and hand `onText` the newest of it whenever it has grown.
 *
 * Both streams go into one view in the order they are read — fine to within the polling
 * interval, which is all a person watching needs; the ordered timeline is the result's.
 * An `onText` that throws stops the feed and nothing else: a live view must never be
 * able to fail the command it is showing.
 */
export function startLiveFeed(options: { handshake: LiveHandshake; onText: (text: string) => void; intervalMs?: number }): LiveFeed {
	const tail = new LiveTail();
	let dirty = false;
	let stopped = false;
	// One decoder per stream: a character can arrive in two reads (`café` written as `caf\xc3`
	// and `\xa9`), and decoding each piece alone drew two replacement characters.
	const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
	const follower = followRun(
		() => options.handshake.runDir(),
		(data, stream) => {
			const text = decoders[stream].write(data);
			if (text === "") return;
			tail.push(text);
			dirty = true;
		},
	);
	const tick = () => {
		if (stopped) return;
		try {
			follower.poll();
			if (dirty) {
				dirty = false;
				options.onText(tail.view());
			}
		} catch {
			halt();
		}
	};
	const timer = setInterval(tick, options.intervalMs ?? LIVE_INTERVAL_MS);
	timer.unref?.();
	const halt = () => {
		if (stopped) return;
		stopped = true;
		clearInterval(timer);
		follower.close();
		options.handshake.cleanup();
	};
	return {
		stop() {
			tick();
			halt();
		},
	};
}
