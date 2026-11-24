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
}

/** `[   0.011354 out] ok 1` (us stamps) or `[00000.005868042 out] ok 1` (ns, `--stamp-ns`). */
const TIMELINE_LINE = /^\[\s*(\d+)\.(\d{6}|\d{9}) (out|err)\] (.*)$/;

/** The wrapper's own summary line: `run=R12 exit_code=0 … duration_ms=328`. */
const RUN_HEADER = /^run=R\d+ .*duration_ms=(\d+)/;

/** Parse the text-mode timeline the bash wrapper produces. */
export function parseTimeline(text: string): TimelineSample[] {
	const samples: TimelineSample[] = [];
	for (const line of text.split("\n")) {
		const match = TIMELINE_LINE.exec(line);
		if (!match) continue;
		// Six fraction digits are us; nine are ns (0.6.0 `--stamp-ns`). Either way the
		// sample lands in microseconds, so durations stay one unit everywhere.
		const fraction = match[2] as string;
		const fractionUs = Number(fraction) / (fraction.length === 9 ? 1000 : 1);
		samples.push({
			us: Number(match[1]) * 1_000_000 + fractionUs,
			stream: match[3] as "out" | "err",
			text: match[4] as string,
		});
	}
	return samples;
}

/** Total wall time the wrapper reported, in milliseconds. */
export function parseDurationMs(text: string): number | undefined {
	for (const line of text.split("\n")) {
		const match = RUN_HEADER.exec(line);
		if (match) return Number(match[1]);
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
	if (samples.length < 2) return undefined;
	const minDurationMs = options.minDurationMs ?? 1_000;
	const minGapUs = options.minGapUs ?? 1_000_000;

	const first = samples[0] as TimelineSample;
	const last = samples[samples.length - 1] as TimelineSample;
	const totalUs = (durationMs ?? 0) * 1_000 > last.us ? (durationMs as number) * 1_000 : last.us;

	let gapUs = 0;
	let gapFrom = 0;
	let gaps = 0;
	for (let i = 1; i < samples.length; i++) {
		const previous = samples[i - 1] as TimelineSample;
		const current = samples[i] as TimelineSample;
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
		`${samples.length} lines`,
		`output from ${seconds(first.us)}`,
	];
	if (samples.some((sample) => sample.stream === "err")) {
		const firstErr = samples.find((sample) => sample.stream === "err") as TimelineSample;
		parts.push(`stderr from ${seconds(firstErr.us)}`);
	}
	if (gapUs >= minGapUs) {
		const endsWithGap = totalUs - last.us >= minGapUs;
		parts.push(
			endsWithGap
				? `silent ${seconds(totalUs - last.us)} after the last line (${seconds(last.us)} → ${seconds(totalUs)})`
				: `longest pause ${seconds(gapUs)} (${seconds(gapFrom)} → ${seconds(gapFrom + gapUs)})`,
		);
	}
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
export function truncationHint(text: string): string | undefined {
	if (!/truncated=true/.test(text)) return undefined;
	const runId = parseRunId(text);
	const shown = text.match(/timeline_lines=(\d+) shown=(\d+)/);
	const total = shown ? Number(shown[1]) : 0;
	const count = shown ? Number(shown[2]) : 0;
	const scale = shown ? `${count} of ${total} lines shown` : "the view was truncated";
	if (!runId) return `truncated: ${scale} — the full capture is on disk (busybox log needs a run id, which this view did not carry)`;
	// The wrapper's view keeps the *head* (busybox prints the timeline that way), so the
	// useful thing to name is the tail: that is where a test suite's verdict lives.
	const from = Math.max(1, total - 40);
	return `truncated: ${scale}, head only — the capture is complete; read the end with busybox log ${runId} --lines ${from}:${total}, a pattern with --match STR, or the interleaved view with busybox_run run_id=${runId}`;
}

/**
 * The sentence a timeout needs, and never a euphemism.
 *
 * The wrapper exits 3 and prints `exit_code=-1 timed_out=true`; pi then appends
 * "Command exited with code 3". Read together those look like the *command* failed, which
 * sends a model down a debugging path when the right move is to retry with more time or
 * narrow the command. So the result says plainly what happened, what the statuses mean, and
 * what to do next — including that the kill was deliberate.
 */
export function describeTimeout(options: { seconds?: number; runId?: string } = {}): string {
	const budget = options.seconds ? `the ${options.seconds}s deadline` : "its deadline";
	const lines = [
		`TIMEOUT — not a failure of the command: it was still running when ${budget} fired, so it was killed.`,
		'`exit_code=-1` above and pi\'s "Command exited with code 3" are the kill status, not the command\'s own exit code.',
	];
	if (options.runId) {
		lines.push(
			`Everything it printed before the kill is above and the capture is complete: busybox log ${options.runId} --lines 1:40 reads it again.`,
		);
	}
	lines.push(
		"Recovery: raise `timeout` on this call (seconds) if the work is genuinely long, narrow the command, or run it in the background and poll with `waitfor`.",
	);
	return lines.join("\n");
}

/** The sentence for an idle kill: a hang, not slow work, and not a timeout either. */
export function describeIdle(options: { seconds?: number; runId?: string } = {}): string {
	const budget = options.seconds ? `the ${options.seconds}s silence watchdog` : "the silence watchdog";
	const lines = [
		`IDLE — not a failure of the command and not a timeout: ${budget} killed it for producing no output at all. This was a hang, not slow work.`,
		"Most common cause under this harness: a command reading stdin gets no EOF (stdin is a pty) — feed it (`cmd < file`, `printf … | cmd`, a heredoc). Otherwise check what it waited on: a socket, a lock, a prompt.",
	];
	if (options.runId) lines.push(`The partial capture is complete: busybox log ${options.runId} reads it again.`);
	return lines.join("\n");
}

/** The sentence for a cancelled run, which is a different situation from a timeout. */
export function describeCancellation(runId?: string): string {
	const lines = [
		"CANCELLED — the command was stopped on request (interrupt or abort), not because it failed.",
		"The capture so far is complete" + (runId ? `: busybox log ${runId} reads it again.` : "."),
	];
	return lines.join("\n");
}

/** Which of the three notices a wrapper result needs, if any. */
export function outcomeNotice(text: string, seconds?: number, idleSeconds?: number): string | undefined {
	if (/timed_out=true/.test(text)) {
		// Cite a budget only when the run's own duration says that budget is the one that
		// fired. A caller-supplied timeout beats the default, and a notice naming "the 120s
		// deadline" on a 599s kill would be a lie the model might act on.
		const budget = parseBudgetFromDuration(text, seconds);
		return describeTimeout({ seconds: budget, runId: parseRunId(text) });
	}
	if (/idle=true/.test(text)) {
		// The hang signature: no output at all until the silence watchdog fired. Same
		// budget honesty as the deadline notice, against the idle number.
		const budget = parseBudgetFromDuration(text, idleSeconds);
		return describeIdle({ seconds: budget, runId: parseRunId(text) });
	}
	if (/cancelled=true/.test(text)) return describeCancellation(parseRunId(text));
	return undefined;
}

/** True when the run died within ~2s of the claimed budget — i.e. that budget killed it. */
function parseBudgetFromDuration(text: string, seconds?: number): number | undefined {
	if (!seconds) return undefined;
	const duration = Number(/duration_ms=(\d+)/.exec(text)?.[1]);
	if (!Number.isFinite(duration)) return seconds;
	return Math.abs(duration / 1000 - seconds) <= 2 ? seconds : undefined;
}
