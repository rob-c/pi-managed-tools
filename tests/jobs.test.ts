/**
 * Background jobs: the `busybox_job` tool.
 *
 * The pure parts — the unread buffer, the labelled view and its byte budget, the literal
 * watch, the meta parser, the sentences, the refusals — are tested without any binary.
 * The rest runs against the real packaged binary when it is installed, because what a job
 * relies on (capture files that grow live, a `meta` that is only a placeholder until the
 * run ends, `run` stopping the process group itself) is the binary's behaviour. Every
 * command carries a unique no-op marker, so `pgrep -f` can prove nothing was left running.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_VIEW_BYTES,
	describeAge,
	describeEnding,
	describeWaitOutcome,
	formatOutput,
	headline,
	JOB_LIMIT,
	STOP_GRACE_MS,
	JOB_TOOL_DESCRIPTION,
	JOB_TOOL_GUIDELINES,
	jobArgs,
	limitRefusal,
	mergeRefusal,
	parseMeta,
	registerJobTool,
	renderView,
	runningJobCount,
	type Segment,
	STDERR_LABEL,
	stopAllJobs,
	toLines,
	UnreadOutput,
	watchLiteral,
} from "../src/jobs.ts";

interface Outcome {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown> | undefined;
	isError?: boolean;
}

interface JobParams {
	action: "start" | "status" | "stop" | "list";
	shell?: string;
	cwd?: string;
	job?: string;
	wait_for?: string;
	wait_s?: number;
	max_runtime_s?: number;
	max_bytes?: number;
}

interface JobTool {
	name: string;
	description: string;
	promptGuidelines: string[];
	execute(toolCallId: string, params: JobParams, signal?: AbortSignal): Promise<Outcome>;
}

/** The tool as pi would hold it, taken from a `pi` that only records what is registered. */
function loadTool(binDir: string): JobTool {
	let tool: JobTool | undefined;
	const pi = { registerTool: (registered: JobTool) => (tool = registered) };
	registerJobTool(pi as unknown as ExtensionAPI, binDir);
	assert.ok(tool, "registerJobTool registered nothing");
	return tool;
}

const textOf = (outcome: Outcome) => outcome.content[0]?.text ?? "";
/** The job's own output in a result: what stands between the two marker lines, without the command in the headline. */
const outputOf = (outcome: Outcome) => /^--- new output [^\n]*\n(?:\[[^\n]*\]\n)?([\s\S]*)\n--- end of new output ---$/m.exec(textOf(outcome))?.[1] ?? "";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const out = (text: string): Segment => ({ stream: "out", text });
const err = (text: string): Segment => ({ stream: "err", text });

/** A meta as `run` writes it once the run has ended. */
const meta = (fields: Record<string, string | number>) =>
	Object.entries({ cmd: "/bin/bash -c true", cwd: "/tmp", duration_ms: 1200, exit_code: 0, signal: 0, timed_out: 0, cancelled: 0, pgid: 4242, ...fields })
		.map(([key, value]) => `${key}=${value}`)
		.join("\n") + "\n";

describe("the unread output", () => {
	test("pieces of one stream are joined, and taking them starts over", () => {
		const unread = new UnreadOutput();
		unread.push("out", "listen");
		unread.push("out", "ing on :3000\n");
		unread.push("err", "warn\n");
		unread.push("out", "");
		unread.push("out", "next\n");
		assert.deepEqual(unread.peek(), [out("listening on :3000\n"), err("warn\n"), out("next\n")]);
		assert.deepEqual(unread.take(), { segments: [out("listening on :3000\n"), err("warn\n"), out("next\n")], droppedBytes: 0 });
		assert.deepEqual(unread.take(), { segments: [], droppedBytes: 0 });
	});

	test("past the limit the oldest bytes go, and are counted", () => {
		const unread = new UnreadOutput(10);
		unread.push("out", "0123456789");
		unread.push("err", "abcd");
		unread.push("out", "é!");
		const taken = unread.take();
		const kept = taken.segments.map((segment) => segment.text).join("");
		assert.equal(kept, "789abcdé!");
		assert.equal(Buffer.byteLength(kept), 10);
		assert.equal(taken.droppedBytes, 7);
		// A whole old segment can go at once.
		unread.push("out", "aaaa");
		unread.push("err", "bbbbbbbbbbbb");
		assert.deepEqual(unread.take(), { segments: [err("bbbbbbbbbb")], droppedBytes: 6 });
	});
});

