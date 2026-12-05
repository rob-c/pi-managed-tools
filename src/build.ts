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
 * Ask the installed binary what it is, by running it.
 *
 * Three things used to be assumed and were each wrong at some point:
 *
 * - that the build has the flags the wrapper passes. `--stamp-ns` and `-W` arrived in
 *   0.6.0 and were emitted unconditionally; a pinned or stale build would have failed
 *   every bash call with "unknown option";
 * - that a pseudo-terminal can be had. A container without `/dev/ptmx`, or a sandbox,
 *   refuses one, and `run --pty-split` then starts nothing;
 * - what a timeline line looks like. The prompt quoted `[00000.123456789 out]` for a
 *   build that had started printing `[0.123456789 out]` a release earlier — and a claim
 *   that does not match the results is worse than no claim.
 *
 * So one short run, with exactly the flags a wrapped command will get, settles all three
 * at session start: the flags are taken from the build's own feature list, the terminal
 * is tried and dropped if refused, and the prompt's example is cut from a real line.
 */
import { runApplet, runAppletJson } from "./agentops.ts";

/** How this build writes the offset at the start of a timeline line. */
export interface StampShape {
	/** `none`: `[0.012…`; `space`: `[   0.012…`; `zero`: `[00000.012…`. */
	pad: "none" | "space" | "zero";
	/** Width of the seconds field when padded. */
	width: number;
	/** Fraction digits printed for an offset under one second: six or nine. */
	digits: number;
}

/** What 0.6.1 and later print with `--stamp-ns`: the shape assumed until a build says otherwise. */
export const DEFAULT_STAMP: StampShape = { pad: "none", width: 1, digits: 9 };

export interface BuildProbe {
	/** False when no wrapped command can be run with this binary. */
	ok: boolean;
	/** Why not, in the binary's own words where it gave any. */
	reason?: string;
	/** The build's feature list, from `--caps`; empty when it could not be asked. */
	features: string[];
	stampNs: boolean;
	idleTimeout: boolean;
	/** The silence watchdog reads CPU use as well as output, so it cannot mistake work for a hang. */
	idleCpu: boolean;
	logQuery: boolean;
	/** Supports `run --ready-file`, `--run-dir`, `--no-stdin`, `--prune-age`, `--jsonl-chunks`, transactional `replace`, `candidate_lines`. */
	runReady: boolean;
	/** Supports `run --ctl PATH` Unix domain control socket (`stdin`/`stdin_raw`/`eof`/`sig`/`resize`). */
	runCtl: boolean;
	/** Supports combining `run --timestamps` with `--brief`. */
	timelineBrief: boolean;
	/** Supports `log --follow --wait-for --from-byte --timeout`. */
	logFollow: boolean;
	/** Includes the `job` supervisor applet. */
	job: boolean;
	/** Includes the guarded atomic `writefile` applet. */
	writefile: boolean;
	/** Includes the embedded Lua 5.4 (`lua`) applet with `bb.*` helpers. */
	lua: boolean;
	/** Includes `procinfo` (`--tree`, `--fds` with socket endpoints in 0.8.2+). */
	procinfo: boolean;
	/** Supports 0.8.2+ `run --compact-header` and `--stamp compact`. */
	compactHeader: boolean;
	/** `tree` supports standard flags (`-L`, `-a`, `-d`, `-I`, `-J`, `--gitignore`, `--noreport`). */
	treeFlags: boolean;
	/** False when a pseudo-terminal was wanted and refused: commands run on plain pipes. */
	pty: boolean;
	stamp: StampShape;
}

/** Read the shape of the stamp off one real timeline line, e.g. `[   0.006244 out] probe`. */
export function stampShape(line: string): StampShape | undefined {
	const match = /^\[(\s*)(\d+)\.(\d{1,9}) (?:out|err)\] /.exec(line);
	if (!match) return undefined;
	const [, spaces = "", whole = "", fraction = ""] = match;
	if (spaces.length > 0) return { pad: "space", width: spaces.length + whole.length, digits: fraction.length };
	if (whole.length > 1 && /^0+$/.test(whole.slice(0, -1))) return { pad: "zero", width: whole.length, digits: fraction.length };
	return { pad: "none", width: whole.length, digits: fraction.length };
}

