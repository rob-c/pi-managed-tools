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
 * program; if not, see <https://www.gnu.org/licenses/gpl-2.0.html>.
 */
/**
 * One line that says what the offsets mean.
 *
 * A timeline answers "in what order", but the useful question about a slow command is
 * usually "where did the time go": three seconds after the last line? A stall between
 * two phases? Eight minutes of silence before the failure? A model reading 300 timestamped
 * lines can work that out, and pays attention for it every time; a summary costs one line.
 *
 * Only the shape is summarised — total, where output started, the longest silence — so a
 * caller can still read the offsets when the summary is not the question.
 */

export interface TimelineSample {
	/** Microseconds from process start, as the timeline prints them. */
	us: number;
	stream: "out" | "err";
	text: string;
	/** The first line after the view's omission marker: the lines before it are not shown. */
	afterCut?: boolean;
}

/**
 * A timeline line, in every shape a build has printed it:
 *
 *     [   0.011354 out] ok 1        padded, six digits                  (to 0.5.x)
 *     [00000.005868042 out] ok 1    zero-padded, nine with -n           (0.6.0)
 *     [0.005868042 out] ok 1        unpadded, always nine with -n       (0.6.1 on)
 *     [1.225 out], [10.23 out]      fewer as the offset grows           (0.6.1 on, no -n)
 *     [= out] ok 2                  the offset of the line above        (compactStamps)
 *
 * So the fraction is one to nine digits and is read as a decimal fraction, never as a
 * count of a fixed unit. The `s` flag matters: a line from a CRLF file ends in a carriage
 * return, which `.` does not match without it, and such a line would drop out of the
 * digest.
 */
const TIMELINE_LINE = /^\[(?:\s*(\d+)\.(\d{1,9})s?|(=)) (out|err)\] (.*)$/s;

/** The wrapper's own summary line: classic `duration_ms=328` or 0.8.2 compact `run=R12 exit=0 328ms lines=3`. */
const RUN_HEADER = /^run=R\d+ (?:.*duration_ms=(\d+)|exit=-?\d+ (\d+)ms\b)/;

/** Parse the text-mode timeline the bash wrapper produces. */
export function parseTimeline(text: string): TimelineSample[] {
	const samples: TimelineSample[] = [];
	let previous = 0;
	let cut = false;
	for (const line of text.split("\n")) {
		if (OMISSION_MARKER.test(line)) cut = true;
		const match = TIMELINE_LINE.exec(line);
		if (!match) continue;
		// Every width lands in microseconds, so durations stay one unit everywhere. Padded
		// to nine first: a shortened `.225` is 225 000 us, not 225.
		const us = match[3] === "=" ? previous : Number(match[1]) * 1_000_000 + Number((match[2] as string).padEnd(9, "0")) / 1000;
		previous = us;
		samples.push({ us, stream: match[4] as "out" | "err", text: match[5] as string, ...(cut ? { afterCut: true } : {}) });
		cut = false;
	}
	return samples;
}

/** A full stamp at the start of a line, and the offset inside it. */
const FULL_STAMP = /^\[(\s*\d+\.\d{1,9}s?) (out|err)\] /;

/**
 * Print an offset once per burst: a line that arrived at the same offset as the line
 * above it carries `[= out]` instead of the digits again.
 *
 * Stamps were measured at a quarter of all bash-result bytes, and most output arrives in
 * bursts — a listing, a file, a test summary flushed at once — where every line repeats
 * the same eighteen characters. The stream tag stays on every line; only the repeated
 * number goes. Lossless: `parseTimeline` reads `=` back as the offset above.
 *
 * Only inside the timeline section of a wrapped result; the header, the truncation
 * marker and anything appended after the timeline are left as they are.
 */
/**
 * Drop the per-line stamps entirely when they carry almost no information.
 *
 * Dense output — a listing, a test summary, a file printed at once — arrives in one or two
 * bursts, so every line repeats the same offset. Measured on a 200-line listing: 692 bytes
 * of output became 4,452 (+543%). Here the burst is described once instead: stdout lines
 * are bare, stderr lines keep a five-byte `err| `, and a `[+0.512s]` marker appears only
 * where a gap of half a second or more makes the timing a fact worth reading.
 */
