/**
 * The two-channel split: the model reads the timeline, the human reads the command.
 *
 * `stripTimeline` is what the bash renderer draws (TUI and HTML export). Anything it
 * removes must be the *wrapper's* decoration; anything the command printed — including
 * a truncated view's marker and the command's own indentation — has to survive.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { hasTimeline, stripTimeline } from "../src/display.ts";

const WRAPPED = [
	"run=R134 exit_code=0 timed_out=false cancelled=false duration_ms=328",
	"timeline_lines=3 shown=3 truncated=false",
	"--- timeline ---",
	"[   0.007558 out] out1",
	"[   0.165429 err] err1",
	"[   0.319811 out] out2",
].join("\n");

describe("stripping the timeline for the human", () => {
	test("the wrapper's header, marker and prefixes go; the command's lines stay", () => {
		assert.equal(stripTimeline(WRAPPED), ["out1", "err1", "out2"].join("\n"));
	});

	test("a real payload keeps indentation, blank lines and the command's own text", () => {
		const wrapped = [
			"run=R7 exit_code=1 timed_out=false cancelled=false duration_ms=12",
			"timeline_lines=4 shown=4 truncated=false",
			"--- timeline ---",
			"[   0.000912 out] \tindented with a tab",
			"[   0.001003 out] ",
			"[   0.001110 out]  two leading spaces",
			"[   0.001240 err] FAILED test_a",
		].join("\n");
		assert.equal(stripTimeline(wrapped), "\tindented with a tab\n\n two leading spaces\nFAILED test_a");
	});

	test("a truncated view's marker survives, because the command produced it", () => {
		const wrapped = [
			"run=R9 exit_code=0 timed_out=false cancelled=false duration_ms=3",
			"timeline_lines=2 shown=2 truncated=false",
			"--- timeline ---",
			"[   0.000500 out] first",
			"[   0.000600 out] ... [310 bytes] ...",
		].join("\n");
		assert.match(stripTimeline(wrapped), /\.\.\. \[310 bytes\] \.\.\./);
	});

	test("stdout/stderr section output is cleaned too, for verbosity without timestamps", () => {
		const plain = [
			"run=R4 exit_code=0 timed_out=false cancelled=false duration_ms=9",
			"captured_bytes=12 stdout=6 stderr=6 capture_complete=true view_truncated=false",
			"stdout_artifact=/tmp/x/stdout",
			"stderr_artifact=/tmp/x/stderr",
			"--- stdout ---",
			"hello",
			"--- stderr ---",
			"warning",
		].join("\n");
		assert.equal(stripTimeline(plain), "hello\nwarning");
	});

	test("brief's own marker line is decoration, not output", () => {
		const briefed = "[brief] lines_in=400 records=1 merged=399\n4x ok case 0";
		assert.equal(stripTimeline(briefed), "4x ok case 0");
	});

	test("the timing digest is analysis, so the human does not see it twice", () => {
		const withDigest = `${WRAPPED}\ntiming: 8.42s total, 3 lines, output from 0.01s`;
		assert.equal(stripTimeline(withDigest), ["out1", "err1", "out2"].join("\n"));
	});

	test("an empty command reads as no output, not as a blank row", () => {
		assert.equal(stripTimeline(WRAPPED.split("\n").slice(0, 3).join("\n")), "(no output)");
		assert.equal(stripTimeline(""), "(no output)");
	});

	test("unwrapped text is returned unchanged, so the renderer is safe for both", () => {
		const plain = "line one\nline two";
		assert.equal(hasTimeline(plain), false);
		assert.equal(stripTimeline(plain), plain);
		assert.equal(hasTimeline(WRAPPED), true);
	});
});
