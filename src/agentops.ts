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
 * The agent-facing half of the packaged busybox: `peek`, `replace`, `run`, `log`.
 *
 * These four applets exist because a bounded, versioned read and an all-or-nothing
 * write are what a model gets wrong by hand — not because busybox needs more Unix
 * commands. The binary owns every guarantee that matters (byte budgets, the
 * `flock`-guarded write, process-group cleanup, 0600 run artifacts), so this module
 * spawns it and formats the JSON it prints. It never re-implements a guarantee and
 * never retries a mutation.
 *
 * Why spawn and not parse files here: a second implementation of the same contract
 * would drift from the binary the plugin ships, and only the binary's version can
 * match the version it hashes.
 *
 * Nothing here imports pi packages: the extension passes in the bin directory and
 * the tests run this module directly against a stand-in binary.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripLivePrelude } from "./live.ts";
import { platform } from "node:os";
import { describeCancellation, describeTimeout } from "./timing.ts";
import { scrubRunEnv } from "./wrap.ts";

export interface AppletRaw {
	/** Null when the process never started or was killed. */
	status: number | null;
	stdout: string;
	stderr: string;
	/** True when this wrapper's own deadline fired. */
	timedOut: boolean;
	/** True when the caller's AbortSignal fired. */
	cancelled: boolean;
	/** Set when the binary could not be spawned at all. */
	error?: string;
}

export interface AppletResult<T> extends AppletRaw {
	/** Parsed stdout, when the applet printed JSON. */
	json?: T;
	/** JSON parse failure, or a contract-level error object in the payload. */
	parseError?: string;
}

export function busyboxBinary(binDir: string, plat: string = platform()): string {
	return join(binDir, "busybox" + (plat === "win32" ? ".exe" : ""));
}

/** Default output cap per stream; the view budgets are far smaller, this is a leak stop. */
const STREAM_CAP = 4 * 1024 * 1024;

/**
 * Run one applet and collect its output.
 *
 * Cancellation is the caller's AbortSignal (pi's tool signal): TERM, then KILL
 * after a grace period. The applets clean up their own process group, so killing
 * the multicall binary is enough — but only because `run` owns its child's group.
 */
export function runApplet(options: {
	binDir: string;
	applet: string;
	args: string[];
	cwd?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	plat?: string;
	stdin?: string;
}): Promise<AppletRaw> {
	const binary = busyboxBinary(options.binDir, options.plat);
	if (!existsSync(binary)) {
		return Promise.resolve({
			status: null,
			stdout: "",
			stderr: "",
			timedOut: false,
			cancelled: false,
			error: `busybox is not installed at ${binary} - run managed_tools with action 'update'`,
		});
	}
	if (statSync(binary).size === 0) {
		return Promise.resolve({
			status: null,
			stdout: "",
			stderr: "",
			timedOut: false,
			cancelled: false,
			error: `busybox at ${binary} is empty - run managed_tools with action 'reinstall', tool 'busybox'`,
		});
	}

	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let cancelled = false;
		let settled = false;
		let killTimer: NodeJS.Timeout | undefined;
		let deadline: NodeJS.Timeout | undefined;

		const child = spawn(binary, [options.applet, ...options.args], {
			cwd: options.cwd,
			env: scrubRunEnv(),
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});

		const finish = (result: AppletRaw) => {
			if (settled) return;
			settled = true;
			if (deadline) clearTimeout(deadline);
			if (killTimer) clearTimeout(killTimer);
			options.signal?.removeEventListener("abort", onAbort);
			resolve(result);
		};

		/** TERM first so the applet can reap its own group, then KILL. */
		const stop = (reason: "timeout" | "cancel") => {
			if (reason === "timeout") timedOut = true;
			else cancelled = true;
			child.kill("SIGTERM");
			killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
			// A grandchild that inherited the pipes can hold them open after the applet is
			// gone (a shell wrapper that did not exec). Stop waiting on stdio once the
			// kill has had its chance, so a cancelled tool call always returns.
			setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
				finish({ status: null, stdout, stderr, timedOut, cancelled });
			}, 3_000);
		};

		const onAbort = () => stop("cancel");
		if (options.signal) {
			if (options.signal.aborted) {
				stop("cancel");
			} else {
				options.signal.addEventListener("abort", onAbort, { once: true });
			}
		}
		if (options.timeoutMs && options.timeoutMs > 0) {
			deadline = setTimeout(() => stop("timeout"), options.timeoutMs);
		}

		// Decoded by the stream, which carries half a character over to the next piece. An
		// applet writes in hundreds of small pieces: decoding each alone put U+FFFD into 29 of
		// 30 reads of a valid UTF-8 file, and an `old` string copied from that never matched.
		child.stdout?.setEncoding("utf-8");
		child.stderr?.setEncoding("utf-8");
		child.stdout?.on("data", (chunk: string) => {
			if (stdout.length < STREAM_CAP) stdout += chunk;
		});
		child.stderr?.on("data", (chunk: string) => {
			if (stderr.length < STREAM_CAP) stderr += chunk;
		});
		child.on("error", (error: Error) => {
			finish({ status: null, stdout, stderr, timedOut, cancelled, error: error.message });
		});
		child.on("close", (code: number | null) => {
			finish({ status: code, stdout, stderr, timedOut, cancelled });
		});
		if (options.stdin !== undefined) child.stdin?.end(options.stdin);
		else child.stdin?.end();
	});
}

