/**
 * The one-line timing digest: what the offsets mean for a run long enough to have a
 * shape.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { compactStamps, outcomeNotice, parseDurationMs, parseHeader, parseTimeline, summarizeTiming, truncationHint } from "../src/timing.ts";

/** Build timeline text the way `run --timestamps` prints it. */
function timeline(entries: Array<[number, "out" | "err", string]>): string {
	return [
		"run=R12 exit_code=0 timed_out=false cancelled=false duration_ms=8421",
		`timeline_lines=${entries.length} shown=${entries.length} truncated=false`,
		"--- timeline ---",
		...entries.map(([us, stream, text]) => `[${String(Math.floor(us / 1e6)).padStart(7)}.${String(us % 1e6).padStart(6, "0")} ${stream}] ${text}`),
	].join("\n");
}

describe("parsing", () => {
	test("reads offsets, stream and text, and ignores the wrapper's own lines", () => {
		const samples = parseTimeline(timeline([[11_354, "out", "ok 1"], [66_632, "err", "FAILED"]]));
		assert.deepEqual(samples, [
			{ us: 11_354, stream: "out", text: "ok 1" },
			{ us: 66_632, stream: "err", text: "FAILED" },
		]);
		assert.equal(parseDurationMs(timeline([])), 8421);
	});

	test("a command's own bracketed text is not a timeline", () => {
		// Not a stamp: a list, another tag, no fraction, more digits than the clock has.
		assert.deepEqual(parseTimeline("[1, 2, 3] done\n[0.1 warn] other tag\n[12 out] no fraction\n[0.1234567890 out] ten digits"), []);
	});

	test("every shape a build has printed is read, as a decimal fraction of a second", () => {
		// Padded us (to 0.5.x), zero-padded ns (0.6.0), unpadded ns (0.6.1), and the
		// shortened forms 0.6.1 prints without -n past the first second.
		const text = ["[   0.011354 out] a", "[00000.005868042 err] b", "[0.005868042 out] c", "[1.225 out] d", "[10.23 err] e"].join("\n");
		assert.deepEqual(
			parseTimeline(text).map((sample) => [sample.us, sample.stream]),
			[
				[11_354, "out"],
				[5868.042, "err"],
				[5868.042, "out"],
				[1_225_000, "out"],
				[10_230_000, "err"],
			],
		);
	});

	test("an offset is printed once per burst, and read back as the offset above", () => {
		const view = [
			"run=R9 exit_code=0 timed_out=false cancelled=false idle=false duration_ms=1300",
			"timeline_lines=5 shown=5 truncated=false",
			"--- timeline ---",
			"[0.013297000 out] one",
			"[0.013297000 out] two",
			"[0.013297000 err] warn",
			"[1.250000000 out] later",
			"[1.250000000 out] [0.5 out] the command's own bracket",
		].join("\n");
		const compact = compactStamps(view);
		assert.deepEqual(compact.split("\n").slice(3), [
			"[0.013297000 out] one",
			"[= out] two",
			// The stream tag stays on every line: only the repeated number goes.
			"[= err] warn",
			"[1.250000000 out] later",
			"[= out] [0.5 out] the command's own bracket",
		]);
		// Lossless: the same samples either way, so the digest does not change.
		assert.deepEqual(parseTimeline(compact), parseTimeline(view));
		assert.equal(summarizeTiming(parseTimeline(compact), 1300), summarizeTiming(parseTimeline(view), 1300));
		// The header and anything after the timeline are left alone, and it is idempotent.
		assert.equal(compact.split("\n")[0], view.split("\n")[0]);
		assert.equal(compactStamps(compact), compact);
		// A line that is not a timeline line ends the burst.
		assert.equal(compactStamps("[0.5 out] a\n... [timeline truncated: 2 of 9 lines shown (7 omitted); x] ...\n[0.5 out] b"), "[0.5 out] a\n... [timeline truncated: 2 of 9 lines shown (7 omitted); x] ...\n[0.5 out] b");
	});

	test("the header is read field by field, off the header line alone", () => {
		const header = parseHeader("run=R12 exit_code=3 timed_out=false cancelled=false idle=true duration_ms=2025\ntimeline_lines=6000 shown=183 truncated=true stamp=ns res_ns=41\n--- timeline ---\n[0.1 out] status: timed_out=true cancelled=true");
		assert.deepEqual(header, { runId: "R12", exitCode: 3, timedOut: false, cancelled: false, idle: true, durationMs: 2025, linesTotal: 6000, linesShown: 183, truncated: true });
		// A header from before 0.6.0 has no idle field.
		assert.equal(parseHeader("run=R1 exit_code=-1 timed_out=true cancelled=false duration_ms=9")?.idle, false);
		assert.equal(parseHeader("plain output"), undefined);
	});
});