/**
 * An example prefix in this build's own shape: `[0.012345678 out]`.
 *
 * `second` gives the companion example a later offset, so two lines in a prompt read as
 * two events.
 */
export function exampleStamp(shape: StampShape, stream: "out" | "err", second = false): string {
	const fraction = (second ? "012349012" : "012345678").slice(0, Math.min(9, Math.max(1, shape.digits)));
	const whole = shape.pad === "space" ? "0".padStart(shape.width, " ") : shape.pad === "zero" ? "0".padStart(shape.width, "0") : "0";
	return `[${whole}.${fraction} ${stream}]`;
}

const PROBE_WORD = "pi-time-probe";

/**
 * Run the probe: the feature list first, then one wrapped `echo` with the flags a real
 * command would get. With a terminal if one is wanted; without, if that is refused.
 */
export async function probeBuild(options: { binDir: string; wantPty: boolean; signal?: AbortSignal }): Promise<BuildProbe> {
	const caps = await runAppletJson<{ features?: string[] }>({
		binDir: options.binDir,
		applet: "--caps",
		args: ["--format", "json"],
		timeoutMs: 10_000,
		signal: options.signal,
	});
	const features = Array.isArray(caps.json?.features) ? caps.json.features.filter((item): item is string => typeof item === "string") : [];
	const stampNs = features.includes("stamp-ns");
	const idleTimeout = features.includes("idle-timeout");
	const runHelp = await runApplet({
		binDir: options.binDir,
		applet: "run",
		args: ["--help"],
		timeoutMs: 5_000,
		signal: options.signal,
	});
	const compactHeader = `${runHelp.stdout}\n${runHelp.stderr}`.includes("--compact-header");
	const base = {
		features,
		stampNs,
		idleTimeout,
		idleCpu: features.includes("idle-cpu"),
		logQuery: features.includes("log-query"),
		runReady: features.includes("run-ready"),
		runCtl: features.includes("run-ctl"),
		timelineBrief: features.includes("timeline-brief"),
		logFollow: features.includes("log-follow"),
		job: features.includes("job"),
		writefile: features.includes("writefile"),
		lua: features.includes("lua"),
		procinfo: features.includes("procinfo"),
		compactHeader,
		treeFlags: features.includes("tree-flags"),
	};

	const attempt = async (pty: boolean) => {
		const result = await runApplet({
			binDir: options.binDir,
			applet: "run",
			args: [
				"--timestamps",
				...(stampNs ? ["--stamp-ns"] : []),
				"--max-bytes",
				"4000",
				...(pty ? ["--pty-split"] : []),
				"--timeout",
				"10",
				...(idleTimeout ? ["-W", "10"] : []),
				"--",
				"/bin/sh",
				"-c",
				`echo ${PROBE_WORD}`,
			],
			timeoutMs: 15_000,
			signal: options.signal,
		});
		const line = result.stdout.split("\n").find((candidate) => candidate.endsWith(` ${PROBE_WORD}`) && candidate.startsWith("["));
		const isRun = /^run=R\d+ exit_code=0 /m.test(result.stdout);
		return { ok: isRun && line !== undefined, line, said: (result.error ?? result.stderr.trim() ?? result.stdout.trim()).split("\n")[0] ?? "" };
	};

	let pty = options.wantPty;
	let tried = await attempt(pty);
	if (!tried.ok && pty) {
		// No terminal to be had here: the same run on plain pipes.
		pty = false;
		tried = await attempt(false);
	}
	if (!tried.ok) {
		return { ...base, ok: false, pty: false, stamp: DEFAULT_STAMP, reason: tried.said || "it printed no timeline for a wrapped `echo`" };
	}
	return { ...base, ok: true, pty, stamp: stampShape(tried.line as string) ?? DEFAULT_STAMP };
}
