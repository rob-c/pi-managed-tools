/**
 * What a result says, and what a guard refuses: the cases a bug hunt reproduced.
 *
 * Two lists came out of that hunt — statements to the model that were false, and harmless
 * commands a guard turned away. Every item is here as a case, on the functions alone (the
 * same cases run against the real binary in the testbench and in the hunt's own scripts).
 * A new note, notice or refusal should arrive with its counter-example in this file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formatReplace, formatRun } from "../src/agentops.ts";
import { detectEndless, detectTailMerge, hasOverride, resultNotes } from "../src/guard.ts";
import { describeIdle, describeTimeout, outcomeNotice, parseHeader } from "../src/timing.ts";
import { idleSecondsFor, isWrapped, readDefaultTimeout, readIdleTimeout } from "../src/wrap.ts";

const notes = (command: string) => resultNotes(command).join("\n");

describe("statements that must be true", () => {
	test("only the first line of a result is its header", () => {
		const quoted = "notes on yesterday:\nrun=R1 exit_code=-1 timed_out=true cancelled=false idle=false duration_ms=120004\ntimeline_lines=9000 shown=20 truncated=true\n";
		assert.equal(parseHeader(quoted), undefined);
		assert.equal(outcomeNotice(quoted, 120, 120), undefined);
		// `busybox log R --summary` starts `run=R84 lines=…`: not a run that ended.
		assert.equal(parseHeader("run=R84 lines=3 stdout_bytes=12 stderr_bytes=0\n"), undefined);
		// Counts are the second line; a later look-alike is the command's own output.
		const brief = "run=R3 exit_code=0 timed_out=false cancelled=false idle=false duration_ms=4\n--- stdout ---\ntimeline_lines=900 shown=3 truncated=true\n";
		assert.equal(parseHeader(brief)?.truncated, false);
		assert.equal(parseHeader(brief)?.linesTotal, undefined);
	});

	test("an idle kill is a hang only when nothing was printed", () => {
		assert.match(describeIdle({ seconds: 120, linesTotal: 0 }), /no output at all\. This was a hang/);
		const after = describeIdle({ seconds: 120, linesTotal: 2 });
		assert.doesNotMatch(after, /no output at all/);
		assert.match(after, /after 120s with no new output \(what is above came before\)/);
	});

	test("a notice names a parameter the tool has, and a log command that prints more than one line", () => {
		assert.match(describeTimeout({ runId: "R5" }), /start it with `busybox_job`/);
		assert.match(describeTimeout({ runId: "R5" }), /Never wait with `sleep`/);
		assert.match(describeTimeout({ runId: "R5", param: "timeout_s" }), /raising `timeout_s` only buys time/);
		assert.match(describeIdle({ runId: "R5", linesTotal: 0 }), /busybox log R5 --stream timeline --lines 1:40/);
	});

	test("a dry run applies nothing and says so", () => {
		const payload = { schema: 1, results: [{ path: "f", status: "ok", dry_run: true, changes: 1 }, { path: "f", status: "error", code: "NOT_FOUND", message: "no match" }] } as never;
		const text = formatReplace(payload, { dryRun: true });
		assert.match(text, /\[1 of 2 edits would apply; nothing was written\]/);
		assert.doesNotMatch(text, /edits applied/);
	});

	test("a signal death is KILLED, and the watchdog is the watchdog", () => {
		assert.match(formatRun({ schema: 1, run: "R1", exit_code: -1, duration_ms: 9, signal: 11, signal_name: "SEGV" }, { idleSeconds: 120 }), /KILLED — the command was ended by SIGSEGV/);
		assert.match(formatRun({ schema: 1, run: "R1", exit_code: -1, duration_ms: 120_010, signal: 15, signal_name: "TERM" }, { idleSeconds: 120 }), /IDLE — the silence watchdog/);
	});

	test("notes are about what the shell ran", () => {
		// Killed by the command itself: nothing is left running.
		assert.doesNotMatch(notes("sleep 30 &\nPID=$!\nsleep 1; kill $PID"), /left running|left in the background/);
		assert.doesNotMatch(notes("server & sleep 1; curl -s localhost:8000; kill %1"), /left running/);
		// Started mid-line and never reaped: something is.
		assert.match(notes("sleep 20 & echo started"), /left running/);
		assert.doesNotMatch(notes("make && make test"), /left running/);
		// A string that mentions a redirect is not one.
		assert.doesNotMatch(notes("echo ' >/dev/null is how you silence it'"), /discarded/);
		// Both streams thrown away: said once, as both.
		assert.match(notes("cmd >/dev/null 2>&1"), /stdout and stderr were both discarded/);
		assert.match(notes("cmd &>/dev/null"), /stdout and stderr were both discarded/);
		// "The pipeline ends in …" needs a pipeline.
		for (const command of ["tail -n 2 notes.txt", "make || tail -5 build.log", 'grep -c "a|tail" f']) assert.doesNotMatch(notes(command), /pipeline ends in/, command);
		assert.match(notes('grep -c "a|tail" f'), /this is a `grep`: exit_code 1 means no match/);
		assert.match(notes("make | grep error"), /the pipeline ends in `grep`/);
		assert.match(notes("make | tail -5"), /the pipeline ends in `head`\/`tail`/);
		// `|| :` hides a failure exactly as `|| true` does.
		assert.match(notes("make || :"), /may be hidden/);
	});

	test("a fractional default is a deadline, not none", () => {
		assert.equal(readDefaultTimeout({ PI_MANAGED_TOOLS_TIMEOUT: "0.5" }), 1);
		assert.equal(readIdleTimeout({ PI_MANAGED_TOOLS_IDLE: "0.5" }), 1);
		assert.equal(readDefaultTimeout({ PI_MANAGED_TOOLS_TIMEOUT: "0" }), 0);
		assert.equal(readDefaultTimeout({ PI_MANAGED_TOOLS_TIMEOUT: "90.2" }), 91);
	});
});

describe("a command that is working is not killed for being quiet", () => {
	test("a watchdog that reads CPU use is always armed; one that reads output alone is not, under a longer deadline", () => {
		// The binary's own watchdog decides what "inactive" means. With `idle-cpu` it is
		// "no output and no CPU use", which silent work never meets.
		assert.equal(idleSecondsFor({ idleSeconds: 120, askedSeconds: 600, isCpuAware: true }), 120);
		assert.equal(idleSecondsFor({ idleSeconds: 120, isCpuAware: true }), 120);
		// Without it, it is "no output": a ten-minute build that says nothing for two would die.
		assert.equal(idleSecondsFor({ idleSeconds: 120, askedSeconds: 600, isCpuAware: false }), undefined);
		// No deadline asked for, or one no longer than the window: the deadline fires first anyway.
		assert.equal(idleSecondsFor({ idleSeconds: 120, isCpuAware: false }), 120);
		assert.equal(idleSecondsFor({ idleSeconds: 120, askedSeconds: 60, isCpuAware: false }), 120);
		// Off is off.
		assert.equal(idleSecondsFor({ idleSeconds: 0, askedSeconds: 600, isCpuAware: true }), undefined);
	});

	test("the IDLE notice says what the watchdog measured", () => {
		assert.match(describeIdle({ seconds: 120, linesTotal: 0, isCpuAware: true }), /after 120s with no output at all and no CPU use: it was waiting, not working/);
		assert.match(describeIdle({ seconds: 120, linesTotal: 3, isCpuAware: true }), /with no new output and no CPU use \(what is above came before\)/);
		// An output-only watchdog cannot say the command was not computing.
		assert.doesNotMatch(describeIdle({ seconds: 120, linesTotal: 3 }), /CPU/);
	});
});

describe("commands a guard must let through", () => {
	test("the merge guard: nothing reaches the view, or nothing is merged", () => {
		for (const command of [
			"make >/dev/null 2>&1",
			"which gdb lldb > /dev/null 2>&1 && echo found",
			"python3 -c 'x=1' >/dev/null 2>&1; python3 -c 'print(2)'",
			"make &>/dev/null",
			"make &>> /dev/null",
			'grep -n "2>&1" src/guard.ts',
			'git commit -m "ban 2>&1"',
			"ls # was: ls 2>&1",
			"rg -n '\\|&' src",
			["cat > notes.md <<'EOF'", "never end a command with 2>&1", "EOF"].join("\n"),
		]) {
			assert.equal(detectTailMerge(command), undefined, command);
		}
	});

	test("and what it must still refuse", () => {
		for (const command of ["make -j8 2>&1", "make 2>&1 | tail -5", "python3 app.py |& grep ERROR", "cmd >srv.log 2>&1 &", "cmd 2>&1 >/dev/null", "cmd &> out.txt"]) {
			assert.ok(detectTailMerge(command), command);
		}
		assert.equal(hasOverride('git commit -m "explain the # pitime-safe marker"'), false);
	});

	test("the endless guard: words that are data, and commands that end", () => {
		for (const command of [
			"python3 -m http.server 8000 & sleep 1; curl -s localhost:8000; kill %1",
			"tail -f app.log & sleep 2; kill $!",
			"# run the tests; watch for failures\nnpm test",
			"# Don't run yet\ngit commit -m 'fix guard; watch for regressions'",
			"GIT_SEQUENCE_EDITOR=true git rebase -i HEAD~3",
			"vim -es -c '%s/a/b/' -c wq notes.txt",
			"nvim --headless -c q",
			"rails dev:cache",
			// The members of an array and the labels of a `case` are not commands.
			"editors=(\n  vim\n  nano\n  less\n)\necho ${#editors[@]}",
			'case "$EDITOR" in\n  vi|vim|nvim) echo modal ;;\n  nano|pico) echo simple ;;\nesac',
			"tail -f app.log | grep -m1 ready",
			"timeout 5 tail -f app.log",
		]) {
			assert.equal(detectEndless(command), undefined, command);
		}
	});

	test("and what it must still refuse", () => {
		for (const command of ["tail -f app.log", "tail -fn 5 app.log", "watch date", "vim notes.txt", "rails server", "git rebase -i HEAD~3", "# don't wait\ntail -f app.log", "less README.md", "editors=(vim nano)\nvim notes.txt"]) {
			assert.ok(detectEndless(command), command);
		}
	});

	test("a compound command that starts with busybox is the model's own script", () => {
		assert.equal(isWrapped("busybox waitfor --tcp 127.0.0.1:3000 && npm test"), false);
		assert.equal(isWrapped("busybox true; tail -f /var/log/system.log"), false);
		assert.equal(isWrapped("busybox run -t -- ls"), true);
		assert.equal(isWrapped("busybox peek 'a;b.txt'"), true);
	});
});