describe("the digest", () => {
	test("says total, count, where output began, and where the silence was", () => {
		const text = timeline([
			[20_000, "out", "collecting"],
			[2_320_000, "out", "collected"],
			[8_421_000, "err", "FAILED test_a"],
		]);
		const summary = summarizeTiming(parseTimeline(text), parseDurationMs(text)) ?? "";
		assert.match(summary, /^timing: 8\.42s total/);
		assert.match(summary, /3 lines/);
		assert.match(summary, /output from 0\.02s/);
		assert.match(summary, /stderr from 8\.42s/);
		// The pause is between 2.32s and 8.42s — the interesting number.
		assert.match(summary, /pause 6\.10s \(2\.32s → 8\.42s\)/);
	});

	test("a stall after the last line is called what it is", () => {
		const text = timeline([[10_000, "out", "starting"], [1_100_000, "out", "started"]]);
		const summary = summarizeTiming(parseTimeline(text), 9_000) ?? "";
		assert.match(summary, /silent 7\.90s after the last line/);
	});

	test("a fast, quiet command gets no summary at all", () => {
		// A digest on every one-liner is noise the model pays for.
		const text = timeline([[1_000, "out", "a"], [2_000, "out", "b"]]);
		assert.equal(summarizeTiming(parseTimeline(text), 42), undefined);
		assert.equal(summarizeTiming([], 10_000), undefined);
		assert.equal(summarizeTiming(parseTimeline(timeline([[1_000, "out", "only"]])), 800), undefined);
		// One line and then five silent seconds is a shape, and is said.
		assert.equal(
			summarizeTiming(parseTimeline(timeline([[1_000, "out", "started"]])), 5_000),
			"timing: 5.00s total, 1 line, output from 0.00s, silent 5.00s after the last line (0.00s → 5.00s)",
		);
	});

	test("several pauses are counted, not just the longest", () => {
		const text = timeline([
			[10_000, "out", "a"],
			[1_100_000, "out", "b"],
			[2_200_000, "out", "c"],
			[3_300_000, "out", "d"],
		]);
		const summary = summarizeTiming(parseTimeline(text), 3_400) ?? "";
		assert.match(summary, /3 pauses over 1\.00s/);
	});
});

describe("the truncation pointer, for a view that keeps the head and the tail", () => {
	// As `run --timestamps --max-bytes 6000` printed `seq 1 6000` from busybox-static 0.6.x:
	// the first lines, a marker, the last lines.
	const view = [
		"run=R6230 exit_code=0 timed_out=false cancelled=false idle=false duration_ms=22",
		"timeline_lines=6000 shown=5 truncated=true stamp=ns res_ns=41",
		"--- timeline ---",
		"[0.013297000 out] 1",
		"[0.013297000 err] warn-early",
		"[0.013297000 out] 2",
		"... [timeline truncated: 5 of 6000 lines shown (5995 omitted); `log R6230 --stream timeline' has them] ...",
		"[0.013567625 out] 5999",
		"[0.013567625 out] 6000",
	].join("\n");

	test("names the omitted range, not the end the model already has", () => {
		const hint = truncationHint(view) ?? "";
		assert.match(hint, /^truncated: 5 of 6000 lines shown — the first 3 and the last 2\. Lines 4-5998 are omitted/);
		// The pointer goes into the gap, in a size worth reading, with the binary named.
		assert.match(hint, /busybox log R6230 --stream timeline --lines 4:43/);
		assert.match(hint, /busybox log R6230 --match STR/);
		assert.doesNotMatch(hint, /head only|read the end/);
	});

	test("says how many of the omitted lines are on stderr, when the run can be asked", () => {
		// One stderr line is in view; the run captured 13: twelve are in the gap.
		assert.match(truncationHint(view, { stderrTotal: 13 }) ?? "", /Lines 4-5998 are omitted, 12 of them on stderr \(`busybox log R6230 --stream stderr --lines 1:13` shows stderr alone\)/);
		// All of the run's stderr is in view: the gap holds none, and that is said too.
		assert.match(truncationHint(view, { stderrTotal: 1 }) ?? "", /are omitted, none of them on stderr\./);
		// Not known: the view must not read as "no errors".
		assert.match(truncationHint(view) ?? "", /are omitted, it may hold stderr lines this view does not show\./);
	});

	test("still reads the offsets after they were printed once per burst", () => {
		assert.match(truncationHint(compactStamps(view)) ?? "", /the first 3 and the last 2\. Lines 4-5998 are omitted/);
	});
});

