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
 * The timeline goes to the model; the human watching the screen gets the command's
 * own output.
 *
 * One `bash` call now produces two texts from the same result:
 *
 *     [   0.011354 out] ok 1          <- model: ordering, timing, stream per line
 *     [   0.066632 err] FAILED test_x
 *
 *     ok 1                            <- human: what the command said
 *     FAILED test_x
 *
 * The model needs the offsets; nobody reading a terminal needs `[   0.011354 out]`
 * repeated on every line. The split is done by the bash renderer (TUI and HTML
 * export), while the tool result itself — the bytes the model reads and the session
 * stores — keeps the timeline intact.
 */

/** A line the wrapper itself printed, rather than the command. */
const WRAPPER_LINE = new RegExp(
	[
		"^run=R\\d+ ", // run=R12 exit_code=0 timed_out=false ...
		"^timeline_lines=", // timeline_lines=3 shown=3 truncated=false
		"^captured_bytes=", // captured_bytes=... capture_complete=...
		"^(stdout|stderr)_artifact=", // artifact paths
		"^pgid=", // only with --pgid
		"^--- (timeline|stdout|stderr) ---$", // section markers
		"^\\[brief\\] ", // brief's own reduction marker
		"^timing: ", // the model-facing digest appended by tool_result
	].join("|"),
);

/** The per-line prefix: `[   0.011354 out] ` (us) or `[00000.005868042 out] ` (ns). */
const TIMELINE_PREFIX = /^\[\s*\d+\.(?:\d{6}|\d{9}) (?:out|err)\] /;

/** Whether this text carries a timeline at all, so callers can skip the work. */
export function hasTimeline(text: string): boolean {
	return TIMELINE_PREFIX.test(text) || /^timeline_lines=/m.test(text) || /^--- timeline ---$/m.test(text);
}

/**
 * Remove the wrapper's own lines and the per-line prefix, keeping the command's bytes.
 *
 * Nothing else is touched: indentation, blank lines, ANSI the command printed itself and
 * a truncated view's `... [N bytes] ...` marker all stay, because they are the command's
 * output and not the wrapper's decoration.
 */
export function stripTimeline(text: string): string {
	const kept: string[] = [];
	for (const line of text.split("\n")) {
		if (WRAPPER_LINE.test(line)) continue;
		kept.push(line.replace(TIMELINE_PREFIX, ""));
	}
	// A wrapper whose command printed nothing still has to read as "no output", not as
	// a blank row that looks like a rendering bug.
	while (kept.length > 0 && kept[0] === "") kept.shift();
	while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
	return kept.length > 0 ? kept.join("\n") : "(no output)";
}
