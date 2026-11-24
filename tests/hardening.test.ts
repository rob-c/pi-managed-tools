/**
 * The pure rules behind the hardening pass: commands that cannot end, facts in place of
 * "unknown", notes that shorten on repeat, what the binary says about itself, old
 * results without their offsets, a `!` command's timeline for the model, and settings
 * from pi's own file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_STAMP, exampleStamp, stampShape } from "../src/build.ts";
import { AGED_MARKER, ageOutMessages, ageTimeline, swapUserBash } from "../src/context.ts";
import { describePipestatus, detectEndless, endlessReason, maskQuotes, resultNotes } from "../src/guard.ts";
import { applySettings, SETTINGS_KEYS } from "../src/wrap.ts";

describe("commands that cannot end here", () => {
	const blocked = (command: string) => detectEndless(command)?.label;

	test("a follower, a repeater, an editor, a pager and a monitor are recognised", () => {
		assert.match(blocked("tail -f /var/log/app.log") ?? "", /tail -f/);
		assert.match(blocked("cd logs && tail -n 50 -F app.log") ?? "", /tail -f/);
		assert.match(blocked("watch -n 2 kubectl get pods") ?? "", /watch/);
		assert.match(blocked("vim src/a.ts") ?? "", /editor/);
		assert.match(blocked("EDITOR=x sudo nano /etc/hosts") ?? "", /editor/);
		assert.match(blocked("git log | less") ?? "", /pager/);
		assert.match(blocked("top") ?? "", /top/);
		assert.match(blocked("git rebase -i HEAD~3") ?? "", /rebase/);
		assert.match(blocked("git add -p") ?? "", /git add/);
		assert.match(blocked("sleep infinity") ?? "", /sleep infinity/);
	});

	test("a foreground server is recognised, with the tool that hosts one named", () => {
		for (const command of ["npm run dev", "python3 -m http.server 8000", "docker compose up", "php -S localhost:8000", "pnpm start", "vite dev", "kubectl port-forward svc/x 8080:80"]) {
			const hit = detectEndless(command);
			assert.ok(hit, command);
			assert.match(hit.rewrite, /busybox_job/, command);
		}
	});

	test("the same words are left alone where the command does end", () => {
		for (const command of [
			"tail -n 50 app.log",
			// Not the last stage: the pipeline ends when grep has its match.
			"tail -f app.log | grep -m1 ready",
			"timeout 5 tail -f app.log",
			"busybox timeout 5 watch date",
			// Backgrounded: the call returns.
			"npm run dev >srv.log 2>srv.err &",
			"docker compose up -d",
			"top -l 1",
			"top -b -n 1 | head -20",
			"emacs --batch -l build.el",
			"less --version",
			"git rebase main",
			"git add src/",
			"npm run build",
			"npm test",
			// Words in data, not in command position.
			"echo 'run vim to edit' && grep -rn 'watch ' src",
			"rg 'tail -f' docs",
		]) {
			assert.equal(detectEndless(command), undefined, command);
		}
	});

	test("what is inside quotes is an argument, not syntax", () => {
		// The first real session refused the first of these: the `|` inside the pattern
		// was read as a pipe, and `tail -f /dev/null…` after it as a command.
		for (const command of [
			'cd notes && ls docs/ && grep -n "PIPESTATUS\\|stage statuses: 1 141 0\\|tail -f /dev/null" docs/gotchas/*.md',
			"rg 'timeout|watch date|less' src",
			'echo "first; vim second && top"',
			"git commit -m 'stop using tail -f; watch the job instead'",
			// A multi-line script in quotes is blanked whole.
			["python3 -c '", "import os", 'os.system("watch date")', "'"].join("\n"),
			// An escaped operator separates nothing either.
			"echo a \\| less",
		]) {
			assert.equal(detectEndless(command), undefined, command);
		}
		assert.equal(maskQuotes(`a "b | c" 'd; e' f`), "a _______ ______ f");
		assert.equal(maskQuotes("x 'one\ntwo' y"), "x ____\n____ y", "line breaks survive, so line-wise rules still line up");
		// Outside the quotes it is still a command.
		assert.match(detectEndless('grep -n "a|b" f | less')?.label ?? "", /pager/);
		assert.match(detectEndless("echo 'done' && tail -f app.log")?.label ?? "", /tail -f/);
	});

	test("a background job mid-line, a comment, and an editor that is a script all end", () => {
		for (const command of [
			"python3 -m http.server 8000 & sleep 1; curl -s localhost:8000; kill %1",
			"tail -f app.log & sleep 2; kill $!",
			"# run the tests; watch for failures\nnpm test",
			"# Don't run yet\ngit commit -m 'fix guard; watch for regressions'",
			"GIT_SEQUENCE_EDITOR=true git rebase -i HEAD~3",
			"git -c sequence.editor=true rebase -i HEAD~3",
			"vim -es -c '%s/a/b/' -c wq notes.txt",
			"nvim --headless -c q",
			"rails dev:cache",
			"grep foo <<< \"$text\"",
			"echo $((1<<4))",
		]) {
			assert.equal(detectEndless(command), undefined, command);
		}
		// And what never ends is still caught, however its flags are clustered or commented.
		assert.match(detectEndless("tail -fn 5 app.log")?.label ?? "", /tail -f/);
		assert.match(detectEndless("# don't wait\ntail -f app.log")?.label ?? "", /tail -f/);
		assert.match(detectEndless('grep foo <<< "$text"\ntail -f app.log')?.label ?? "", /tail -f/);
		assert.match(detectEndless("rails server")?.label ?? "", /development server/);
		assert.match(detectEndless("vim notes.txt")?.label ?? "", /editor/);
	});

	test("a refusal quotes the command as it was written", () => {
		assert.equal(detectEndless("tail -f 'my app.log'")?.excerpt, "tail -f 'my app.log'");
	});

	test("a heredoc body is data, not this call's shell", () => {
		const command = ["cat > notes.md <<'EOF'", "watch the logs", "vim is the editor", "tail -f app.log", "EOF", "echo written"].join("\n");
		assert.equal(detectEndless(command), undefined);
		// Indented terminator form, and the statement after the heredoc is still judged.
		assert.match(detectEndless(["cat <<-EOF", "\twatch this", "\tEOF", "watch date"].join("\n"))?.label ?? "", /watch/);
	});

	test("the refusal says why, what to write instead, and how to override", () => {
		const reason = endlessReason(detectEndless("git log | less") as never);
		assert.match(reason, /^Blocked before running: `git log \| less` does not end on its own here \(a pager waits for keys nobody can press\)/);
		assert.match(reason, /come back as a TIMEOUT with nothing learned/);
		assert.match(reason, /\nInstead: drop the pager/);
		assert.match(reason, /append `# pitime-safe`/);
	});
});

describe("facts in place of what the result could not know", () => {
	test("a pipeline's stage statuses are stated only when they add something", () => {
		// The first stage failed, the second was cut off by head, head was fine.
		assert.equal(
			describePipestatus([1, 141, 0], 0),
			"pipeline stage statuses: 1 141 0 — the exit_code shown is the last stage's; 141 is a stage ended by SIGPIPE because the next stage stopped reading, not a failure of its own; an earlier stage failed (1) and the header does not show it.",
		);
		// Everything exited 0: nothing in the pipeline disagrees with the header.
		assert.equal(describePipestatus([0, 0], 0), undefined);
		// One command is not a pipeline.
		assert.equal(describePipestatus([2], 2), undefined);
		// `a | b; exit 7`: these are not the statuses behind the header's code.
		assert.equal(describePipestatus([0, 1], 7), undefined);
	});

	test("with the statuses known, `| head` gets a fact or nothing, never 'unknown'", () => {
		const guess = resultNotes("make | head -5");
		assert.match(guess.join("\n"), /its own status is unknown/);
		const fact = resultNotes("make | head -5", { facts: { pipestatus: [2, 0] }, exitCode: 0 });
		assert.match(fact.join("\n"), /pipeline stage statuses: 2 0 .* an earlier stage failed \(2\)/);
		assert.doesNotMatch(fact.join("\n"), /unknown/);
		// The common case: everything fine, so no note at all.
		assert.deepEqual(resultNotes("ls | head -5", { facts: { pipestatus: [0, 0] }, exitCode: 0 }), []);
	});

	test("a grep that matched needs no caveat", () => {
		assert.deepEqual(resultNotes("cat f | grep x", { facts: { pipestatus: [0, 0] }, exitCode: 0 }), []);
		assert.match(resultNotes("cat f | grep x", { facts: { pipestatus: [0, 1] }, exitCode: 1 }).join("\n"), /`grep`: exit_code 1 means no match/);
	});

	test("the directory a command ended in is named, and nothing is said when it did not move", () => {
		const moved = resultNotes("cd build && make", { facts: { cwdStart: "/repo", cwdFinal: "/repo/build" } });
		assert.deepEqual(moved, ["this command ended in /repo/build; the next bash call starts back in /repo — `cd` does not carry."]);
		// `cd` and back, or a `cd` inside a subshell: it ended where it began.
		assert.deepEqual(resultNotes("(cd build && make)", { facts: { cwdStart: "/repo", cwdFinal: "/repo" } }), []);
		// Not known (the command set its own EXIT trap): the general caveat, as before.
		assert.match(resultNotes("cd build && make").join("\n"), /`cd` affects this call only/);
	});

	test("a note given in full once comes back in a few words", () => {
		const seen = new Set<string>();
		const first = resultNotes("make 2>/dev/null | head -3", { seen });
		const second = resultNotes("make 2>/dev/null | head -3", { seen });
		assert.match(first.join("\n"), /stderr was discarded by this command \(`2>\/dev\/null`\): its content is unknown to you\./);
		assert.deepEqual(second, ["stderr was discarded (`2>/dev/null`): unknown.", "exit_code is `head`/`tail`'s, not the command's."]);
		assert.ok(second.join("\n").length < first.join("\n").length / 2);
		// A different note is still new.
		assert.match(resultNotes("make >/dev/null", { seen }).join("\n"), /stdout was discarded by this command/);
	});
});

describe("what the binary says about itself", () => {
	test("the stamp's shape is read off a real line, whichever build printed it", () => {
		assert.deepEqual(stampShape("[   0.006244 out] probe"), { pad: "space", width: 4, digits: 6 });
		assert.deepEqual(stampShape("[00000.006244123 out] probe"), { pad: "zero", width: 5, digits: 9 });
		assert.deepEqual(stampShape("[0.006244123 out] probe"), { pad: "none", width: 1, digits: 9 });
		assert.deepEqual(stampShape("[0.006244 err] probe"), { pad: "none", width: 1, digits: 6 });
		assert.equal(stampShape("probe"), undefined);
	});

	test("the prompt's example is cut in that shape, so it cannot disagree with the results", () => {
		assert.equal(exampleStamp({ pad: "space", width: 4, digits: 6 }, "out"), "[   0.012345 out]");
		assert.equal(exampleStamp({ pad: "zero", width: 5, digits: 9 }, "err", true), "[00000.012349012 err]");
		assert.equal(exampleStamp(DEFAULT_STAMP, "out"), "[0.012345678 out]");
		// Round trip: an example in a shape has that shape.
		for (const shape of [DEFAULT_STAMP, { pad: "space" as const, width: 4, digits: 6 }, { pad: "zero" as const, width: 5, digits: 9 }]) {
			assert.deepEqual(stampShape(`${exampleStamp(shape, "out")} x`), shape);
		}
	});
});

describe("old results without their offsets", () => {
	const wrapped = [
		"run=R41 exit_code=1 timed_out=false cancelled=false idle=false duration_ms=8421",
		"timeline_lines=4 shown=4 truncated=false stamp=ns res_ns=41",
		"--- timeline ---",
		"[0.020000000 out] collecting",
		"[= out] collected 12 items",
		"[2.320000000 err] warning: slow",
		"[8.421000000 out] 1 failed",
		"timing: 8.42s total, 4 lines, output from 0.02s, stderr from 2.32s, longest pause 6.10s (2.32s → 8.42s)",
		"",
		"Command exited with code 1",
	].join("\n");

	test("the lines keep their text and stderr keeps its identity; header, digest and status stay", () => {
		const aged = ageTimeline(wrapped) ?? "";
		assert.deepEqual(aged.split("\n"), [
			"run=R41 exit_code=1 timed_out=false cancelled=false idle=false duration_ms=8421",
			"timeline_lines=4 shown=4 truncated=false stamp=ns res_ns=41",
			"--- output, offsets aged out (`err|` marks a stderr line; `busybox log R41 --stream timeline --lines 1:200` has the offsets while the capture lasts) ---",
			"collecting",
			"collected 12 items",
			"err| warning: slow",
			"1 failed",
			"timing: 8.42s total, 4 lines, output from 0.02s, stderr from 2.32s, longest pause 6.10s (2.32s → 8.42s)",
			"",
			"Command exited with code 1",
		]);
		assert.ok(aged.includes(AGED_MARKER));
		// Every timeline line is shorter by its whole prefix.
		assert.ok(!/^\[[0-9=]/m.test(aged));
		// Already aged, or never a wrapped result: left alone.
		assert.equal(ageTimeline(aged), undefined);
		assert.equal(ageTimeline("plain output\n[0.5 out] the command's own bracket"), undefined);
	});

	test("only at compaction: nothing before it is touched, and nothing newer than it", () => {
		const result = (timestamp: number, text = wrapped) => ({ role: "toolResult", toolName: "bash", timestamp, content: [{ type: "text", text }] });
		// No compaction yet: the very same array comes back, so pi's prefix is untouched.
		const early = [result(100), result(200)];
		assert.equal(ageOutMessages(early), early);
		// After one: the kept results from before it lose their offsets; newer ones do not.
		const messages = [
			{ role: "compactionSummary", timestamp: 1_000, content: "summary" },
			result(400),
			{ role: "toolResult", toolName: "read", timestamp: 500, content: [{ type: "text", text: wrapped }] },
			result(1_500),
		];
		const out = ageOutMessages(messages);
		assert.notEqual(out, messages);
		assert.ok(((out[1] as typeof messages[1]).content as Array<{ text: string }>)[0]?.text.includes(AGED_MARKER));
		assert.equal(out[2], messages[2], "another tool's result is not ours to rewrite");
		assert.equal(out[3], messages[3], "a result newer than the compaction keeps its offsets");
		// Deterministic: the same input ages the same way every turn, so the prefix is stable.
		assert.deepEqual(ageOutMessages(messages), out);
		assert.equal(ageOutMessages(out), out, "and an aged list is left alone");
	});
});

describe("a `!` command, as the model is sent it", () => {
	const view = "run=R7 exit_code=0 timed_out=false cancelled=false idle=false duration_ms=40\ntimeline_lines=2 shown=2 truncated=false\n--- timeline ---\n[0.01 out] ok\n[0.02 err] warn";
	const recorded = { role: "bashExecution", command: "make test", output: "ok\nwarn\n", timestamp: 10_000 };

	test("the plain bytes are swapped for the timeline the capture took", () => {
		const out = swapUserBash([recorded], [{ command: "shopt -s expand_aliases\nmake test", endedAt: 9_990, view }]);
		assert.equal(out[0]?.output, view);
		assert.equal(out[0]?.command, "make test", "the command is as the person typed it");
	});

	test("matched by when it ended and what it was; anything else is left exactly as recorded", () => {
		const messages = [recorded];
		// Another command, or the same one long ago.
		assert.equal(swapUserBash(messages, [{ command: "make lint", endedAt: 9_990, view }]), messages);
		assert.equal(swapUserBash(messages, [{ command: "make test", endedAt: 90_000, view }]), messages);
		assert.equal(swapUserBash(messages, []), messages);
		// Of two candidates, the nearer one.
		const two = swapUserBash(messages, [
			{ command: "make test", endedAt: 6_000, view: "far" },
			{ command: "make test", endedAt: 10_010, view },
		]);
		assert.equal(two[0]?.output, view);
	});
});

describe("settings from pi's own file", () => {
	test("a managedTools block sets the same knobs the variables do, under the environment", () => {
		const env: NodeJS.ProcessEnv = { PI_MANAGED_TOOLS_VERBOSITY: "quiet" };
		const applied = applySettings({ managedTools: { verbosity: "verbose", timeout: 300, unbuffer: false, preload: true, extraEnv: "STDBUF1=F", nonsense: 1, idle: null } }, env);
		// An exported variable wins for this run; everything else comes from the file.
		assert.equal(env.PI_MANAGED_TOOLS_VERBOSITY, "quiet");
		assert.equal(env.PI_MANAGED_TOOLS_TIMEOUT, "300");
		assert.equal(env.PI_MANAGED_TOOLS_UNBUFFER, "off");
		assert.equal(env.PI_MANAGED_TOOLS_PRELOAD, "on");
		assert.equal(env.PI_MANAGED_TOOLS_EXTRA_ENV, "STDBUF1=F");
		assert.equal(env.PI_MANAGED_TOOLS_IDLE, undefined);
		assert.deepEqual(applied.sort(), ["PI_MANAGED_TOOLS_EXTRA_ENV", "PI_MANAGED_TOOLS_PRELOAD", "PI_MANAGED_TOOLS_TIMEOUT", "PI_MANAGED_TOOLS_UNBUFFER"]);
	});

	test("no block, or a malformed one, changes nothing", () => {
		const env: NodeJS.ProcessEnv = {};
		assert.deepEqual(applySettings(undefined, env), []);
		assert.deepEqual(applySettings({ managedTools: "on" }, env), []);
		assert.deepEqual(applySettings({ managedTools: { verbosity: { nested: true }, timeout: Number.NaN, pty: "  " } }, env), []);
		assert.deepEqual(env, {});
		assert.ok(Object.values(SETTINGS_KEYS).every((name) => name.startsWith("PI_MANAGED_TOOLS_")));
	});
});