describe("the truncation pointer", () => {
	test("names a concrete tail range and the run id", () => {
		const text = [
			"run=R663 exit_code=0 timed_out=false cancelled=false duration_ms=59",
			"timeline_lines=5000 shown=69 truncated=true",
			"--- timeline ---",
			"[   0.008583 out] line-0",
		].join("\n");
		const hint = truncationHint(text) ?? "";
		// The view keeps the head, so the useful instruction is how to read the end.
		assert.match(hint, /69 of 5000 lines shown, head only/);
		assert.match(hint, /busybox log R663 --lines 4960:5000/);
		assert.match(hint, /busybox_run run_id=R663/);
	});

	test("says nothing when the view is complete", () => {
		assert.equal(truncationHint("run=R1 exit_code=0\ntimeline_lines=3 shown=3 truncated=false"), undefined);
	});

	test("still helps when the run id is missing", () => {
		const hint = truncationHint("timeline_lines=9 shown=2 truncated=true") ?? "";
		assert.match(hint, /full capture is on disk/);
	});
});

describe("timeout and cancellation notices", () => {
	test("parses ns-stamped zero-padded lines, and keeps the old us shape", () => {
		// 0.6.0 stamps nanoseconds (`[00000.005868042 out]`); old captures re-read through
		// `busybox log` still carry the 0.5.0 us shape with leading spaces. Both must parse.
		const ns = parseTimeline("[00000.005868042 out] one\n[00000.214317583 out] two\n");
		assert.equal(ns.length, 2);
		assert.ok(Math.abs(ns[0].us - 5868.042) < 0.01, `got ${ns[0].us}`);
		assert.ok(Math.abs(ns[1].us - 214317.583) < 0.01, `got ${ns[1].us}`);
		const us = parseTimeline("[   0.011354 out] ok 1\n[   0.066632 err] FAILED test_x\n");
		assert.equal(us.length, 2);
		assert.ok(Math.abs(us[0].us - 11354) < 0.01, `got ${us[0].us}`);
		assert.equal(us[1].stream, "err");
	});

	const timedOut = [
		"run=R1448 exit_code=-1 timed_out=true cancelled=false duration_ms=120019",
		"timeline_lines=2 shown=2 truncated=false",
		"--- timeline ---",
		"[   0.010000 out] starting",
	].join("\n");

	test("a timeout says timed out, and says it is not a failure", () => {
		const notice = outcomeNotice(timedOut, 120) ?? "";
		assert.match(notice, /^TIMEOUT/);
		assert.match(notice, /not a failure of the command/);
		assert.match(notice, /120s deadline/);
		// The two statuses that mislead a reader must be explained.
		assert.match(notice, /exit_code=-1/);
		assert.match(notice, /Command exited with code 3/);
		// And the way back to the partial output, plus how to retry.
		assert.match(notice, /busybox log R1448/);
		assert.match(notice, /start it with `busybox_job`/, "the recovery names jobs, not a longer deadline");
		assert.match(notice, /Never wait with `sleep`/);
		assert.ok(!/\bfailed\b(?! of the command)/i.test(notice.replace("not a failure of the command", "")));
	});

	test("an idle kill is distinguished from both a timeout and a failure", () => {
		const header =
			"run=R99 exit_code=-1 timed_out=false cancelled=false idle=true duration_ms=2004\ntimeline_lines=0 shown=0";
		const notice = outcomeNotice(header, 120, 2) ?? "";
		assert.match(notice, /^IDLE/);
		assert.match(notice, /not a timeout/);
		assert.match(notice, /hang, not slow work/);
		// stdin is empty under pi (a read is end-of-file at once), so it is ruled out, not blamed.
		assert.match(notice, /It was not waiting on stdin/);
		assert.doesNotMatch(notice, /gets no EOF/);
		assert.match(notice, /2s silence watchdog/, "cites the idle budget that fired");
		assert.doesNotMatch(notice, /TIMEOUT/);
		// Budget honesty both ways: a 120s silence run cites 120, not the knob's number.
		const longIdle = header.replace("duration_ms=2004", "duration_ms=120019");
		assert.match(outcomeNotice(longIdle, 120, 120) ?? "", /120s silence watchdog/);
	});

	test("a cancellation is distinguished from a timeout", () => {
		const notice = outcomeNotice("run=R7 exit_code=-1 timed_out=false cancelled=true duration_ms=900") ?? "";
		assert.match(notice, /^CANCELLED/);
		assert.match(notice, /not because it failed/);
		assert.doesNotMatch(notice, /deadline/);
	});

	test("a budget is named only when that budget actually fired", () => {
		// A caller-supplied timeout wins over the default; the notice must not blame the
		// default for a kill the caller's own budget caused.
		const longKill = timedOut.replace("duration_ms=120019", "duration_ms=599013");
		const notice = outcomeNotice(longKill, 120) ?? "";
		assert.doesNotMatch(notice, /120s deadline/, "cites the default for a 599s kill");
		assert.match(notice, /its deadline fired/);
		const onSchedule = timedOut; // duration 120.019s vs the 120s default: name it
		assert.match(outcomeNotice(onSchedule, 120) ?? "", /120s deadline/);
	});

	test("dense output loses its per-line stamps, keeping only what carries information", async () => {
		const { minimalStamps } = await import("../src/timing.ts");
		const dense = [
			"run=R1 exit_code=0 timed_out=false cancelled=false duration_ms=20",
			"timeline_lines=3 shown=3 truncated=false stamp=ns res_ns=41",
			"--- timeline ---",
			"[0.004123456 out] one",
			"[0.004123456 out] two",
			"[0.004123456 out] three",
		].join("\n");
		const before = Buffer.byteLength(dense);
		const { text, applied } = minimalStamps(dense);
		assert.equal(applied, true);
		// A five-line sample is mostly header, so the saving shows on the lines themselves;
		// the measured win at 200 lines was 4452 -> 861 bytes.
		const big = [
			"run=R1 exit_code=0 timed_out=false cancelled=false duration_ms=200",
			"timeline_lines=200 shown=200 truncated=false stamp=ns res_ns=41",
			"--- timeline ---",
			...Array.from({ length: 200 }, (_, i) => `[0.004123456 out] ${i + 1}`),
		].join("\n");
		const bigMin = minimalStamps(big).text;
		assert.ok(
			Buffer.byteLength(bigMin) < Buffer.byteLength(big) * 0.5,
			`200 lines: ${Buffer.byteLength(bigMin)} vs ${Buffer.byteLength(big)}`,
		);
		assert.match(text, /^\[0\.004s\] \[out\] one$/m, "the burst is dated once");
		assert.match(text, /^\[out\] two$/m, "the rest of the burst carries only its stream tag");
		// A real gap is a fact worth a marker; a miro-gap is not.
		const gapped = minimalStamps("[0.004000000 out] a\n[1.904000000 err] b").text;
		assert.match(gapped, /^\[\+1\.900s\] \[err\] b$/m);
	});

	test("sparse output keeps its stamps", async () => {
		const { minimalStamps } = await import("../src/timing.ts");
		// Real timing worth reading: longer lines, so the stamp is not the dominant cost.
		const sparse = Array.from(
			{ length: 12 },
			(_, i) => `[${(i * 0.7).toFixed(9)} out] ${"x".repeat(40)} line ${i}`,
		).join("\n");
		const { applied, text } = minimalStamps(sparse);
		assert.equal(applied, false, "twelve distinct offsets carry real timing");
		assert.equal(text, sparse);
	});

	test("an ordinary run gets no notice at all", () => {
		assert.equal(outcomeNotice("run=R1 exit_code=0 timed_out=false cancelled=false duration_ms=12"), undefined);
	});

	test("the default deadline is two minutes and can be overridden or disabled", async () => {
		const { DEFAULT_TIMEOUT_SECONDS, readDefaultTimeout, idleSecondsFor, isExternalWorkCommand, longCommandSeconds } = await import("../src/wrap.ts");
		assert.equal(DEFAULT_TIMEOUT_SECONDS, 120);
		assert.equal(readDefaultTimeout({}), 120);
		assert.equal(readDefaultTimeout({ PI_MANAGED_TOOLS_TIMEOUT: "30" }), 30);
		assert.equal(readDefaultTimeout({ PI_MANAGED_TOOLS_TIMEOUT: "0" }), 0, "0 disables the deadline");
		assert.equal(readDefaultTimeout({ PI_MANAGED_TOOLS_TIMEOUT: "off" }), 0);
		assert.equal(readDefaultTimeout({ PI_MANAGED_TOOLS_TIMEOUT: "banana" }), 120, "garbage falls back to the default");
		// External daemon / CI watch commands skip the local-CPU silence watchdog and get the long baseline.
		assert.equal(isExternalWorkCommand("docker build -t img ."), true);
		assert.equal(isExternalWorkCommand("gh run watch 12345"), true);
		assert.equal(isExternalWorkCommand("pytest -q"), false);
		assert.equal(idleSecondsFor({ idleSeconds: 120, isCpuAware: true, isExternalWork: true }), undefined);
		assert.equal(idleSecondsFor({ idleSeconds: 120, isCpuAware: true, isExternalWork: true, looksLikeWait: true }), 120);
		assert.equal(longCommandSeconds("docker build -f Dockerfile ."), 600);
		assert.equal(longCommandSeconds("node --test test/*.test.mjs"), 600);
	});

	test("IDLE notices explain buffered tails and external daemons when the command had them", () => {
		const idleHeader = "run=R9 exit_code=-1 timed_out=false cancelled=false idle=true duration_ms=120000\ntimeline_lines=0 shown=0 truncated=false";
		const piped = outcomeNotice(idleHeader, 600, 120, { isCpuAware: true, command: "pytest -q | tail -10" }) ?? "";
		assert.match(piped, /piping into `tail`/);
		const docker = outcomeNotice(idleHeader, 600, 120, { isCpuAware: true, command: "docker build -t x ." }) ?? "";
		assert.match(docker, /external daemon or remote host/);
		// 0.8.1/0.8.2 header diagnostics: idle_cpu_resets, child_exit_ms, children, idle_wait.
		const richIdle =
			"run=R10 exit_code=-1 timed_out=false cancelled=false idle=true idle_cpu_resets=3 duration_ms=360000 child_exit_ms=359900 children=2 idle_wait=unix:/tmp/sock\ntimeline_lines=0 shown=0 truncated=false";
		const parsed = parseHeader(richIdle);
		assert.equal(parsed?.idleCpuResets, 3);
		assert.equal(parsed?.childExitMs, 359900);
		assert.equal(parsed?.children, 2);
		assert.equal(parsed?.idleWait, "unix:/tmp/sock");
		const richNotice = outcomeNotice(richIdle, 600, 120, { isCpuAware: true }) ?? "";
		assert.match(richNotice, /reset the watchdog 3×/);
		assert.match(richNotice, /2 live child processes, waiting on unix:\/tmp\/sock/);
	});
});