/**
 * Run one applet, parse the JSON it prints, and keep the exit status.
 *
 * A usage error (2) or a failure (1) still prints a JSON error object, so the
 * payload is parsed before the status is judged: the code inside the payload is
 * the one worth showing, and the exit status alone cannot say `STALE_INPUT`.
 */
export async function runAppletJson<T>(options: Parameters<typeof runApplet>[0]): Promise<AppletResult<T>> {
	const raw = await runApplet(options);
	if (raw.error) return { ...raw };
	const text = raw.stdout.trim();
	if (!text) return { ...raw, parseError: raw.stderr.trim() || "the applet printed nothing" };
	try {
		return { ...raw, json: JSON.parse(text) as T };
	} catch {
		// A crash can print a partial line; show a bounded slice rather than nothing.
		return { ...raw, parseError: text.slice(0, 400) };
	}
}

// =============================================================================
// Payload shapes (schema 1)
// =============================================================================

export interface PeekContentLine {
	n: number;
	text: string;
}

export interface PeekResult {
	path: string;
	status: "ok" | "error";
	code?: string;
	message?: string;
	binary?: boolean;
	guessed_type?: string;
	preview?: string;
	version?: string;
	lines?: [number, number][];
	content?: PeekContentLine[];
	shown_bytes?: number;
	truncated?: boolean;
	/** `{"from_byte": N}` when truncated, null otherwise — an object, not a bare number. */
	next?: { from_byte: number } | number | null;
}

export interface PeekPayload {
	schema: number;
	results?: PeekResult[];
	shown_bytes?: number;
	unprocessed?: number;
	error?: { code: string; message: string };
}

/** `--request` wraps its answers in `results`; a single-file edit answers flat. */
export interface ReplacePayload extends Partial<ReplaceResult> {
	schema: number;
	results?: ReplaceResult[];
	error?: { code: string; message: string };
}

/** One shape for both answers, so the formatter has a single path. */
export function replaceResults(payload: ReplacePayload): ReplaceResult[] {
	if (payload.results) return payload.results;
	if (payload.status) return [payload as ReplaceResult];
	return [];
}

export interface ReplaceCandidateLine {
	n: number;
	text: string;
}

export interface ReplaceResult {
	path: string;
	status: "ok" | "error" | "skipped";
	code?: string | null;
	message?: string;
	dry_run?: boolean;
	changes?: number;
	old_version?: string;
	new_version?: string;
	changed?: boolean;
	diff?: string;
	diff_truncated?: boolean;
	candidates?: number[];
	/** Native candidate line snippets emitted by newer builds on AMBIGUOUS_MATCH. */
	candidate_lines?: ReplaceCandidateLine[];
	/** 0.8.1+/0.8.2+ near-match / whitespace / CRLF / multiline divergence diagnostics on NOT_FOUND. */
	nearest_lines?: number[];
	nearest_line_texts?: ReplaceCandidateLine[];
	mismatch_hint?: string;
	first_diff_line?: number;
	expected_line?: string;
	actual_line?: string;
}

export interface WritefilePayload {
	schema: number;
	path?: string;
	status?: "ok" | "error";
	code?: string;
	message?: string;
	created?: boolean;
	dry_run?: boolean;
	bytes?: number;
	eol?: string;
	final_newline?: boolean;
	version?: string;
	error?: { code: string; message: string };
}

export interface RunPayload {
	schema: number;
	/** The flat error shape: `status: "error"` with `code` and `message`, and no run. */
	status?: string;
	code?: string;
	message?: string;
	/** The signal that ended the command, when one did (`exit_code` is then -1). */
	signal?: number | null;
	signal_name?: string | null;
	run?: string;
	dir?: string;
	exit_code?: number;
	timed_out?: boolean;
	cancelled?: boolean;
	capture_complete?: boolean;
	duration_ms?: number;
	stdout_bytes?: number;
	stderr_bytes?: number;
	view_truncated?: boolean;
	stdout_view?: string;
	stderr_view?: string;
	/** Set by this wrapper when the build printed an unparseable view (see salvageRunPayload). */
	view_unparsable?: boolean;
	/** 0.6.0+ metadata: what the command did, not just what it printed. */
	idle?: boolean;
	/** Times CPU activity alone reset the idle watchdog (build with `run-ready`). */
	idle_cpu_resets?: number;
	/** Elapsed ms when the child itself exited, distinct from when inherited stream fds closed. */
	child_exit_ms?: number;
	/** Live PGID child process count snapshotted before SIGTERM on IDLE/TIMEOUT (0.8.2+). */
	children?: number;
	/** Socket/wait endpoint snapshotted before SIGTERM on IDLE/TIMEOUT (0.8.2+). */
	idle_wait?: string;
	cpu_user_ms?: number;
	cpu_sys_ms?: number;
	max_rss_kb?: number;
	/** The output is not text — no view can represent it, read the artifacts instead. */
	binary?: boolean;
	/** Capture bytes dropped past the per-stream quota. */
	dropped_bytes?: number;
	/** False when the last output line has no newline: a parse hazard for the next reader. */
	final_newline?: boolean;
	/** The directory the child started in; the model's relative paths resolve here. */
	cwd_start?: string;
	/** The exact command that ran, re-runnable as-is. */
	replay?: string;
	/** `run -x`: what the command changed on disk under its cwd. JSON output only. */
	effects?: Array<{ op: string; path: string; size?: number }>;
	effects_scanned?: number;
	effects_truncated?: boolean;
	error?: { code: string; message: string };
}