const MINIMAL_MAX_OFFSETS = 8;
/** Under this mean line length, the stamp costs more than the line it labels. */
const MINIMAL_MEAN_CONTENT_BYTES = 32;
const MINIMAL_GAP_SECONDS = 0.5;
const MINIMAL_LINE = /^\[\s*(\d+)\.(\d{6}|\d{9}) (out|err)\] ?(.*)$/;

export function minimalStamps(text: string): { text: string; applied: boolean } {
	const lines = text.split("\n");
	const offsets = new Set<string>();
	for (const line of lines) {
		const match = MINIMAL_LINE.exec(line);
		if (match) offsets.add(`${match[1]}.${match[2]}`);
	}
	// The signal is amplification, not burst count: a stamp costs ~19 bytes, so short lines
	// pay more for their prefix than for their content. Measured on `seq 1 200`: 200 stamped
	// lines, 88 flushes (two lines each), 692 bytes of content under 3.8 KB of prefixes.
	const stamped = lines.filter((line) => MINIMAL_LINE.test(line)).length;
	if (offsets.size === 0 || stamped < 2) return { text, applied: false };
	const contentBytes = lines.reduce((total, line) => {
		const match = MINIMAL_LINE.exec(line);
		return match ? total + (match[4] as string).length : total;
	}, 0);
	if (contentBytes / stamped >= MINIMAL_MEAN_CONTENT_BYTES) return { text, applied: false };

	let previous: number | undefined;
	const out = lines.map((line) => {
		const match = MINIMAL_LINE.exec(line);
		if (!match) return line;
		const fraction = match[2] as string;
		const seconds = Number(match[1]) + Number(fraction) / (fraction.length === 9 ? 1e9 : 1e6);
		const body = match[4] as string;
		const stream = match[3];
		const gap = previous === undefined ? undefined : seconds - previous;
		const first = previous === undefined;
		previous = seconds;
		// The stream tag stays on every line — it is the fact this wrapper exists to keep.
		// Only the repeated offset goes, and a gap worth reading gets its own marker.
		const marker = first ? `[${seconds.toFixed(3)}s] ` : gap !== undefined && gap >= MINIMAL_GAP_SECONDS ? `[+${gap.toFixed(3)}s] ` : "";
		return `${marker}[${stream}] ${body}`;
	});
	return { text: out.join("\n"), applied: true };
}

export function compactStamps(text: string): string {
	let last: string | undefined;
	return text
		.split("\n")
		.map((line) => {
			const match = FULL_STAMP.exec(line);
			if (!match) {
				// Anything that is not a timeline line ends the burst: the truncation
				// marker, the digest, a note.
				last = undefined;
				return line;
			}
			const offset = (match[1] as string).trim();
			if (offset === last) return `[= ${match[2]}] ${line.slice(match[0].length)}`;
			last = offset;
			return line;
		})
		.join("\n");
}

/** What the run's own two header lines say, field by field. */
export interface RunHeader {
	runId: string;
	exitCode?: number;
	timedOut: boolean;
	cancelled: boolean;
	idle: boolean;
	durationMs?: number;
	/** Times CPU activity reset the idle watchdog (0.8.1+). */
	idleCpuResets?: number;
	/** Elapsed ms when the child exited, when different from durationMs (0.8.1+). */
	childExitMs?: number;
	/** Live child process count snapshotted before SIGTERM on IDLE/TIMEOUT (0.8.2+). */
	children?: number;
	/** Pre-kill socket/wait endpoint snapshotted on IDLE/TIMEOUT (0.8.2+). */
	idleWait?: string;
	/** Lines the command printed in all, and how many of them the view shows. */
	linesTotal?: number;
	linesShown?: number;
	truncated: boolean;
}

/**
 * Read the header of a wrapped result, or undefined when the text is not one.
 *
 * Field by field off the header line and nowhere else: the header gains fields between
 * builds (`idle=` arrived in 0.6.0), and a command that prints `timed_out=true` in its
 * own output has not timed out.
 */
