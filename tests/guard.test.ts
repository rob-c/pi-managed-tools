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
			"make > build.log 2>&1",
			// stderr to the *original* stdout, which is the view: the order matters.
			"cmd 2>&1 >/dev/null",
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

	test("a discard of both streams merges nothing, and is not refused", () => {
		// `>/dev/null 2>&1` used to be refused "because the timeline loses the [err] tag":
		// there is no line to lose it from. A real session lost a turn to the second of these.
		for (const command of [
			"cmd >/dev/null 2>&1",
			"which gdb lldb > /dev/null 2>&1 && echo found",
			"python3 -c 'x=1' >/dev/null 2>&1; python3 -c 'print(2)'",
			"make &>/dev/null",
			"make &>> /dev/null",
			"if ! busybox test -x bin/x >/dev/null 2>&1; then echo missing; fi",
		]) {
			assert.equal(detectTailMerge(command), undefined, command);
		}
		// The result says what that cost: nothing the command printed is known.
		assert.match(resultNotes("cmd >/dev/null 2>&1").join("\n"), /stdout and stderr were both discarded/);
		assert.doesNotMatch(resultNotes("cmd >/dev/null 2>&1").join("\n"), /^stdout was discarded/m);
	});

	test("text that only mentions a merge is not one", () => {
		for (const command of [
			'grep -n "2>&1" src/guard.ts',
			'git commit -m "ban 2>&1"',
			"ls # was: ls 2>&1",
			"rg -n '\\|&' src",
			["cat > notes.md <<'EOF'", "never end a command with 2>&1", "EOF"].join("\n"),
			["python3 -c \"", "import subprocess", "print(subprocess.run('ls 2>&1', shell=True))", '"'].join("\n"),
		]) {
			assert.equal(detectTailMerge(command), undefined, command);
		}
		// Nor is a quoted marker a declaration.
		assert.equal(hasOverride('git commit -m "explain the # pitime-safe marker"'), false);
		assert.equal(hasOverride("make 2>&1 # pitime-safe"), true);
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

	test("a search pipeline is left alone, the bare reflex is not", async () => {
		const { guardVerdict } = await import("../src/guard.ts");
		// The merged stream is consumed by another stage, written by a redirect, or captured:
		// it never becomes the view, so the [err] tag was never going to be read.
		for (const command of [
			"make 2>&1 | tee build.log",
			'pytest -q 2>&1 | grep -E "passed|failed"',
			"state=$(git status 2>&1); echo done",
			"node --version 2>&1 | head -1",
			"server >srv.log 2>&1 &",
			"rg TODO . >/dev/null 2>&1",
			"a 2>&1 | b 2>&1 | c",
			"python3 - <<'EOF' 2>&1 | head -20\nprint('hi')\nEOF",
			"cd /tmp && python - <<'PY' 2>&1 | tail -12\nprint(1)\nPY",
		]) {
			assert.equal(guardVerdict(command), undefined, `${command} should run`);
		}
		// The reflex the guard exists for: the merged stream is the whole view.
		assert.equal(guardVerdict("cmd 2>&1")?.label, "2>&1");
		assert.equal(guardVerdict("make -j8 2>&1")?.label, "2>&1");
		// A bare heredoc merge (no pipe/redirect after 2>&1) is still refused.
		assert.equal(guardVerdict("python3 - <<'EOF' 2>&1\nprint(1)\nEOF")?.label, "2>&1");
	});

	test("a blocking wait is refused, a short or backgrounded one is not", async () => {
		const { waitVerdict, BLOCKING_WAIT_SECONDS } = await import("../src/guard.ts");
		assert.equal(BLOCKING_WAIT_SECONDS, 60);
		for (const command of ["sleep 300; tail -2 log", "sleep 900", "sleep 2m", "cd x && sleep 1500; cat out", "timeout 600 sleep 300"]) {
			assert.ok(waitVerdict(command), `${command} should be refused`);
		}
		for (const command of [
			"sleep 5; echo ok",
			"sleep 0.5",
			"sleep 300 &",            // backgrounded: does not hold the call open
			"sleep 310",              // just over five minutes, still a wait
		]) {
			const hit = waitVerdict(command);
			if (command === "sleep 310") assert.ok(hit, "310s is a wait");
			else assert.equal(hit, undefined, `${command} should run`);
		}
		// Prose, comments, python bodies and the marker are not waits.
		assert.equal(waitVerdict('echo "sleep 300 is a wait"'), undefined);
		assert.equal(waitVerdict("# sleep 300\nls"), undefined);
		assert.equal(waitVerdict("python3 - <<PY\nimport time\ntime.sleep(300)\nPY"), undefined);
		assert.equal(waitVerdict("sleep 120 # pitime-safe"), undefined);
	});

	test("the watchdog stays armed for a wait even under a longer deadline", async () => {
		const { idleSecondsFor } = await import("../src/wrap.ts");
		// Silent work with a long deadline: off (the 0.24.1 rule, since this build cannot
		// tell CPU use from silence).
		assert.equal(idleSecondsFor({ idleSeconds: 120, askedSeconds: 1800, isCpuAware: false }), undefined);
		// A wait is not silent work: armed anyway.
		assert.equal(idleSecondsFor({ idleSeconds: 120, askedSeconds: 1800, isCpuAware: false, looksLikeWait: true }), 120);
		// A CPU-aware build is always armed.
		assert.equal(idleSecondsFor({ idleSeconds: 120, askedSeconds: 1800, isCpuAware: true }), 120);
	});

	test("a pi tool's name typed as a shell command is refused with the call shape", async () => {
		const { toolCommandVerdict, toolCommandReason, PI_TOOL_NAMES } = await import("../src/guard.ts");
		for (const command of [
			'busybox_job action=start shell="sleep 300"',
			'busybox_job start "npm run build"',
			"cd /tmp && busybox_job action=status job=J1",
			"sudo busybox_peek path=x",
			"FOO=1 busybox_run shell=ls",
			"managed_tools action=status",
		]) {
			assert.ok(toolCommandVerdict(command), `${command} should be refused`);
		}
		// The command position only, and never inside quotes, comments or heredocs.
		for (const command of [
			"busybox run -- sleep 1",
			"echo busybox_job is a tool",
			"# busybox_job action=list",
			'python3 - <<PY\nsubprocess.run(["busybox_job"])\nPY',
			"rg busybox_job src/",
			"busybox_job action=start # pitime-safe",
		]) {
			assert.equal(toolCommandVerdict(command), undefined, `${command} should run`);
		}
		const reason = toolCommandReason({ name: "busybox_job", excerpt: "busybox_job action=start" });
		assert.match(reason, /is a \*\*pi tool\*\*/, "says tool, not command");
		assert.match(reason, /\{"action":"start"/, "gives the call shape");
		// busybox_replace call shape must show the required `edits` array.
		const replaceReason = toolCommandReason({ name: "busybox_replace", excerpt: "busybox_replace path=a.ts" });
		assert.match(replaceReason, /"edits":\[\{"old":"…","new":"…"\}\]/);
		assert.ok(PI_TOOL_NAMES.includes("busybox_job"));
	});

	test("a missing command the package can answer gets a one-line hint", async () => {
		const { missingCommandNotes, detectEndless } = await import("../src/guard.ts");
		assert.match(missingCommandNotes("bash: python: command not found")[0] ?? "", /use `python3`/);
		assert.match(missingCommandNotes("pip: command not found")[0] ?? "", /python3 -m pip/);
		assert.match(missingCommandNotes("line 4: busybox_job: command not found")[0] ?? "", /is a pi tool/);
		assert.match(missingCommandNotes("launch.sh: line 5: setsid: command not found")[0] ?? "", /busybox <applet>/);
		assert.match(missingCommandNotes("sh: rg: command not found")[0] ?? "", /stripped `PATH`/);
		assert.match(missingCommandNotes("cat: illegal option -- A")[0] ?? "", /busybox cat -A/);
		assert.match(
			missingCommandNotes("[bat error]: The binary caches for the user-customized syntaxes and themes in '/Users/x/.cache/bat' are not compatible with this version of bat (0.27.0).")[0] ?? "",
			/bat cache --build/,
		);
		assert.match(missingCommandNotes("SyntaxError: Non-UTF-8 code starting with '\\x81' in file <stdin>")[0] ?? "", /busybox sh/);
		assert.deepEqual(missingCommandNotes("mypy: command not found"), [], "unknown names get no prose");
		// On exit_code=0, stdout data mentioning errors must NOT trigger hints, while stderr lines still do.
		assert.deepEqual(
			missingCommandNotes(
				"run=R1 exit_code=0 timed_out=false cancelled=false duration_ms=12\n--- timeline ---\n[0.01s] [out] busybox_job: command not found\n[out] cat: illegal option -- A\n[0.012000000 out] [bat error]: The binary caches are not compatible",
				{ exitCode: 0 },
			),
			[],
		);
		assert.match(
			missingCommandNotes(
				"run=R2 exit_code=0 timed_out=false cancelled=false duration_ms=12\n--- timeline ---\n[0.01s] [err] python: command not found\nerr| cat: illegal option -- A",
				{ exitCode: 0 },
			).join("\n"),
			/use `python3`[\s\S]*busybox cat -A/,
		);
		// \x81 heredoc corruption is checked on both streams even when exit_code=0.
		assert.match(
			missingCommandNotes("run=R3 exit_code=0\n--- timeline ---\n[0.01s] [out] import \uFFFD{ a\uFFFD, b \uFFFD}", { exitCode: 0 })[0] ?? "",
			/busybox sh/,
		);
		// gh run watch is caught as an unbounded wait unless bounded or overridden.
		assert.ok(detectEndless("gh run watch 12345 --exit-status"));
		assert.equal(detectEndless("timeout 300 gh run watch 12345"), undefined);
		assert.equal(detectEndless("gh run view 12345"), undefined);
	});

	test("a wrapped call that the wrapper never ran is recognised", async () => {
		const { brokenWrapperNote } = await import("../src/guard.ts");
		const wrapped = "'/x/busybox' run --timestamps --stamp-ns --max-bytes 48000 --p /bin/bash -c 'ls'";
		// The macOS codesign case, and an exit 137 with no output at all.
		assert.match(brokenWrapperNote(wrapped, "Killed: 9", 137) ?? "", /codesign/);
		assert.match(brokenWrapperNote(wrapped, "", 137) ?? "", /could not run/);
		// A wrapper that spoke, an unwrapped call, and an ordinary failure are all fine.
		assert.equal(brokenWrapperNote(wrapped, "run=R4 exit_code=0 timed_out=false\n--- timeline ---\nhi", 0), undefined);
		assert.equal(brokenWrapperNote("ls -la", "Killed: 9", 137), undefined);
		assert.equal(brokenWrapperNote(wrapped, "ls: nope: No such file", 1), undefined);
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
		const notes = resultNotes("jq -r .a f.json # pitime-raw", { escaped: true });
		assert.ok(notes.some((note) => /`# pitime-raw`/.test(note)), "it names what did it");
		assert.ok(notes.some((note) => /no timeline, no stream tags/.test(note)));
	});

	test("cwd-changed notes deduplicate across a session once cd is known", () => {
		const seen = new Set<string>();
		const facts = { cwdStart: "/repo", cwdFinal: "/repo/sub" };
		const first = resultNotes("cd /repo/sub && ls", { seen, facts });
		assert.equal(first.length, 1);
		assert.match(first[0] ?? "", /ended in \/repo\/sub.*starts back in \/repo/);
		// Subsequent explicit leading `cd` calls emit no repetitive notice.
		const second = resultNotes("cd /repo/sub && pwd", { seen, facts });
		assert.deepEqual(second, []);
		// A cwd move without a leading `cd` still gets a compact reminder.
		const surprise = resultNotes("pushd /repo/sub", { seen, facts });
		assert.equal(surprise.length, 1);
		assert.match(surprise[0] ?? "", /cwd ended in \/repo\/sub/);
	});
});