export interface LogPayload {
	schema: number;
	run?: string;
	meta?: string;
	stream?: string;
	status?: string;
	code?: string;
	message?: string;
	lines?: [number, number][];
	content?: PeekContentLine[];
	shown_bytes?: number;
	truncated?: boolean;
	error?: { code: string; message: string };
}

// =============================================================================
// Text the model reads
// =============================================================================

/** Numbered lines, exactly as `peek` prints them, so a line number is copyable. */
function numbered(content: PeekContentLine[] | undefined): string {
	// No line limit of its own: the applet's byte budget bounds it and its `truncated` flag
	// says so. A second, silent cut at 400 lines sat under a header reading
	// `lines=1-1000 … truncated=false`.
	return (content ?? []).map((line) => `${line.n} | ${line.text}`).join("\n");
}

function ranges(lines: [number, number][] | undefined): string {
	return (lines ?? []).map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(",");
}

/** `sha256:abcd…` shortened for a status line; the full value goes in details. */
function shortVersion(version: string | undefined): string {
	if (!version) return "version=unknown";
	const hex = version.replace(/^sha256:/, "");
	return `version=sha256:${hex.slice(0, 12)}`;
}

export function formatPeek(payload: PeekPayload): string {
	if (payload.error) return `peek failed: ${payload.error.code}: ${payload.error.message}`;
	const blocks: string[] = [];
	for (const result of payload.results ?? []) {
		const where = ranges(result.lines);
		if (result.status !== "ok") {
			blocks.push(`${result.path}: ${result.code}: ${result.message ?? "failed"}`);
			continue;
		}
		// Binary input is reported, never dumped: the header says so and the body is
		// empty, which is what the applet returns rather than a guess to reproduce.
		const flags = [
			`lines=${where || "none"}`,
			shortVersion(result.version),
			`shown_bytes=${result.shown_bytes ?? 0}`,
			`truncated=${result.truncated === true}`,
		];
		if (result.binary) flags.push(`binary=true guessed_type=${result.guessed_type ?? "unknown"}`);
		const header = `${result.path} ${flags.join(" ")}`;
		const body = result.binary ? (result.preview ?? "") : numbered(result.content);
		// `next` is an object (`{"from_byte": N}`), which is easy to mistake for a number:
		// reading it as one silently drops the continuation and the caller has to re-read.
		const fromByte = typeof result.next === "number" ? result.next : result.next?.from_byte;
		const next =
			result.truncated && typeof fromByte === "number"
				? `\n[more: call again with from_byte=${fromByte} and without 'lines' or 'around' (they cannot be combined with it) - nothing was skipped]`
				: "";
		blocks.push([header, body, next].filter(Boolean).join("\n"));
	}
	if ((payload.unprocessed ?? 0) > 0) {
		blocks.push(`[${payload.unprocessed} request(s) not processed: the shared output budget ran out]`);
	}
	return blocks.join("\n\n") || "peek returned nothing";
}

export function formatReplace(payload: ReplacePayload, options: { dryRun?: boolean; atomic?: boolean } = {}): string {
	if (payload.error) return `replace failed: ${payload.error.code}: ${payload.error.message}`;
	const blocks: string[] = [];
	const results = replaceResults(payload);
	for (const result of results) {
		if (result.status !== "ok") {
			// The build sends an empty message for a 0-match edit and code INVALID_ARGUMENT;
			// say what was observed rather than inventing a reason.
			const message = result.message?.trim() ? result.message : "(the build sent no message)";
			let block = `${result.path}: ${result.code ?? "FAILED"}: ${message}\n` + "The file was not modified by this edit.";
			if (result.code === "AMBIGUOUS_MATCH" && Array.isArray(result.candidate_lines) && result.candidate_lines.length > 0) {
				const shown = result.candidate_lines
					.slice(0, 6)
					.map((entry) => `  ${entry.n}: ${entry.text.trim().slice(0, 120)}`);
				const total = result.candidates?.length ?? result.candidate_lines.length;
				block +=
					`\nThe candidates, so you can widen \`old\` without a search:\n${shown.join("\n")}` +
					`\nPass \`expect: ${total}\` (or \`all: true\`) to replace all of them, or include more context to pick one.`;
			}
			if (result.code === "NOT_FOUND") {
				const diag: string[] = [];
				if (result.mismatch_hint === "crlf_vs_lf") diag.push("Mismatch hint: line endings differ (CRLF vs LF).");
				else if (result.mismatch_hint === "whitespace") diag.push("Mismatch hint: whitespace or indentation differs.");
				if (result.first_diff_line !== undefined && (result.expected_line !== undefined || result.actual_line !== undefined)) {
					diag.push(
						`First divergence at line ${result.first_diff_line}: expected ${JSON.stringify(result.expected_line ?? "")}, actual ${JSON.stringify(result.actual_line ?? "")}.`,
					);
				}
				if (Array.isArray(result.nearest_line_texts) && result.nearest_line_texts.length > 0) {
					const nearest = result.nearest_line_texts
						.slice(0, 5)
						.map((entry) => `  ${entry.n}: ${entry.text.trim().slice(0, 120)}`);
					diag.push(`Nearest lines:\n${nearest.join("\n")}`);
				}
				if (diag.length > 0) block += `\n${diag.join("\n")}`;
			}
			blocks.push(block);
			continue;
		}
		const header = [
			result.path,
			`changes=${result.changes ?? 0}`,
			`dry_run=${result.dry_run === true}`,
			`changed=${result.changed === true}`,
			`new_${shortVersion(result.new_version)}`,
		].join(" ");
		blocks.push([header, result.diff?.trimEnd() ?? "", result.diff_truncated ? "[diff truncated]" : ""].filter(Boolean).join("\n"));
	}
	const failed = results.filter((result) => result.status !== "ok");
	if (failed.length > 0 && results.length > 1) {
		// Batch edits are applied one at a time unless `atomic: true` was used; state which.
		blocks.push(
			options.dryRun || results.some((result) => result.dry_run === true)
				? // "1 of 2 edits applied" under a dry run described writes that never happened.
					`[${results.length - failed.length} of ${results.length} edits would apply; nothing was written]`
				: options.atomic
					? `[${failed.length} of ${results.length} edits failed; transaction rolled back and the file was left unchanged]`
					: `[${results.length - failed.length} of ${results.length} edits applied; check each result above - ` +
						"edits are applied one at a time, not as one transaction]",
		);
	}
	return blocks.join("\n\n") || "replace returned nothing";
}