export function parseHeader(text: string): RunHeader | undefined {
	// The first line, and only there: `run` prints it before anything of the command's. A
	// command that prints such a line itself (a saved result, a note quoting one) used to be
	// taken for a run, and got that old run's TIMEOUT notice and truncation hint.
	const classic = /^run=(R\d+) exit_code=[^\n]*/.exec(text);
	const compact = !classic ? /^run=(R\d+) exit=(-?\d+) (\d+)ms lines=(\d+)[^\n]*/.exec(text) : null;
	const header = classic ?? compact;
	if (!header) return undefined;
	const field = (name: string) => new RegExp(` ${name}=(\\S+)`).exec(header[0])?.[1];
	const number = (value: string | undefined) => (value !== undefined && /^-?\d+$/.test(value) ? Number(value) : undefined);
	const idleCpuResets = number(field("idle_cpu_resets"));
	const childExitMs = number(field("child_exit_ms"));
	const children = number(field("children"));
	const idleWait = field("idle_wait");
	if (compact) {
		const total = Number(compact[4]);
		const truncated = field("truncated") === "true";
		const shownMatch = truncated ? /^\.\.\. \[timeline truncated: (\d+) of \d+ lines shown/m.exec(text) : null;
		return {
			runId: compact[1] as string,
			exitCode: Number(compact[2]),
			timedOut: field("timed_out") === "true",
			cancelled: field("cancelled") === "true",
			idle: field("idle") === "true",
			durationMs: Number(compact[3]),
			...(idleCpuResets !== undefined ? { idleCpuResets } : {}),
			...(childExitMs !== undefined ? { childExitMs } : {}),
			...(children !== undefined ? { children } : {}),
			...(idleWait !== undefined ? { idleWait } : {}),
			linesTotal: total,
			linesShown: shownMatch ? Number(shownMatch[1]) : total,
			truncated,
		};
	}
	// The counts are the second line, when the view is a timeline; a later line that
	// merely looks like them is the command's own output.
	const counts = /^timeline_lines=(\d+) shown=(\d+) truncated=(true|false)/.exec(text.slice(header[0].length + 1));
	const hasCounts = counts !== null;
	return {
		runId: header[1] as string,
		exitCode: number(field("exit_code")),
		timedOut: field("timed_out") === "true",
		cancelled: field("cancelled") === "true",
		idle: field("idle") === "true",
		durationMs: number(field("duration_ms")),
		...(idleCpuResets !== undefined ? { idleCpuResets } : {}),
		...(childExitMs !== undefined ? { childExitMs } : {}),
		...(children !== undefined ? { children } : {}),
		...(idleWait !== undefined ? { idleWait } : {}),
		linesTotal: counts ? Number(counts[1]) : undefined,
		linesShown: counts ? Number(counts[2]) : undefined,
		truncated: hasCounts ? counts[3] === "true" : /^(?:captured_bytes=[^\n]*view_truncated=true)/.test(text.slice(header[0].length + 1)),
	};
}

/** Total wall time the wrapper reported, in milliseconds. */
export function parseDurationMs(text: string): number | undefined {
	for (const line of text.split("\n")) {
		const match = RUN_HEADER.exec(line);
		if (match) return Number(match[1] ?? match[2]);
	}
	return undefined;
}

function seconds(us: number): string {
	return `${(us / 1_000_000).toFixed(2)}s`;
}

/**
 * The one-line shape of a run: `timing: 8.42s total, 412 lines, output from 0.02s,
 * silent 6.10s (2.32s → 8.42s)`, or undefined when there is nothing worth saying.
 *
 * "Nothing worth saying" is deliberate: a command that finished in 40 ms with five lines
 * gets no line, because a summary on every call is noise the model pays for.
 */
export function summarizeTiming(
	samples: TimelineSample[],
	durationMs?: number,
	options: { minDurationMs?: number; minGapUs?: number } = {},
): string | undefined {
	const minDurationMs = options.minDurationMs ?? 1_000;
	const minGapUs = options.minGapUs ?? 1_000_000;
	if (samples.length === 0) return undefined;
	// One line is not a shape — unless the run then sat silent: `echo started; sleep 5` used
	// to say nothing about the five seconds.
	if (samples.length === 1 && (durationMs ?? 0) * 1_000 - (samples[0] as TimelineSample).us < minGapUs) return undefined;

	const first = samples[0] as TimelineSample;
	const last = samples[samples.length - 1] as TimelineSample;
	const totalUs = (durationMs ?? 0) * 1_000 > last.us ? (durationMs as number) * 1_000 : last.us;

	let gapUs = 0;
	let gapFrom = 0;
	let gaps = 0;
	for (let i = 1; i < samples.length; i++) {
		const previous = samples[i - 1] as TimelineSample;
		const current = samples[i] as TimelineSample;
		if (current.afterCut) continue;
		const delta = current.us - previous.us;
		if (delta > gapUs) {
			gapUs = delta;
			gapFrom = previous.us;
		}
		if (delta >= minGapUs) gaps++;
	}

	if (totalUs < minDurationMs * 1_000) return undefined;

	const parts = [
		`${seconds(totalUs)} total`,
		samples.some((sample) => sample.afterCut) ? `${samples.length} lines shown` : `${samples.length} line${samples.length === 1 ? "" : "s"}`,
		`output from ${seconds(first.us)}`,
	];
	if (samples.some((sample) => sample.stream === "err")) {
		const firstErr = samples.find((sample) => sample.stream === "err") as TimelineSample;
		parts.push(`stderr from ${seconds(firstErr.us)}`);
	}
	if (gapUs >= minGapUs) parts.push(`longest pause ${seconds(gapUs)} (${seconds(gapFrom)} → ${seconds(gapFrom + gapUs)})`);
	if (totalUs - last.us >= minGapUs) parts.push(`silent ${seconds(totalUs - last.us)} after the last line (${seconds(last.us)} → ${seconds(totalUs)})`);
	if (gaps > 1) parts.push(`${gaps} pauses over ${seconds(minGapUs)}`);
	return `timing: ${parts.join(", ")}`;
}

/** `run=R12 …`, or undefined when the text is not a wrapped run. */
export function parseRunId(text: string): string | undefined {
	return text.match(/^run=(R\d+)\b/m)?.[1];
}

/**
 * The pointer a truncated wrapper view needs.
 *
 * pi truncates at ~50 KB and keeps a temp file, but the wrapper's own budget is smaller
 * (48 KB), so pi never sees a truncation and never offers the file — the model is left
 * with `truncated=true` and no way to say "get me the middle". The capture is complete on
 * disk, so name the command that reads it.
 */
export function truncationHint(text: string, options: { stderrTotal?: number } = {}): string | undefined {
	if (!/^timeline_lines=\d+ shown=\d+ truncated=true/m.test(text) && !/truncated=true/.test(text)) return undefined;
	const runId = parseRunId(text);
	const shown = text.match(/timeline_lines=(\d+) shown=(\d+)/);
	const total = shown ? Number(shown[1]) : 0;
	const count = shown ? Number(shown[2]) : 0;
	const scale = shown ? `${count} of ${total} lines shown` : "the view was truncated";
	if (!runId) return `truncated: ${scale} — the full capture is on disk (busybox log needs a run id, which this view did not carry)`;

	// Since 0.6.0 the view keeps the head AND the tail and marks the cut in between. What
	// the model lacks is then the middle, and the lines it should be sent to are exactly
	// those — not the last forty, which it already has.
	const lines = text.split("\n");
	const cut = lines.findIndex((line) => OMISSION_MARKER.test(line));
	if (cut >= 0) {
		let head = 0;
		let errShown = 0;
		for (const [index, line] of lines.entries()) {
			const match = TIMELINE_LINE.exec(line);
			if (!match) continue;
			if (index < cut) head++;
			if (match[4] === "err") errShown++;
		}
		const omitted = Number(OMISSION_MARKER.exec(lines[cut] as string)?.[1] ?? total - count);
		const from = head + 1;
		const to = head + omitted;
		// The dangerous silence: a view with no [err] line reads as "no errors" when the
		// errors are in the part that was cut. Say how many there are, when it is known.
		const hidden = options.stderrTotal !== undefined ? Math.max(0, options.stderrTotal - errShown) : undefined;
		const errors =
			hidden === undefined
				? "it may hold stderr lines this view does not show"
				: hidden === 0
					? "none of them on stderr"
					: `${hidden} of them on stderr (\`busybox log ${runId} --stream stderr --lines 1:${Math.max(1, options.stderrTotal ?? hidden)}\` shows stderr alone)`;
		return `truncated: ${scale} — the first ${head} and the last ${count - head}. Lines ${from}-${to} are omitted, ${errors}. The capture is complete: read part of the gap with busybox log ${runId} --stream timeline --lines ${from}:${Math.min(to, from + 39)}, or find a literal anywhere in it with busybox log ${runId} --match STR.`;
	}
	// An older build's view keeps the head only, so the useful thing to name is the tail:
	// that is where a test suite's verdict lives.
	const from = Math.max(1, total - 40);
	return `truncated: ${scale}, head only — the capture is complete; read the end with busybox log ${runId} --lines ${from}:${total}, a pattern with --match STR, or the interleaved view with busybox_run run_id=${runId}`;
}

/** `... [timeline truncated: 183 of 6000 lines shown (5817 omitted); …] ...`, as `run` prints it. */
const OMISSION_MARKER = /^\.\.\. \[timeline truncated: \d+ of \d+ lines shown \((\d+) omitted\)/;

/**
 * The sentence a timeout needs, and never a euphemism.
 *
 * The wrapper exits 3 and prints `exit_code=-1 timed_out=true`; pi then appends
 * "Command exited with code 3". Read together those look like the *command* failed, which
 * sends a model down a debugging path when the right move is to retry with more time or
 * narrow the command. So the result says plainly what happened, what the statuses mean, and
 * what to do next — including that the kill was deliberate.
 */
export function describeTimeout(
	options: { seconds?: number; runId?: string; param?: string; children?: number; idleWait?: string } = {},
): string {
	const budget = options.seconds ? `the ${options.seconds}s deadline` : "its deadline";
	const lines = [
		`TIMEOUT — not a failure of the command: it was still running when ${budget} fired, so it was killed.`,
		'`exit_code=-1` above and pi\'s "Command exited with code 3" are the kill status, not the command\'s own exit code.',
	];
	if (options.children !== undefined || options.idleWait) {
		const parts = [
			options.children !== undefined ? `${options.children} live child process${options.children === 1 ? "" : "es"}` : undefined,
			options.idleWait ? `waiting on ${options.idleWait}` : undefined,
		].filter(Boolean);
		if (parts.length > 0) lines.push(`Pre-kill snapshot: ${parts.join(", ")}.`);
	}
	if (options.runId) {
		lines.push(
			`Everything it printed before the kill is above and the capture is complete: busybox log ${options.runId} --lines 1:40 reads it again.`,
		);
	}
	lines.push(
		`Recovery: if the work is genuinely long, start it with \`busybox_job\` and wait for a line it prints, or narrow the command — raising \`${options.param ?? "timeout"}\` only buys time for work that is *progressing*. Never wait with \`sleep\`: a blocking wait is the thing a human Escs, and it cannot be watched.`,
	);
	return lines.join("\n");
}

/** The sentence for an idle kill: a hang, not slow work, and not a timeout either. */
export function describeIdle(
	options: {
		seconds?: number;
		runId?: string;
		linesTotal?: number;
		isCpuAware?: boolean;
		command?: string;
		idleCpuResets?: number;
		children?: number;
		idleWait?: string;
	} = {},
): string {
	const budget = options.seconds ? `the ${options.seconds}s silence watchdog` : "the silence watchdog";
	// "No output at all … a hang" is only true of a run that printed nothing. After
	// `compiling 2/3` and then silence, it may be a hang or a step that works quietly.
	const spell = options.seconds ? `${options.seconds}s` : "that long";
	const what = options.isCpuAware
		? // This build's watchdog reads the process group's CPU time too: silence alone does not fire it.
			`killed it after ${spell} with no ${options.linesTotal ? "new output" : "output at all"} and no CPU use${options.linesTotal ? " (what is above came before)" : ""}: it was waiting, not working. A hang, not slow work.`
		: options.linesTotal === undefined || options.linesTotal === 0
			? "killed it for producing no output at all. This was a hang, not slow work."
			: `killed it after ${options.seconds ? `${options.seconds}s` : "that long"} with no new output (what is above came before). A hang, or a step that works silently for longer than that: give it a longer \`timeout\` only if the last line says it was still working.`;
	const lines = [
		`IDLE — not a failure of the command and not a timeout: ${budget} ${what}`,
		"It was not waiting on stdin: stdin is empty here and a read returns end-of-file at once. Check what else it waited on: a socket, a lock, a child process that never exits.",
	];
	if (options.idleCpuResets !== undefined && options.idleCpuResets > 0) {
		lines.push(
			`Earlier CPU activity reset the watchdog ${options.idleCpuResets}× before stalling (idle_cpu_resets=${options.idleCpuResets}).`,
		);
	}
	if (options.children !== undefined || options.idleWait) {
		const parts = [
			options.children !== undefined ? `${options.children} live child process${options.children === 1 ? "" : "es"}` : undefined,
			options.idleWait ? `waiting on ${options.idleWait}` : undefined,
		].filter(Boolean);
		if (parts.length > 0) lines.push(`Pre-kill snapshot: ${parts.join(", ")}.`);
	}
	if (options.command) {
		if (/\|\s*(?:busybox\s+)?(?:tail|sort|head|rg|grep)\b|(?<![2&])>\s*\S+/.test(options.command)) {
			lines.push(
				"Note: piping into `tail`/`sort`/`head`/`rg` or redirecting output to a file hides live lines until exit — stream directly or run long builds with `busybox_job`.",
			);
		}
		if (/\b(?:docker|podman|ssh|scp|rsync|gh|curl)\b/.test(options.command)) {
			lines.push(
				"Note: work inside an external daemon or remote host (Docker, SSH, network API) uses 0 local CPU, so the silence watchdog cannot see its progress — use `busybox_job` for long external/remote commands.",
			);
		}
	}
	if (options.runId) lines.push(`The partial capture is complete: busybox log ${options.runId} --stream timeline --lines 1:40 reads it again.`);
	return lines.join("\n");
}

/** The sentence for a cancelled run, which is a different situation from a timeout. */
export function describeCancellation(runId?: string): string {
	const lines = [
		"CANCELLED — the command was stopped on request (interrupt or abort), not because it failed.",
		"The capture so far is complete" + (runId ? `: busybox log ${runId} --stream timeline --lines 1:40 reads it again.` : "."),
	];
	return lines.join("\n");
}

/**
 * Which notice a wrapper result needs, if any: a deadline, a silence, a cancellation or a
 * signal.
 *
 * Read off the run's own header line and nowhere else — a command that prints
 * `timed_out=true` in its output has not timed out.
 */
export function outcomeNotice(
	text: string,
	seconds?: number,
	idleSeconds?: number,
	options: { isCpuAware?: boolean; command?: string } = {},
): string | undefined {
	const header = parseHeader(text);
	if (!header) return undefined;
	if (header.timedOut) {
		// Cite a budget only when the run's own duration says that budget is the one that
		// fired. A caller-supplied timeout beats the default, and a notice naming "the 120s
		// deadline" on a 599s kill would be a lie the model might act on.
		const budget = parseBudgetFromDuration(text, seconds);
		return describeTimeout({
			seconds: budget,
			runId: header.runId,
			children: header.children,
			idleWait: header.idleWait,
		});
	}
	if (header.idle) {
		// The hang signature: no output at all until the silence watchdog fired. Same
		// budget honesty as the deadline notice, against the idle number.
		const budget = parseBudgetFromDuration(text, idleSeconds);
		return describeIdle({
			seconds: budget,
			runId: header.runId,
			linesTotal: header.linesTotal,
			isCpuAware: options.isCpuAware,
			command: options.command,
			idleCpuResets: header.idleCpuResets,
			children: header.children,
			idleWait: header.idleWait,
		});
	}
	if (header.cancelled) return describeCancellation(header.runId);
	// No deadline, no silence, no request — and still no status: the shell was ended by a
	// signal. Without this the result reads as an ordinary failure with pi's "code 1".
	if (header.exitCode === -1) return describeSignal();
	return undefined;
}

/** The sentence for a command whose own shell was ended by a signal. */
export function describeSignal(): string {
	return [
		"KILLED — the command's shell was ended by a signal; it did not exit on its own.",
		'`exit_code=-1` above and pi\'s "Command exited with code 1" are placeholders, not a status the command returned.',
	].join("\n");
}

/** True when the run died within ~2s of the claimed budget — i.e. that budget killed it. */
function parseBudgetFromDuration(text: string, seconds?: number): number | undefined {
	if (!seconds) return undefined;
	const duration = Number(/duration_ms=(\d+)/.exec(text)?.[1]);
	if (!Number.isFinite(duration)) return seconds;
	return Math.abs(duration / 1000 - seconds) <= 2 ? seconds : undefined;
}
