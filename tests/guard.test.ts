import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
	OVERRIDE_MARKER,
	blockReason,
	detectTailMerge,
	guardEnabled,
	hasOverride,
	resultNotes,
} from "../src/guard.ts";

describe("the tail-zone merge guard", () => {
	test("catches the reflex shapes at the command's tail", () => {
		for (const command of [
			"cmd >srv.log 2>&1 &",
			"cmd >/dev/null 2>&1",
			"make -j8 2>&1",
			"python3 app.py |& grep ERROR",
			"cmd &> out.txt",
			"cmd &>> out.txt",
		]) {
			const hit = detectTailMerge(command);
			assert.ok(hit, `${command} should be caught`);
			assert.ok(hit.excerpt.length > 0);
		}
	});

	test("catches a merge on the second-to-last line", () => {
		// The server-and-echo shape the benchmark caught: the merge is not on the final line.
		const command = "python3 -m http.server 8731 >/tmp/serve.log 2>&1 &\necho started";
		assert.equal(detectTailMerge(command)?.label, "2>&1");
	});

	test("leaves a merge buried deep in a script alone", () => {
		// First-order scripting from memory: the whole point is not to nag inside this.
		const command = [
			"busybox sh -c '",
			"for d in a b c d e; do",
			"  python3 analyze.py \"$d\" 2>&1 | head -5 > report-$d.txt",
			"  if [ -s report-$d.txt ]; then echo \"$d ok\"; else echo \"$d empty\"; fi",
			"done'",
			"",
		].join("\n");
		assert.equal(detectTailMerge(command), undefined);
	});

	test("the zone is the last ~24 chars of each of the last two lines", () => {
		// Same merge, but far from the tail of a long line: out of scope by design.
		const command = "python3 analyze.py 2>&1 | long_filter --with many --flags --options --more";
		assert.equal(detectTailMerge(command), undefined);
	});

	test("the override marker declares a merge intentional", () => {
		assert.ok(hasOverride(`cmd >log 2>&1 & ${OVERRIDE_MARKER}`));
		assert.ok(hasOverride("cmd 2>&1 # pitime-safe"));
		assert.ok(!hasOverride("cmd 2>&1"));
		assert.ok(!hasOverride("cmd 2>&1 # pitime-safety pins"));
	});

	test("guardEnabled: on by default, off when asked", () => {
		assert.equal(guardEnabled({}), true);
		assert.equal(guardEnabled({ PI_MANAGED_TOOLS_GUARD: "off" }), false);
		assert.equal(guardEnabled({ PI_MANAGED_TOOLS_GUARD: "0" }), false);
		assert.equal(guardEnabled({ PI_MANAGED_TOOLS_GUARD: "yes" }), true);
	});

	test("the refusal asks for a rewrite and names the marker", () => {
		const reason = blockReason({ label: "2>&1", excerpt: ">srv.log 2>&1 &" });
		assert.match(reason, /Blocked before running/);
		assert.match(reason, /merges stderr into stdout/);
		assert.match(reason, /Rewrite instead/);
		assert.match(reason, new RegExp(OVERRIDE_MARKER));
	});
});

describe("what the result must state about its own holes", () => {
	test("a discarded stream is named as unknown", () => {
		assert.ok(resultNotes("cmd 2>/dev/null").some((note) => /stderr was discarded/.test(note)));
		assert.ok(resultNotes("cmd >/dev/null").some((note) => /stdout was discarded/.test(note)));
		// 2>/dev/null must not also count as a stdout discard.
		assert.ok(!resultNotes("cmd 2>/dev/null").some((note) => /stdout was discarded/.test(note)));
		assert.equal(resultNotes("cmd > out.txt").length, 0);
	});

	test("a backgrounded process warns that the timeline stops", () => {
		const notes = resultNotes("python3 -m http.server 8731 >srv.log 2>srv.err &");
		assert.ok(notes.some((note) => /background/.test(note)));
		// Polled or waited for: no warning needed.
		assert.ok(!resultNotes("server &; waitfor --tcp 127.0.0.1:8731").some((note) => /background/.test(note)));
	});

	test("a declared merge warns the tags are not evidence", () => {
		const notes = resultNotes(`cmd >log 2>&1 & ${OVERRIDE_MARKER}`);
		assert.ok(notes.some((note) => /by design/.test(note)));
	});

	test("the pipeline's exit-status owner is named when it lies", () => {
		const piped = resultNotes("pytest -q | head -20");
		assert.ok(piped.some((note) => /pipeline ends in `head`/.test(note) && /SIGPIPE/.test(note)));
		const grepped = resultNotes("ls -la | grep -i todo");
		assert.ok(grepped.some((note) => /exit_code 1 means no match/.test(note)));
		const masked = resultNotes("flakey-step || true");
		assert.ok(masked.some((note) => /hidden by `\|\| true`/.test(note)));
		// A stage that is not last does not own the exit code, so it does not earn a note.
		assert.ok(!resultNotes("cat f | grep x | wc -l").some((note) => /grep/.test(note)));
		assert.equal(resultNotes("ls -la").length, 0);
	});

	test("a top-level cd warns that it is call-local", () => {
		const cd = resultNotes("cd build && make");
		assert.ok(cd.some((note) => /affects this call only/.test(note)));
		const cdMid = resultNotes("ls -la; cd test && python3 -m pytest");
		assert.ok(cdMid.some((note) => /session cwd/.test(note)));
		// Not this call's shell: a cd inside a heredoc body or a nested command does not warn.
		assert.equal(resultNotes(["busybox sh -c 'cd x && ls'", ""].join("\n")).length, 0);
		const heredoc = ["python3 - <<'EOF'", "import os", "os.chdir('x')", "EOF", ""].join("\n");
		assert.equal(resultNotes(heredoc).length, 0);
	});

	test("an escaped call says exactly what it did not capture", () => {
		const notes = resultNotes("command jq -r .a f.json", { escaped: true });
		assert.ok(notes.some((note) => /no timeline, no stream tags/.test(note)));
	});
});