export function formatWritefile(payload: WritefilePayload): string {
	if (payload.error) return `writefile failed: ${payload.error.code}: ${payload.error.message}`;
	if (payload.status !== "ok") {
		const who = payload.path ?? "writefile";
		return `${who}: ${payload.code ?? "FAILED"}: ${payload.message ?? "write refused"}\nThe file was not modified.`;
	}
	const parts = [
		payload.path ?? "(unknown)",
		`created=${payload.created === true}`,
		`dry_run=${payload.dry_run === true}`,
		`bytes=${payload.bytes ?? 0}`,
		shortVersion(payload.version),
	];
	if (payload.eol) parts.push(`eol=${payload.eol}`);
	if (payload.final_newline === false) parts.push("final_newline=false");
	return parts.join(" ");
}

/** True when a view holds fewer bytes than its stream: it was cut, whatever the flag says. */
function isCut(view: string | undefined, bytes: number | undefined): boolean {
	return view !== undefined && bytes !== undefined && Buffer.byteLength(view) < bytes;
}

/**
 * Whether a run's view was cut.
 *
 * Not the applet's flag alone: it cuts stdout at about 4.5 kB and stderr at 1.5 kB and
 * leaves `view_truncated` false until the total passes 12 kB. A 2.2 kB traceback came back
 * ending mid-frame, its last line — the exception — missing, marked as complete.
 */
export function runViewTruncated(payload: RunPayload): boolean {
	return payload.view_truncated === true || isCut(payload.stdout_view, payload.stdout_bytes) || isCut(payload.stderr_view, payload.stderr_bytes);
}