describe("the view", () => {
	test("stderr lines are labelled and stdout lines are bare", () => {
		const view = renderView([out("one\ntwo\n"), err("boom\nbang\n"), out("three\n")]);
		assert.equal(view.text, `one\ntwo\n${STDERR_LABEL}boom\n${STDERR_LABEL}bang\nthree`);
		assert.equal(STDERR_LABEL, "err| ");
		assert.equal(view.lines, 5);
		assert.equal(view.shownBytes, 24);
		assert.equal(view.droppedBytes, 0);
	});

	test("a line never carries two streams: an unfinished one ends where the other stream starts", () => {
		const lines = toLines([out("Proceed? [y/N] "), err("warning: no tty\n"), out("yes\n")]);
		assert.deepEqual(
			lines.map((line) => [line.stream, line.text]),
			[
				["out", "Proceed? [y/N] "],
				["err", "warning: no tty"],
				["out", "yes"],
			],
		);
		// The bytes are the job's own: 15 without a newline, 16 and 4 with one.
		assert.deepEqual(lines.map((line) => line.rawBytes), [15, 16, 4]);
	});

	test("an unterminated last line is shown, and an empty line is a line", () => {
		assert.equal(renderView([out("a\n\nPassword: ")]).text, "a\n\nPassword: ");
		assert.equal(renderView([out("a\n\nPassword: ")]).lines, 3);
		assert.deepEqual(toLines([out("a\n")]).map((line) => line.text), ["a"]);
		assert.deepEqual(renderView([]), { text: "", lines: 0, shownBytes: 0, droppedBytes: 0 });
	});

	test("over budget the end is kept, and the bytes left out are counted exactly", () => {
		const segments = [out(Array.from({ length: 100 }, (_, index) => `line ${index}\n`).join("")), err("last words\n")];
		const total = Buffer.byteLength(segments[0]?.text ?? "") + 11;
		const view = renderView(segments, 60);
		assert.ok(Buffer.byteLength(view.text) <= 60, `${Buffer.byteLength(view.text)} bytes`);
		assert.ok(view.text.endsWith(`line 99\n${STDERR_LABEL}last words`));
		assert.ok(!view.text.includes("line 0\n"));
		// Whole lines only: the first one shown is not a fragment.
		assert.match(view.text, /^line \d+\n/);
		assert.equal(view.shownBytes + view.droppedBytes, total);
		assert.ok(view.droppedBytes > 0);
		assert.equal(renderView(segments, DEFAULT_VIEW_BYTES).droppedBytes, 0);
	});

	test("one line longer than the budget is cut at its start, on a character boundary", () => {
		const view = renderView([err(`${"é".repeat(200)}END\n`)], 50);
		assert.ok(Buffer.byteLength(view.text) <= 50);
		assert.match(view.text, /^err\| …é+END$/);
		assert.ok(!view.text.includes("�"));
		assert.equal(view.shownBytes + view.droppedBytes, 404);
		assert.equal(view.lines, 1);
	});

	test("the result says how to tell the streams apart once, and never claims output that did not arrive", () => {
		assert.equal(formatOutput({ view: renderView([]), maxBytes: 6000, since: "since the last call" }), "no new output since the last call.");
		const shown = formatOutput({ view: renderView([out("up\n"), err("warn\n")]), maxBytes: 6000, since: "since the last call" });
		assert.match(shown, /^--- new output since the last call: 2 lines, 8 bytes \(stdout lines are bare, stderr lines start with `err\| `;/);
		assert.equal(shown.split("stderr lines start with").length, 2);
		assert.match(shown, /\nup\nerr\| warn\n--- end of new output ---$/);
		assert.ok(!shown.includes("not shown"));
	});

	test("a cut view says how many bytes are missing and where they still are", () => {
		const view = renderView([out("x".repeat(500) + "\ntail\n")], 200);
		const shown = formatOutput({ view, maxBytes: 200, since: "so far", captureNote: "The whole capture is in /tmp/j/R1/stdout." });
		assert.match(shown, /\[501 earlier bytes are not shown: only the end fits max_bytes=200\. The whole capture is in \/tmp\/j\/R1\/stdout\.\]/);
		assert.match(shown, /\ntail\n--- end of new output ---$/);
	});
});

describe("waiting for a literal", () => {
	test("a match split across reads is found, however it is split", () => {
		const literal = "listening on";
		for (let cut = 1; cut < literal.length; cut++) {
			const watch = watchLiteral(literal);
			assert.equal(watch.feed("out", `server ${literal.slice(0, cut)}`), false, `first half, cut at ${cut}`);
			assert.equal(watch.feed("out", `${literal.slice(cut)} :3000\n`), true, `second half, cut at ${cut}`);
			assert.equal(watch.seen, true);
		}
		const byByte = watchLiteral("ready");
		const seen = [..."not yet... ready\n"].map((char) => byByte.feed("out", char));
		assert.equal(seen.indexOf(true), "not yet... ready".length - 1);
		// Once seen, it stays seen.
		assert.equal(byByte.feed("out", "anything"), true);
	});

	test("the other stream arriving in between does not break a match, and never completes one", () => {
		const across = watchLiteral("ready");
		across.feed("out", "rea");
		across.feed("err", "warning\n");
		assert.equal(across.feed("out", "dy\n"), true);
		const mixed = watchLiteral("ready");
		mixed.feed("out", "rea");
		assert.equal(mixed.feed("err", "dy\n"), false);
		assert.equal(mixed.seen, false);
	});

	test("it is literal: no pattern, one character is enough, and nothing matches nothing", () => {
		assert.equal(watchLiteral("a.c").feed("out", "abc"), false);
		assert.equal(watchLiteral("a.c").feed("out", "xa.cx"), true);
		const one = watchLiteral("$");
		assert.equal(one.feed("err", "abc"), false);
		assert.equal(one.feed("err", "cost: $5"), true);
		assert.equal(watchLiteral("").feed("out", "anything"), false);
	});

	test("a line that straddles the previous result is matched, and needs one new character", () => {
		// `start` returned "listen"; "ing on :3000" arrives later.
		const straddling = watchLiteral("listening on", { out: "…\nlisten" });
		assert.equal(straddling.feed("out", "ing on :3000\n"), true);
		// What was already returned is not matched again by itself.
		const stale = watchLiteral("ready", { out: "server ready" });
		assert.equal(stale.seen, false);
		assert.equal(stale.feed("out", "\nnext line\n"), false);
		// The seed is per stream: stdout's tail does not complete a match on stderr.
		const other = watchLiteral("listening on", { out: "listen" });
		assert.equal(other.feed("err", "ing on :3000\n"), false);
		// A one-character literal keeps nothing.
		assert.equal(watchLiteral("$", { out: "$" }).feed("out", "x"), false);
	});

	test("the result says which of the four things happened", () => {
		const options = { literal: "listening on", waitS: 5 };
		assert.equal(describeWaitOutcome({ kind: "matched", ms: 1234 }, options), "wait_for: `listening on` appeared after 1.2s.");
		assert.equal(describeWaitOutcome({ kind: "elapsed", ms: 5000 }, options), "wait_for: `listening on` not seen after 5s; the job is still running.");
		assert.equal(describeWaitOutcome({ kind: "exited", ms: 300 }, options), "wait_for: `listening on` not seen: the job exited before it appeared.");
		assert.equal(
			describeWaitOutcome({ kind: "cancelled", ms: 2100 }, options),
			"wait_for: `listening on` not seen: this call was cancelled after 2.1s; the job is still running.",
		);
		// No wait asked for is said too: "not seen" would read as "waited and it never came".
		assert.match(describeWaitOutcome({ kind: "elapsed", ms: 0 }, { literal: "x", waitS: 0 }) ?? "", /is not in the new output, and this call did not wait \(wait_s=0\)/);
	});

	test("without a literal only a wait that ran out, or was cancelled, is worth a line", () => {
		assert.equal(describeWaitOutcome({ kind: "elapsed", ms: 5000 }, { waitS: 5 }), "waited 5s; the job is still running.");
		assert.equal(describeWaitOutcome({ kind: "elapsed", ms: 0 }, { waitS: 0 }), undefined);
		assert.equal(describeWaitOutcome({ kind: "exited", ms: 10 }, { waitS: 5 }), undefined);
		assert.match(describeWaitOutcome({ kind: "cancelled", ms: 900 }, { waitS: 5 }) ?? "", /cancelled after 0\.9s; the job is still running/);
	});
});

describe("the run's meta", () => {
	test("the placeholder a running job has is not a result", () => {
		const running = parseMeta(meta({ duration_ms: 0, pgid: 0 }));
		assert.equal(running?.isFinal, false);
		// Its exit_code=0 is there, which is exactly why isFinal has to be asked first.
		assert.equal(running?.exitCode, 0);
	});

	test("an ended run's fields are read", () => {
		assert.deepEqual(parseMeta(meta({ exit_code: 7, duration_ms: 1833 })), {
			exitCode: 7,
			signal: 0,
			timedOut: false,
			cancelled: false,
			durationMs: 1833,
			isFinal: true,
		});
		const limit = parseMeta(meta({ exit_code: -1, signal: 15, timed_out: 1 }));
		assert.equal(limit?.timedOut, true);
		assert.equal(limit?.exitCode, -1);
		assert.equal(limit?.signal, 15);
		assert.equal(parseMeta(meta({ cancelled: 1 }))?.cancelled, true);
	});

	test("a line of a multi-line command cannot pass for a field", () => {
		// Measured: `run` writes the command verbatim after cmd=, newlines and all.
		const spoofed = "cmd=/bin/bash -c echo hi\nexit_code=77\ntimed_out=1\npgid=1\ncwd=/tmp\nduration_ms=9\nexit_code=0\nsignal=0\ntimed_out=0\ncancelled=0\npgid=0\n";
		assert.deepEqual(parseMeta(spoofed), { exitCode: 0, signal: 0, timedOut: false, cancelled: false, durationMs: 9, isFinal: false });
	});

	test("nothing readable is nothing, not a success", () => {
		assert.equal(parseMeta(""), undefined);
		assert.equal(parseMeta("cmd=/bin/bash -c true\n"), undefined);
	});
});

describe("how a job ended", () => {
	const base = { started: true, stopRequested: false, maxRuntimeS: 3600 };

	test("its own exit code, whatever it is", () => {
		assert.deepEqual(describeEnding({ ...base, meta: parseMeta(meta({ exit_code: 0 })) }), { kind: "exited", text: "exited with code 0", exitCode: 0 });
		// The limit enforced from this module: `run` records a cancellation, or nothing if it
		// had to be killed. Either way it is the limit, and a later `stop` does not rename it.
		for (const recorded of [parseMeta(meta({ exit_code: -1, cancelled: 1 })), undefined]) {
			const ended = describeEnding({ ...base, meta: recorded, limitReached: true, wrapperSignal: recorded ? null : "SIGKILL" });
			assert.equal(ended.kind, "runtime-limit");
			assert.match(ended.text, /killed at the runtime limit \(max_runtime_s=\d+\)/);
			assert.equal(ended.note, "the limit, not a failure of the command");
		}
		assert.equal(describeEnding({ ...base, meta: parseMeta(meta({ exit_code: -1, cancelled: 1 })), limitReached: true, stopRequested: true }).kind, "stopped");
		assert.deepEqual(describeEnding({ ...base, meta: parseMeta(meta({ exit_code: 3 })) }), { kind: "exited", text: "exited with code 3", exitCode: 3 });
		assert.deepEqual(describeEnding({ ...base, meta: parseMeta(meta({ exit_code: -1, signal: 9 })) }), { kind: "signalled", text: "killed by SIGKILL" });
		assert.equal(describeEnding({ ...base, meta: parseMeta(meta({ exit_code: -1, signal: 31 })) }).text, "killed by signal 31");
	});

	test("the runtime limit is called the limit, not a failure", () => {
		const ending = describeEnding({ ...base, maxRuntimeS: 2, meta: parseMeta(meta({ exit_code: -1, signal: 15, timed_out: 1 })) });
		assert.equal(ending.kind, "runtime-limit");
		assert.equal(ending.text, "killed at the runtime limit (max_runtime_s=2)");
		assert.equal(ending.note, "the limit, not a failure of the command");
		assert.equal(ending.exitCode, undefined);
	});

	test("stopped by request, with what the command did about it", () => {
		const trapped = describeEnding({ ...base, stopRequested: true, meta: parseMeta(meta({ cancelled: 1, exit_code: 0 })) });
		assert.deepEqual(trapped, { kind: "stopped", text: "stopped", note: "the command exited with code 0", exitCode: 0 });
		const killed = describeEnding({ ...base, stopRequested: true, meta: parseMeta(meta({ cancelled: 1, exit_code: -1, signal: 9 })) });
		assert.deepEqual(killed, { kind: "stopped", text: "stopped", note: "the command was ended by SIGKILL" });
		// The same record without a stop from here: someone else signalled the wrapper.
		assert.equal(describeEnding({ ...base, meta: parseMeta(meta({ cancelled: 1, exit_code: -1, signal: 15 })) }).kind, "cancelled");
	});

	test("a wrapper that died without a record leaves the status unknown, never the placeholder's zero", () => {
		const placeholder = parseMeta(meta({ duration_ms: 0, pgid: 0 }));
		const lost = describeEnding({ ...base, meta: placeholder, wrapperSignal: "SIGKILL" });
		assert.equal(lost.kind, "unknown");
		assert.equal(lost.exitCode, undefined);
		assert.match(lost.note ?? "", /`busybox run` was killed by SIGKILL/);
		const stopped = describeEnding({ ...base, stopRequested: true, meta: placeholder, wrapperSignal: "SIGKILL" });
		assert.equal(stopped.kind, "stopped");
		assert.match(stopped.note ?? "", /exit status is unknown/);
		assert.equal(describeEnding({ ...base, meta: undefined }).kind, "unknown");
		const withCode = describeEnding({ ...base, meta: undefined, wrapperCode: 0 });
		assert.equal(withCode.kind, "unknown");
		assert.match(withCode.note ?? "", /exited with code 0 without recording a final result/);
	});

	test("a command that never ran is not a job that failed", () => {
		const never = describeEnding({ ...base, started: false, wrapperCode: 1 });
		assert.equal(never.kind, "not-started");
		assert.match(never.note ?? "", /exited with code 1 before running the command/);
		assert.deepEqual(describeEnding({ ...base, started: false, spawnError: "spawn EACCES" }), { kind: "not-started", text: "could not be started", note: "spawn EACCES" });
	});

	test("one line per job: id, state, age, command", () => {
		const job = { id: "J3", command: "npm run dev\n  -- --port 3000", startedAt: 1_000 };
		assert.equal(headline(job, 13_300), "J3 running for 12s — npm run dev -- --port 3000");
		assert.equal(headline({ ...job, endedAt: 4_200, ending: { kind: "exited", text: "exited with code 1", exitCode: 1 } }), "J3 exited with code 1 after 3.2s — npm run dev -- --port 3000");
		assert.equal(
			headline({ ...job, endedAt: 3_000, ending: describeEnding({ ...base, maxRuntimeS: 2, meta: parseMeta(meta({ timed_out: 1, exit_code: -1 })) }) }),
			"J3 killed at the runtime limit (max_runtime_s=2) after 2.0s (the limit, not a failure of the command) — npm run dev -- --port 3000",
		);
		assert.equal(headline({ ...job, command: "x".repeat(300) }, 2_000).length, "J3 running for 1.0s — ".length + 120);
		assert.equal(describeAge(950), "0.9s");
		assert.equal(describeAge(59_400), "59s");
		assert.equal(describeAge(125_000), "2m 05s");
		assert.equal(describeAge(3_720_000), "1h 02m");
	});
});

describe("starting, and refusing to", () => {
	let empty: string;

	before(() => {
		empty = mkdtempSync(join(tmpdir(), "pi-jobs-test-"));
	});

	after(() => {
		rmSync(empty, { recursive: true, force: true });
	});

	test("the argv is a timestamped split-pty run in a private root, with the deadline", () => {
		assert.deepEqual(jobArgs({ root: "/tmp/pi-job-x", shell: "npm run dev", maxRuntimeS: 3600 }), [
			"run",
			"--timestamps",
			"--stamp-ns",
			"--pty-split",
			"--dir",
			"/tmp/pi-job-x",
			// `run`'s own deadline is a backstop, later than the limit this module enforces.
			"--timeout",
			"3615",
			// Stated, so the module knows the number past which a stream is no longer captured.
			"--capture-limit",
			"67108864",
			"--",
			"/bin/bash",
			"-c",
			// stdin from /dev/null: under the split pty only the first read would be at end-of-file.
			"exec </dev/null; npm run dev",
		]);
		const withCwd = jobArgs({ root: "/r", shell: "ls", cwd: "/work dir", maxRuntimeS: 60 });
		assert.deepEqual(withCwd.slice(withCwd.indexOf("--timeout"), withCwd.indexOf("--")), ["--timeout", "75", "--capture-limit", "67108864", "--cwd", "/work dir"]);
	});

	test("a ninth job is refused, and the refusal names list and stop", () => {
		assert.equal(JOB_LIMIT, 8);
		for (let running = 0; running < JOB_LIMIT; running++) assert.equal(limitRefusal(running), undefined);
		const refusal = limitRefusal(JOB_LIMIT) ?? "";
		assert.match(refusal, /^Not started: 8 jobs are already running and the limit is 8\./);
		assert.match(refusal, /\{"action":"list"\}/);
		assert.match(refusal, /\{"action":"stop","job":"<id>"\}/);
		assert.equal(limitRefusal(2, 2) !== undefined, true);
	});

	test("the job path uses the same verdict as bash, search exemption included", () => {
		// A merge the job then pipes onward is a search, not a view: it must run, exactly as
		// the identical bash call does (measured: 7 refusals of `… 2>&1 | tail -40` in 24 h).
		assert.equal(mergeRefusal("make 2>&1 | tail -5"), undefined);
		assert.equal(mergeRefusal("pytest -q 2>&1 | grep -E 'passed|failed'"), undefined);
		// The bare reflex is still refused, and so is a pi tool name typed as a command.
		assert.match(mergeRefusal("make 2>&1")?.text ?? "", /merges stderr into stdout/);
		assert.match(mergeRefusal("busybox_job action=list")?.text ?? "", /is a \*\*pi tool\*\*/);
	});

	test("a stream merge at the tail is refused like a bash call's, unless declared or the guard is off", () => {
		const refusal = mergeRefusal("npm run dev 2>&1", {});
		assert.equal(refusal?.label, "2>&1");
		assert.match(refusal?.text ?? "", /^Blocked before running: `2>&1` at the command's tail/);
		assert.equal(mergeRefusal("make watch |& tee build.log", {})?.label, "|&");
		assert.equal(mergeRefusal("npm run dev", {}), undefined);
		assert.equal(mergeRefusal("npm run dev 2>&1 # pitime-safe", {}), undefined);
		assert.equal(mergeRefusal("npm run dev 2>&1", { PI_MANAGED_TOOLS_GUARD: "off" }), undefined);
	});

	test("the tool refuses the merge before anything is started, binary or not", async () => {
		const tool = loadTool(empty);
		const saved = process.env.PI_MANAGED_TOOLS_GUARD;
		delete process.env.PI_MANAGED_TOOLS_GUARD;
		try {
			const refused = await tool.execute("t", { action: "start", shell: "python -m http.server 2>&1" });
			assert.equal(refused.isError, true);
			assert.match(textOf(refused), /^Blocked before running: `2>&1`/);
			assert.deepEqual(refused.details, { blocked: "2>&1" });
			assert.equal(runningJobCount(), 0);
		} finally {
			if (saved !== undefined) process.env.PI_MANAGED_TOOLS_GUARD = saved;
		}
	});

	test("without the binary the answer is how to get it", async () => {
		const tool = loadTool(empty);
		const missing = await tool.execute("t", { action: "start", shell: "sleep 30" });
		assert.equal(missing.isError, true);
		assert.match(textOf(missing), /busybox is not installed at .*busybox.* run managed_tools with action 'update'/);
		assert.equal(runningJobCount(), 0);
	});

	test("a wrapper that never runs the command is the tool's failure, and leaves nothing", async () => {
		// A stand-in that is executable and exits at once, as `run` does when it cannot start.
		const fakeBin = join(empty, "bin");
		mkdirSync(fakeBin);
		writeFileSync(join(fakeBin, "busybox"), "#!/bin/sh\nexit 1\n");
		chmodSync(join(fakeBin, "busybox"), 0o755);
		const savedTmp = process.env.TMPDIR;
		process.env.TMPDIR = empty;
		try {
			const failed = await loadTool(fakeBin).execute("t", { action: "start", shell: "sleep 30" });
			assert.equal(failed.isError, true);
			assert.match(textOf(failed), /^J\d+ could not be started \(`busybox run` exited with code 1 before running the command\) — sleep 30\nno new output so far\.$/);
			assert.equal(failed.details?.ending, "not-started");
			assert.equal(runningJobCount(), 0);
			assert.deepEqual(readdirSync(empty).filter((name) => name.startsWith("pi-job-")), []);
		} finally {
			if (savedTmp === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = savedTmp;
			stopAllJobs();
		}
	});

	test("what is missing from a call is said, with the jobs that exist", async () => {
		const tool = loadTool(empty);
		assert.match(textOf(await tool.execute("t", { action: "start" })), /start needs 'shell'/);
		const noId = await tool.execute("t", { action: "status" });
		assert.equal(noId.isError, true);
		assert.match(textOf(noId), /needs 'job'.*there are no jobs.*\{action:"list"\}/);
		assert.match(textOf(await tool.execute("t", { action: "stop", job: "J99" })), /^no job J99; there are no jobs/);
		assert.match(textOf(await tool.execute("t", { action: "start", shell: "true", wait_for: "" })), /wait_for is empty/);
		const listed = await tool.execute("t", { action: "list" });
		assert.equal(listed.isError, undefined);
		assert.match(textOf(listed), /^no jobs\./);
	});

	test("the description says when to use it, when not to, and to stop", () => {
		const tool = loadTool(empty);
		assert.equal(tool.name, "busybox_job");
		assert.equal(tool.description, JOB_TOOL_DESCRIPTION);
		assert.match(tool.description, /outlives this call/);
		assert.match(tool.description, /finishes on its own belongs in a normal bash call/);
		assert.match(tool.description, /stderr lines start with `err\| `/);
		const guidelines = JOB_TOOL_GUIDELINES.join("\n");
		assert.match(guidelines, /"wait_for":"<literal>","wait_s":30\}` instead of `sleep`/);
		assert.match(guidelines, /\{"action":"stop","job":"<id>"\}` when you are done/);
		assert.deepEqual(tool.promptGuidelines, JOB_TOOL_GUIDELINES);
	});
});

const binDir = join(homedir(), ".pi/agent/bin");
const binary = join(binDir, "busybox");

describe("against the real binary", { skip: !existsSync(binary) }, () => {
	let temp: string;
	let savedTmp: string | undefined;
	let marker: string;
	let tool: JobTool;

	/** Process ids whose command line carries this test's marker. */
	const alive = (): string[] => {
		try {
			return execFileSync("pgrep", ["-f", marker], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
		} catch {
			// pgrep exits 1 when nothing matches.
			return [];
		}
	};
	/** Nothing with the marker is running: the signals have been sent, the reaping may lag a moment. */
	const assertNothingRunning = async () => {
		for (let attempt = 0; attempt < 40 && alive().length > 0; attempt++) await sleep(50);
		assert.deepEqual(alive(), []);
	};
	const jobFolders = () => readdirSync(temp).filter((name) => name.startsWith("pi-job-"));
	const start = (shell: string, extra: Partial<JobParams> = {}, signal?: AbortSignal) =>
		tool.execute("t", { action: "start", shell: `: ${marker}; ${shell}`, ...extra }, signal);
	const idOf = (outcome: Outcome) => String(outcome.details?.job);

	before(() => {
		// The jobs make their folders under the temp directory: a private one, so "nothing
		// is left behind" can be asserted without looking at anyone else's.
		temp = mkdtempSync(join(tmpdir(), "pi-jobs-test-"));
		savedTmp = process.env.TMPDIR;
		process.env.TMPDIR = temp;
		tool = loadTool(binDir);
	});

	after(() => {
		if (savedTmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmp;
		rmSync(temp, { recursive: true, force: true });
	});

	afterEach(async () => {
		// Whatever a failed assertion left running is stopped here, and then checked.
		stopAllJobs();
		await assertNothingRunning();
		assert.deepEqual(jobFolders(), []);
	});

	test("wait_for returns the line while the job runs, status returns only what is new, stop ends it", async () => {
		marker = "PT_JOB_PROBE_" + Math.random().toString(36).slice(2, 10);
		const started = await start("echo first; echo careful >&2; sleep 0.5; echo ready; sleep 0.5; echo later; sleep 30", { wait_for: "ready", wait_s: 10 });
		const id = idOf(started);
		assert.equal(started.isError, false);
		assert.match(textOf(started), new RegExp(`^${id} running for \\d`));
		assert.match(textOf(started), /wait_for: `ready` appeared after \d+\.\ds\./);
		assert.equal(outputOf(started), "first\nerr| careful\nready");
		assert.match(textOf(started), new RegExp(`\\{"action":"stop","job":"${id}"\\} when done`));
		assert.doesNotMatch(textOf(started), /busybox_job action=status/);
		assert.equal(started.details?.state, "running");
		// It returned on the line, not at the end of the wait: "later" is half a second off.
		assert.equal(started.details?.new_bytes, 20);
		assert.ok(alive().length > 0);

		const next = await tool.execute("t", { action: "status", job: id, wait_for: "later", wait_s: 10 });
		assert.match(textOf(next), /wait_for: `later` appeared after/);
		assert.match(textOf(next), /new output since the last call: 1 line, 6 bytes/);
		assert.equal(outputOf(next), "later");

		const quiet = await tool.execute("t", { action: "status", job: id });
		assert.match(textOf(quiet), /running for .*\nno new output since the last call\.$/s);
		assert.equal(quiet.details?.new_bytes, 0);

		const listed = textOf(await tool.execute("t", { action: "list" }));
		assert.match(listed, new RegExp(`^${id} running for .* — : ${marker}; echo first`, "m"));
		assert.match(listed, /1 running \(at most 8 at once\)/);

		const stopped = await tool.execute("t", { action: "stop", job: id });
		assert.match(textOf(stopped), new RegExp(`^${id} stopped after .*\\(the command was ended by SIGTERM\\)`));
		assert.equal(stopped.details?.ending, "stopped");
		assert.equal(stopped.isError, false);
		await assertNothingRunning();
		assert.deepEqual(jobFolders(), []);
		assert.equal(runningJobCount(), 0);
	});

	test("a job that exits on its own reports its exit code, once, and its folder goes", async () => {
		marker = "PT_JOB_PROBE_" + Math.random().toString(36).slice(2, 10);
		const begun = Date.now();
		const ended = await start("echo building; echo 'error: no such target' >&2; exit 3", { wait_for: "never printed" });
		assert.ok(Date.now() - begun < 3_000, "the call returned when the job exited, not after wait_s");
		const id = idOf(ended);
		assert.match(textOf(ended), new RegExp(`^${id} exited with code 3 after `));
		assert.match(textOf(ended), /wait_for: `never printed` not seen: the job exited before it appeared\./);
		assert.equal(outputOf(ended), "building\nerr| error: no such target");
		// A failing command is the command's result, not the tool's failure.
		assert.equal(ended.isError, false);
		assert.equal(ended.details?.exit_code, 3);
		assert.equal(ended.details?.ending, "exited");
		assert.deepEqual(jobFolders(), []);

		const again = await tool.execute("t", { action: "status", job: id, wait_for: "anything", wait_s: 5 });
		assert.match(textOf(again), new RegExp(`^${id} exited with code 3 after [^\\n]*\\n\\(this ending and the job's last output were reported before\\)\\nno new output since the last call\\.$`));
		assert.match(textOf(await tool.execute("t", { action: "list" })), /0 running/);
	});

	test("the runtime limit kills the job, and is called the limit", async () => {
		marker = "PT_JOB_PROBE_" + Math.random().toString(36).slice(2, 10);
		const begun = Date.now();
		const limited = await start("echo up; sleep 30", { max_runtime_s: 2, wait_s: 15 });
		const took = Date.now() - begun;
		assert.ok(took >= 1_500 && took < 6_000, `took ${took}ms`);
		assert.match(textOf(limited), /killed at the runtime limit \(max_runtime_s=2\) after \d\.\ds \(the limit, not a failure of the command\)/);
		assert.equal(outputOf(limited), "up");
		assert.equal(limited.details?.ending, "runtime-limit");
		assert.equal(limited.details?.exit_code, undefined);
		assert.equal(limited.isError, false);
		await assertNothingRunning();
	});

	test("a wait that runs out, or is cancelled, says the job is still running", async () => {
		marker = "PT_JOB_PROBE_" + Math.random().toString(36).slice(2, 10);
		const started = await start("echo up; sleep 30", { wait_for: "never printed", wait_s: 0.4 });
		const id = idOf(started);
		assert.match(textOf(started), /wait_for: `never printed` not seen after 0\.4s; the job is still running\./);
		assert.equal(outputOf(started), "up");

		const unwaited = await tool.execute("t", { action: "status", job: id, wait_for: "never printed" });
		assert.match(textOf(unwaited), /is not in the new output, and this call did not wait \(wait_s=0\); the job is still running\./);

		const controller = new AbortController();
		setTimeout(() => controller.abort(), 200);
		const begun = Date.now();
		const cancelled = await tool.execute("t", { action: "status", job: id, wait_for: "never printed", wait_s: 30 }, controller.signal);
		assert.ok(Date.now() - begun < 2_000);
		assert.match(textOf(cancelled), /not seen: this call was cancelled after \d+\.\ds; the job is still running\./);
		assert.equal(runningJobCount(), 1);
		// Cancelling the call did not stop the job: it is still there to be stopped.
		assert.ok(alive().length > 0);
		await tool.execute("t", { action: "stop", job: id });
	});

	test("a view over budget keeps the end and names the files that hold the rest", async () => {
		marker = "PT_JOB_PROBE_" + Math.random().toString(36).slice(2, 10);
		const started = await start("seq 1 2000; echo ready; sleep 30", { wait_for: "ready", wait_s: 10, max_bytes: 300 });
		const id = idOf(started);
		const text = textOf(started);
		assert.match(text, /\[\d+ earlier bytes are not shown: only the end fits max_bytes=300\. The whole capture is in /);
		assert.match(outputOf(started), /^\d+\n(?:\d+\n)+1999\n2000\nready$/);
		assert.ok(Buffer.byteLength(outputOf(started)) <= 300);
		const file = /The whole capture is in (\S+) and/.exec(text)?.[1] ?? "";
		assert.match(readFileSync(file, "utf8"), /^1\n2\n3\n/);
		assert.equal(Number(started.details?.new_bytes) + Number(started.details?.dropped_bytes), readFileSync(file).length);
		await tool.execute("t", { action: "stop", job: id });
		assert.equal(existsSync(file), false);
	});

	test("a job that ignores SIGTERM is still stopped, and nothing of it survives", async () => {
		marker = "PT_JOB_PROBE_" + Math.random().toString(36).slice(2, 10);
		const started = await start("trap '' TERM; echo deaf; while :; do sleep 1; done", { wait_for: "deaf", wait_s: 10 });
		const begun = Date.now();
		const stopped = await tool.execute("t", { action: "stop", job: idOf(started) });
		assert.ok(Date.now() - begun < 5_000, "`run` escalated within its own grace, before the fallback");
		assert.match(textOf(stopped), /stopped after .*\(the command was ended by SIGKILL\)/);
		await assertNothingRunning();
	});

	test("a ninth job is refused, and the session's end stops them all at once", async () => {
		marker = "PT_JOB_PROBE_" + Math.random().toString(36).slice(2, 10);
		for (let index = 0; index < JOB_LIMIT; index++) {
			const started = await start("sleep 30", { wait_s: 0 });
			assert.equal(started.details?.state, "running");
		}
		assert.equal(runningJobCount(), JOB_LIMIT);
		const refused = await start("sleep 30", { wait_s: 0 });
		assert.equal(refused.isError, true);
		assert.match(textOf(refused), /^Not started: 8 jobs are already running and the limit is 8\..*\{"action":"list"\}.*\{"action":"stop","job":"<id>"\}/);
		assert.equal(jobFolders().length, JOB_LIMIT);
		// Let them get as far as running the command: the marker is what pgrep looks for.
		for (let attempt = 0; attempt < 40 && alive().length < JOB_LIMIT * 2; attempt++) await sleep(50);

		const begun = Date.now();
		assert.equal(stopAllJobs(), JOB_LIMIT);
		// The stop grace is 5 s and a loaded machine can stretch signalling; what matters is
		// that stopping is prompt relative to that grace, not that it beats a fixed 2 s.
		assert.ok(Date.now() - begun < STOP_GRACE_MS, `shutdown took ${Date.now() - begun}ms, grace ${STOP_GRACE_MS}ms`);
		assert.equal(runningJobCount(), 0);
		assert.deepEqual(jobFolders(), []);
		await assertNothingRunning();
		assert.match(textOf(await tool.execute("t", { action: "list" })), /^no jobs\./);
		assert.equal(stopAllJobs(), 0);
	});
});
