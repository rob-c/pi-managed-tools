/**
 * The one-line timing digest: what the offsets mean for a run long enough to have a
 * shape.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { outcomeNotice, parseDurationMs, parseTimeline, summarizeTiming, truncationHint } from "../src/timing.ts";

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
		assert.deepEqual(parseTimeline("[1, 2, 3] done\n[ 0.1 out] not padded"), []);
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
		assert.equal(summarizeTiming(parseTimeline(timeline([[1_000, "out", "only"]])), 5_000), undefined);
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
		assert.match(notice, /raise `timeout` on this call/);
		assert.ok(!/\bfailed\b(?! of the command)/i.test(notice.replace("not a failure of the command", "")));
	});

	test("an idle kill is distinguished from both a timeout and a failure", () => {
		const header =
			"run=R99 exit_code=-1 timed_out=false cancelled=false idle=true duration_ms=2004\ntimeline_lines=0 shown=0";
		const notice = outcomeNotice(header, 120, 2) ?? "";
		assert.match(notice, /^IDLE/);
		assert.match(notice, /not a timeout/);
		assert.match(notice, /hang, not slow work/);
		assert.match(notice, /stdin gets no EOF/);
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

	test("an ordinary run gets no notice at all", () => {
		assert.equal(outcomeNotice("run=R1 exit_code=0 timed_out=false cancelled=false duration_ms=12"), undefined);
	});

	test("the default deadline is two minutes and can be overridden or disabled", async () => {
		const { DEFAULT_TIMEOUT_SECONDS, readDefaultTimeout } = await import("../src/wrap.ts");
		assert.equal(DEFAULT_TIMEOUT_SECONDS, 120);
		assert.equal(readDefaultTimeout({}), 120);
		assert.equal(readDefaultTimeout({ PI_MANAGED_TOOLS_TIMEOUT: "30" }), 30);
		assert.equal(readDefaultTimeout({ PI_MANAGED_TOOLS_TIMEOUT: "0" }), 0, "0 disables the deadline");
		assert.equal(readDefaultTimeout({ PI_MANAGED_TOOLS_TIMEOUT: "off" }), 0);
		assert.equal(readDefaultTimeout({ PI_MANAGED_TOOLS_TIMEOUT: "banana" }), 120, "garbage falls back to the default");
	});
});