export function formatRun(payload: RunPayload, options: { idleSeconds?: number; cwd?: string } = {}): string {
	if (payload.error) return `run failed: ${payload.error.code}: ${payload.error.message}`;
	// The flat error shape (`{"status":"error","code":"SPAWN_FAILED",…}`) has no run to describe.
	if (payload.status === "error") return `run failed: ${payload.code ?? "ERROR"}: ${payload.message ?? "the command could not be run"}`;
	const viewTruncated = runViewTruncated(payload);
	const header = [
		`run=${payload.run ?? "?"}`,
		`exit_code=${payload.exit_code ?? "?"}`,
		`timed_out=${payload.timed_out === true}`,
		payload.cancelled ? "cancelled=true" : undefined,
		`duration_ms=${payload.duration_ms ?? 0}`,
		`stdout_bytes=${payload.stdout_bytes ?? 0}`,
		`stderr_bytes=${payload.stderr_bytes ?? 0}`,
		`view_truncated=${viewTruncated}`,
		`capture_complete=${payload.capture_complete !== false}`,
	]
		.filter(Boolean)
		.join(" ");
	const sections: string[] = [header];
	// One meta line of the 0.6.0 metadata that changes how the output should be read:
	// where relative paths resolved, whether the time was cpu or waiting, whether the
	// output is text at all. Facts only — nothing here is decoration.
	const facts: string[] = [];
	// The applet's `cwd_start` is where *it* was started, which is not where the command
	// ran when a `cwd` was asked for.
	const ranIn = options.cwd ? resolve(options.cwd) : payload.cwd_start;
	if (ranIn) facts.push(`cwd=${ranIn}`);
	if (payload.cpu_user_ms !== undefined || payload.cpu_sys_ms !== undefined)
		facts.push(`cpu=${payload.cpu_user_ms ?? 0}+${payload.cpu_sys_ms ?? 0}ms`);
	if (payload.max_rss_kb !== undefined) facts.push(`rss=${payload.max_rss_kb}KB`);
	if (payload.idle === true) facts.push("idle");
	if (payload.idle_cpu_resets && payload.idle_cpu_resets > 0) facts.push(`idle_cpu_resets=${payload.idle_cpu_resets}`);
	if (payload.children !== undefined) facts.push(`children=${payload.children}`);
	if (payload.idle_wait) facts.push(`idle_wait=${payload.idle_wait}`);
	if (payload.binary === true) facts.push("binary output - the view is a lossy rendering; read the artifacts");
	if (payload.dropped_bytes) facts.push(`dropped=${payload.dropped_bytes} capture bytes`);
	if (payload.final_newline === false) facts.push("no trailing newline");
	if (facts.length > 0) sections.push(`meta ${facts.join(" ")}`);
	if (
		payload.child_exit_ms !== undefined &&
		payload.duration_ms !== undefined &&
		payload.child_exit_ms >= 0 &&
		payload.duration_ms - payload.child_exit_ms >= 500
	) {
		const heldS = ((payload.duration_ms - payload.child_exit_ms) / 1000).toFixed(2);
		sections.push(
			`note: the main command exited at ${(payload.child_exit_ms / 1000).toFixed(2)}s; a child process held stdout/stderr open for ${heldS}s longer.`,
		);
	}
	// A timed-out run must not read as a failed command: the exit code here is the kill.
	if (payload.timed_out === true) {
		sections.push(describeTimeout({ runId: payload.run, param: "timeout_s", children: payload.children, idleWait: payload.idle_wait }));
	}
	else if (payload.cancelled === true) sections.push(describeCancellation(payload.run));
	for (const [name, view] of [
		["stdout", payload.stdout_view],
		["stderr", payload.stderr_view],
	] as const) {
		if (!view) continue;
		sections.push(`--- ${name} ---\n${view.trimEnd()}`);
	}
	if (payload.view_unparsable && payload.run) {
		// Never re-run to get a readable view: that repeats the command's effects.
		sections.push(
			`[the view could not be parsed from this build (upstream JSON bug), but the capture is complete - ` +
				`retrieve it with busybox_run run_id=${payload.run} lines="1:40", or match=<literal> with stream=stderr]`,
		);
	} else if (viewTruncated && payload.run) {
		sections.push(
			`[view truncated, capture is complete: busybox_run run_id=${payload.run} match=<literal> - or lines="a:b", stream=stderr]`,
		);
	}
	if (payload.capture_complete === false) {
		sections.push("[capture incomplete: a capture quota was reached, so the artifacts are missing bytes]");
	}
	if (payload.effects !== undefined && payload.effects.length > 0) {
		// What the command changed on disk — the filesystem half of "what happened".
		// Symbols keep it one token per file: + added, - removed, ~ changed.
		const symbols: Record<string, string> = { added: "+", removed: "-", changed: "~" };
		const shown = payload.effects.slice(0, 8).map((effect) => `${symbols[effect.op] ?? effect.op}${effect.path}`);
		const rest = payload.effects.length - shown.length;
		const suffix = rest > 0 ? ` …and ${rest} more${payload.effects_truncated === true ? " (scan truncated)" : ""}` : "";
		sections.push(`effects: ${shown.join(", ")}${suffix}`);
	}
	if (payload.exit_code === -1 && payload.timed_out !== true && payload.cancelled !== true) {
		// No exit code, no timeout, no cancel: a signal ended it. Which one decides what to
		// say. The watchdog sends SIGTERM, and this build's JSON does not say `idle`, so a
		// SIGTERM death that came at least the watchdog's time after the start is taken for
		// it; anything else — a segfault, a `kill -9` — is a crash or a kill, and used to be
		// described as "a hang" ten milliseconds into the run.
		const signal = payload.signal ?? undefined;
		const name = payload.signal_name ? `SIG${payload.signal_name}` : signal !== undefined ? `signal ${signal}` : "a signal";
		const ranMs = payload.duration_ms ?? 0;
		const idleMs = (options.idleSeconds ?? 0) * 1000;
		// Newer builds emit `idle: true|false` explicitly in JSON; only fall back to the
		// timing heuristic when the build omitted `idle` altogether (<= 0.7.0).
		const isWatchdog =
			payload.idle === true ||
			(payload.idle === undefined && (signal === undefined || signal === 15) && idleMs > 0 && ranMs >= idleMs - 500);
		if (isWatchdog) {
			const noOutput = (payload.stdout_bytes ?? 0) + (payload.stderr_bytes ?? 0) === 0;
			sections.push(
				`IDLE — the silence watchdog killed it after ${options.idleSeconds ?? "its"}s without output${noOutput ? ": it printed nothing at all, so this was a hang, not slow work" : " (what is above came before): a hang, or a step that works silently for longer than that"}. ` +
					"It was not waiting on stdin (stdin is empty unless `stdin` was given, and a read returns end-of-file at once) — check sockets, locks, a child process that never exits.",
			);
		} else {
			sections.push(`KILLED — the command was ended by ${name} after ${(ranMs / 1000).toFixed(1)}s: a crash or a kill from outside, not a deadline and not the silence watchdog. It has no exit code of its own.`);
		}
	}
	return sections.join("\n");
}

export function formatLog(payload: LogPayload): string {
	if (payload.error) return `log failed: ${payload.error.code}: ${payload.error.message}`;
	// `--meta` returns the run's header as one text blob rather than as fields; it is
	// already the shape a reader wants, so it is passed through unchanged.
	if (payload.meta) return `run=${payload.run ?? "?"}\n${stripLivePrelude(payload.meta).trimEnd()}`;
	if (payload.code && payload.status !== "ok") {
		const hint = payload.code === "NOT_FOUND" ? ` Try stream="both" or the other stream.` : "";
		return `${payload.stream ?? "log"}: ${payload.code}: ${payload.message ?? ""}`.trim() + hint;
	}
	return [
		`${payload.stream ?? "stdout"} lines=${ranges(payload.lines) || "none"} shown_bytes=${payload.shown_bytes ?? 0} truncated=${payload.truncated === true}`,
		numbered(payload.content),
	]
		.filter(Boolean)
		.join("\n");
}

// =============================================================================
// Argument building
// =============================================================================

/** Drop empty and undefined arguments; every applet option here takes a value or is a flag. */
function args(pairs: Array<[string, string | number | boolean | undefined]>): string[] {
	const out: string[] = [];
	for (const [flag, value] of pairs) {
		if (value === undefined || value === false || value === "") continue;
		if (value === true) out.push(flag);
		else out.push(flag, String(value));
	}
	return out;
}

export function peekArgs(params: {
	path: string;
	lines?: string;
	around?: string;
	context?: number;
	before?: number;
	after?: number;
	regex?: boolean;
	from_byte?: number;
	max_bytes?: number;
}): string[] {
	return [
		params.path,
		...args([
			["--lines", params.lines],
			["--around", params.around],
			["--context", params.context],
			["--before", params.before],
			["--after", params.after],
			["--regex", params.regex === true],
			["--from-byte", params.from_byte],
			["--max-bytes", params.max_bytes],
		]),
		"--format",
		"json",
	];
}

export interface ReplaceEdit {
	old: string;
	new: string;
	expect?: number;
	/** Replace all occurrences (requires >= 1 match; passes --all / expect: -1). */
	all?: boolean;
	/** Treat `old` as a POSIX extended regex (`new` expands `\1`–`\9` / `$1`–`$9` on 0.8.2+). */
	regex?: boolean;
}

export interface ReplaceFileBatch {
	path: string;
	sha256?: string;
	edits: ReplaceEdit[];
}

/** One edit: the only form where the applet checks the hash under its own lock. */
export function replaceOneArgs(params: {
	path: string;
	edit: ReplaceEdit;
	sha256?: string;
	dry_run?: boolean;
	follow?: boolean;
	max_diff_bytes?: number;
}): string[] {
	return [
		params.path,
		...args([
			["--old", params.edit.old],
			["--new", params.edit.new],
			["--regex", params.edit.regex === true],
			...(params.edit.all === true
				? ([["--all", true]] as Array<[string, boolean]>)
				: ([["--expect", params.edit.expect]] as Array<[string, number | undefined]>)),
			["--sha256", params.sha256],
			["--dry-run", params.dry_run === true],
			["--follow", params.follow === true],
			["--max-diff-bytes", params.max_diff_bytes],
		]),
		"--format",
		"json",
	];
}

/**
 * The `--request` payload for several edits to one file.
 *
 * No per-edit `sha256`: the applet re-reads the file after each edit, so the
 * original version would fail on edit 2. Each edit is still validated against the
 * file as it stands (that is what stops one replacement chaining into the next),
 * and the caller's hash is checked by `contentVersion()` before the batch runs.
 */
export function replaceRequestBody(path: string, edits: ReplaceEdit[]): string {
	return JSON.stringify({
		edits: edits.map((edit) => ({
			path,
			old: edit.old,
			new: edit.new,
			expect: edit.all === true ? -1 : (edit.expect ?? 1),
			...(edit.regex === true ? { regex: true } : {}),
		})),
	});
}

/**
 * Transactional single-file `--request` payload: validates `sha256` and every edit under
 * one `flock`, rolling back completely if any edit fails.
 */
export function replaceAtomicRequestBody(path: string, edits: ReplaceEdit[], sha256?: string): string {
	return JSON.stringify({
		path,
		atomic: true,
		...(sha256 ? { sha256 } : {}),
		edits: edits.map((edit) => ({
			old: edit.old,
			new: edit.new,
			expect: edit.all === true ? -1 : (edit.expect ?? 1),
			...(edit.regex === true ? { regex: true } : {}),
		})),
	});
}

/**
 * Multi-file preflight-all-then-commit `--request` payload (0.8.2+): validates every file's
 * `sha256` and edits before committing any write.
 */
export function replaceFilesRequestBody(files: ReplaceFileBatch[]): string {
	return JSON.stringify({
		files: files.map((file) => ({
			path: file.path,
			...(file.sha256 ? { sha256: file.sha256 } : {}),
			edits: file.edits.map((edit) => ({
				old: edit.old,
				new: edit.new,
				expect: edit.all === true ? -1 : (edit.expect ?? 1),
				...(edit.regex === true ? { regex: true } : {}),
			})),
		})),
	});
}

export function writefileArgs(params: {
	path: string;
	must_not_exist?: boolean;
	sha256?: string;
	mkdir?: boolean;
	mode?: string;
	dry_run?: boolean;
	follow?: boolean;
}): string[] {
	return [
		params.path,
		"--from",
		"-",
		...args([
			["--must-not-exist", params.must_not_exist === true],
			["--sha256", params.sha256],
			["--mkdir", params.mkdir === true],
			["--mode", params.mode],
			["--dry-run", params.dry_run === true],
			["--follow", params.follow === true],
		]),
		"--format",
		"json",
	];
}

export function replaceRequestArgs(params: {
	requestPath: string;
	dry_run?: boolean;
	follow?: boolean;
	max_diff_bytes?: number;
}): string[] {
	return [
		...args([
			["--request", params.requestPath],
			["--dry-run", params.dry_run === true],
			["--follow", params.follow === true],
			["--max-diff-bytes", params.max_diff_bytes],
		]),
		"--format",
		"json",
	];
}

/**
 * Write a request file the applet can read, with 0600 from the start.
 *
 * The edits can contain source code from a private repository, so the file is not
 * world-readable even for the second it exists.
 */
export function writeRequestFile(content: string, dir: string = tmpdir()): { path: string; cleanup: () => void } {
	const holder = mkdtempSync(join(dir, "pi-managed-tools-"));
	chmodSync(holder, 0o700);
	const path = join(holder, "request.json");
	writeFileSync(path, content, { mode: 0o600 });
	return { path, cleanup: () => rmSync(holder, { recursive: true, force: true }) };
}

/** Current content version of a file, as `peek` reports it, or undefined when unreadable. */
export async function contentVersion(options: {
	binDir: string;
	path: string;
	signal?: AbortSignal;
}): Promise<{ version?: string; error?: string }> {
	const result = await runAppletJson<PeekPayload>({
		binDir: options.binDir,
		applet: "peek",
		args: [options.path, "--lines", "1:1", "--max-bytes", "1", "--format", "json"],
		signal: options.signal,
		timeoutMs: 30_000,
	});
	if (result.error) return { error: result.error };
	const first = result.json?.results?.[0];
	if (!first) return { error: result.json?.error?.message ?? result.parseError ?? "peek returned no result" };
	if (first.status !== "ok") return { error: `${first.code ?? "FAILED"}: ${first.message ?? "unreadable"}` };
	return { version: first.version };
}

export function runArgs(params: {
	argv?: string[];
	shell?: string;
	cwd?: string;
	timeout_s?: number;
	/** Silence watchdog in seconds, emitted with any deadline. */
	idle_s?: number;
	max_bytes?: number;
	/**
	 * `-x`: report the files the command created, changed or removed under its cwd.
	 * JSON output only in this build (`text` mode prints no effects section), and the run
	 * tool always asks for JSON, so this is the switch that makes them visible at all.
	 */
	effects?: boolean;
	/** Defaults to the split pty, so a tool run has the same honest timing as bash. */
	pty?: "split" | "merged" | "raw" | "off";
	/** Atomically write run/dir/pgid once started (build with `run-ready`). */
	ready_file?: string;
	/** Write artifacts directly into this directory instead of allocating R<n>. */
	run_dir?: string;
	/** Redirect child stdin to /dev/null even under --pty. */
	no_stdin?: boolean;
	/** 0600 control socket path (build with `run-ctl`). */
	ctl?: string;
}): string[] {
	const pty = params.pty ?? "split";
	return [
		...args([
			["--timeout", params.timeout_s],
			["-W", params.idle_s !== undefined && params.idle_s > 0 ? params.idle_s : undefined],
			["--max-bytes", params.max_bytes],
			["--cwd", params.cwd],
			["--shell", params.shell !== undefined],
			["-x", params.effects === true],
			["--ready-file", params.ready_file],
			["--run-dir", params.run_dir],
			["--no-stdin", params.no_stdin === true],
			["--ctl", params.ctl],
		]),
		// Same terminal as the bash wrapper: stdout line-buffers, stderr keeps its pipe.
		// Without this a tool run reports one timestamp for a buffered program.
		...(pty === "off" ? [] : [pty === "merged" ? "--pty" : pty === "raw" ? "--pty-raw" : "--pty-split"]),
		// Keep the timeline artifact too: it is the only thing that answers "in what order",
		// and `log RUN --stream timeline` needs a run that recorded one.
		"--timestamps",
		"--format",
		"json",
		"--",
		...(params.shell !== undefined ? [params.shell] : (params.argv ?? [])),
	];
}

export function logArgs(params: {
	run_id: string;
	lines?: string;
	match?: string;
	context?: number;
	stream?: string;
	meta?: boolean;
	max_bytes?: number;
	follow?: boolean;
	from_byte?: number;
	wait_for?: string;
	timeout_s?: number;
}): string[] {
	return [
		params.run_id,
		...args([
			["--lines", params.lines],
			["--match", params.match],
			["--context", params.context],
			["--stream", params.stream],
			["--meta", params.meta === true],
			["--max-bytes", params.max_bytes],
			["--follow", params.follow === true],
			["--from-byte", params.from_byte],
			["--wait-for", params.wait_for],
			["--timeout", params.timeout_s],
		]),
		"--format",
		"json",
	];
}

/**
 * Why a spawned applet produced nothing usable, or undefined when it ran.
 *
 * Kept separate from the exit status: `run` exits with the child's status, so a
 * failing test suite and a broken wrapper can share a nonzero code and only these
 * fields tell them apart.
 */
export function describeAppletFailure(result: AppletResult<unknown>): string | undefined {
	if (result.error) return `busybox: ${result.error}`;
	if (result.cancelled) return "cancelled: the applet was stopped and cleaned up its children";
	if (result.timedOut) return "timed out: this wrapper's backstop deadline fired";
	if (!result.json && result.parseError) return `unexpected output from busybox: ${result.parseError}`;
	return undefined;
}

/**
 * Recover a `run` payload whose view string broke the JSON.
 *
 * The upstream build emits the head and tail of a truncated view as two adjacent
 * quoted strings (`"head""tail"`) in JSON mode, which no parser accepts. The scalar
 * metadata is printed before that and is intact, and the capture is complete, so the
 * fields are recovered from the raw text and the view is left to `log` — re-running
 * the command to get a parseable view would repeat its side effects.
 */
export function salvageRunPayload(text: string): RunPayload | undefined {
	const num = (key: string) => {
		const match = text.match(new RegExp(`"${key}":(-?\\d+)`));
		return match ? Number(match[1]) : undefined;
	};
	const bool = (key: string) => {
		const match = text.match(new RegExp(`"${key}":(true|false)`));
		return match ? match[1] === "true" : undefined;
	};
	const str = (key: string) => text.match(new RegExp(`"${key}":"([^"\\\\]*)"`))?.[1];
	const run = str("run");
	if (!run) return undefined;
	return {
		schema: 1,
		run,
		dir: str("dir"),
		exit_code: num("exit_code"),
		timed_out: bool("timed_out"),
		cancelled: bool("cancelled"),
		capture_complete: bool("capture_complete"),
		duration_ms: num("duration_ms"),
		stdout_bytes: num("stdout_bytes"),
		stderr_bytes: num("stderr_bytes"),
		view_truncated: bool("view_truncated"),
		view_unparsable: true,
	};
}

/**
 * Match a caller-supplied version against the file's current one.
 *
 * `peek` prints a shortened version for the line the model reads, so the natural
 * thing to copy back is a 12-character prefix; the applet's `--sha256` is an exact
 * comparison. A prefix is therefore resolved here, against the current contents, and
 * the full value is what the applet checks under its lock. A prefix that does not
 * match the current file is stale, exactly as a wrong full hash is.
 */
export function resolveVersion(
	given: string | undefined,
	current: string | undefined,
): { ok: true; full?: string } | { ok: false; current?: string } {
	if (!given) return { ok: true };
	const wanted = given.replace(/^sha256:/, "").trim().toLowerCase();
	const have = current?.replace(/^sha256:/, "").toLowerCase();
	if (!have) return { ok: false, current };
	if (!/^[0-9a-f]{4,64}$/.test(wanted)) return { ok: false, current };
	if (!have.startsWith(wanted)) return { ok: false, current };
	return { ok: true, full: have };
}

/**
 * Delete old `busybox-run` directories, keeping the newest `keep`.
 *
 * `run --prune N` cannot be relied on here: the wrapper always asks for
 * `--timestamps`, and in this build `--prune` is silently ignored when the timeline is
 * on (measured: 30 runs with `-q --prune 5` leave 5 directories, the same 30 with `-t
 * --prune 5` leave 30). Every wrapped bash call writes one, so without a sweep a session
 * leaves hundreds behind.
 *
 * Only directories whose name matches `R<number>` are ever removed, and symlinks are
 * skipped: the artifact root is under $TMPDIR, which anything could write to.
 */
export function sweepRunArtifacts(options: { root?: string; keep?: number; minAgeMs?: number; now?: number } = {}): { scanned: number; removed: number } {
	const root = options.root ?? join(process.env.TMPDIR ?? tmpdir(), "busybox-run");
	const keep = options.keep ?? 20;
	// The root is shared by every session on the machine: a run beyond the newest `keep`
	// is removed only once it is also this old, so one busy session cannot delete the
	// capture another has just been pointed at.
	const minAgeMs = options.minAgeMs ?? 0;
	const now = options.now ?? Date.now();
	if (!existsSync(root)) return { scanned: 0, removed: 0 };

	const runs: Array<{ path: string; mtimeMs: number }> = [];
	let scanned = 0;
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		scanned++;
		if (!entry.isDirectory() || !/^R\d+$/.test(entry.name)) continue;
		const path = join(root, entry.name);
		try {
			runs.push({ path, mtimeMs: statSync(path).mtimeMs });
		} catch {
			// A directory that vanished mid-scan is already gone.
		}
	}

	runs.sort((a, b) => b.mtimeMs - a.mtimeMs);
	let removed = 0;
	for (const stale of runs.slice(keep)) {
		if (minAgeMs > 0 && now - stale.mtimeMs < minAgeMs) continue;
		try {
			rmSync(stale.path, { recursive: true, force: true });
			removed++;
		} catch {
			// Best effort: a run the user is currently reading stays.
		}
	}
	return { scanned, removed };
}

/**
 * Opportunistic cleanup of orphaned `pi-job-*` and `pi-time-live-*` temp directories left
 * behind by crashed or SIGKILLed sessions (older than `minAgeMs`, default 24 h).
 * Only plain directories matching those exact prefixes are ever touched; symlinks are skipped.
 */
export function sweepStaleTempDirs(options: { root?: string; minAgeMs?: number; now?: number } = {}): { scanned: number; removed: number } {
	const root = options.root ?? tmpdir();
	const minAgeMs = options.minAgeMs ?? 24 * 60 * 60 * 1000;
	const now = options.now ?? Date.now();
	if (!existsSync(root)) return { scanned: 0, removed: 0 };

	let scanned = 0;
	let removed = 0;
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return { scanned: 0, removed: 0 };
	}
	for (const entry of entries) {
		scanned++;
		if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
		if (!/^(?:pi-job-|pi-time-live-)/.test(entry.name)) continue;
		const fullPath = join(root, entry.name);
		try {
			const mtime = statSync(fullPath).mtimeMs;
			if (now - mtime < minAgeMs) continue;
			rmSync(fullPath, { recursive: true, force: true });
			removed++;
		} catch {
			// Best effort: skip directories currently in use or gone.
		}
	}
	return { scanned, removed };
}
