/**
 * The live view of a running command (src/live.ts), without a binary.
 *
 * A run folder is stood in for by a temp folder with `stdout` and `stderr` files that the
 * test appends to; the real thing — `busybox run` writing them while a command runs, and
 * pi's bash tool drawing the result — is the testbench's `live` scenario.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { liveEnabled, liveHandshake, LiveTail, startLiveFeed } from "../src/live.ts";
import { followRun } from "../src/userstdin.ts";
import { wrapCommand } from "../src/wrap.ts";

let temp: string;
beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "pi-live-test-"));
});
afterEach(() => {
	rmSync(temp, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the handshake", () => {
	test("the line it gives a shell writes that shell's BUSYBOX_RUN_DIR where only this call looks", () => {
		const handshake = liveHandshake();
		assert.ok(handshake);
		try {
			assert.equal(handshake.runDir(), undefined, "nothing yet");
			const runDir = join(temp, "R7");
			mkdirSync(runDir);
			execFileSync("sh", ["-c", `${handshake.prelude}echo ran`], { env: { ...process.env, BUSYBOX_RUN_DIR: runDir } });
			assert.equal(readFileSync(handshake.file, "utf-8"), `${runDir}\n`);
			assert.equal(handshake.runDir(), runDir);
		} finally {
			handshake.cleanup();
		}
		assert.equal(existsSync(dirname(handshake.file)), false, "its folder is removed");
	});

	test("an unset variable, a relative path or a folder that is not there is not a run folder", () => {
		const handshake = liveHandshake();
		assert.ok(handshake);
		try {
			// An older build does not export the variable: the file holds an empty line.
			execFileSync("sh", ["-c", `unset BUSYBOX_RUN_DIR; ${handshake.prelude}true`]);
			assert.equal(handshake.runDir(), undefined);
			writeFileSync(handshake.file, "relative/R1\n");
			assert.equal(handshake.runDir(), undefined);
			writeFileSync(handshake.file, `${join(temp, "gone")}\n`);
			assert.equal(handshake.runDir(), undefined);
		} finally {
			handshake.cleanup();
		}
	});

	test("a failed handshake write leaves the command's own exit status alone", () => {
		const handshake = liveHandshake();
		assert.ok(handshake);
		handshake.cleanup();
		let status = 0;
		let stderr = "";
		try {
			execFileSync("sh", ["-c", `${handshake.prelude}echo still ran; exit 7`], { stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			status = (error as { status: number }).status;
			stderr = String((error as { stderr: Buffer }).stderr);
		}
		assert.equal(status, 7);
		assert.equal(stderr, "", "and it says nothing on the command's stderr");
	});

	test("there is none on Windows, and a switch turns the live view off", () => {
		assert.equal(liveHandshake("win32"), undefined);
		assert.equal(liveEnabled({}), true);
		assert.equal(liveEnabled({ PI_MANAGED_TOOLS_LIVE: "off" }), false);
	});

	test("the wrapper puts it at the very front of the guest script, and not in a person's own view", () => {
		const base = { busybox: "/bin/busybox", shell: "/bin/bash", verbosity: "normal" as const, noEnv: true, reportShell: true };
		const wrapped = wrapCommand("make test", { ...base, livePrelude: "LIVE; " }) ?? "";
		assert.match(wrapped, / -c 'LIVE; trap .* EXIT; make test'$/);
		assert.doesNotMatch(wrapCommand("make test", { ...base, passthrough: true, livePrelude: "LIVE; " }) ?? "", /LIVE/);
		assert.doesNotMatch(wrapCommand("make test", base) ?? "", /LIVE/);
	});
});

describe("what is on screen", () => {
	test("terminal line ends, and a redrawn line shows only its last drawing", () => {
		const tail = new LiveTail();
		tail.push("one\r\ntwo\r\n");
		tail.push(" 10%\r 55%\r100%\r\n");
		tail.push("Proceed? [y/N] ");
		assert.equal(tail.view(), "one\ntwo\n100%\nProceed? [y/N] ");
	});

	test("a cursor parked at the start of the line hides nothing", () => {
		const tail = new LiveTail();
		tail.push("downloading 40%\r");
		assert.equal(tail.view(), "downloading 40%");
	});

	test("only the newest part is kept, cut at a line, and it says so", () => {
		const tail = new LiveTail(200);
		for (let line = 1; line <= 100; line++) tail.push(`line ${line}\n`);
		const view = tail.view();
		assert.match(view, /^… \(earlier output is in the capture\)\nline \d+\n/);
		assert.match(view, /line 100\n$/);
		assert.ok(view.length < 300, `kept ${view.length} characters`);
		assert.doesNotMatch(view, /line 1\n/);
	});
});

describe("the feed", () => {
	test("waits for the run folder, then shows each stream as it grows, and stops clean", async () => {
		const handshake = liveHandshake();
		assert.ok(handshake);
		const shown: string[] = [];
		const feed = startLiveFeed({ handshake, onText: (text) => shown.push(text), intervalMs: 10 });
		await wait(40);
		assert.deepEqual(shown, [], "no folder yet: nothing to show");

		const runDir = join(temp, "R3");
		mkdirSync(runDir);
		writeFileSync(join(runDir, "stdout"), "first\n");
		writeFileSync(handshake.file, `${runDir}\n`);
		await wait(60);
		assert.equal(shown.at(-1), "first\n");

		writeFileSync(join(runDir, "stderr"), "warning: careful\n");
		appendFileSync(join(runDir, "stdout"), "Password: ");
		await wait(60);
		assert.match(shown.at(-1) ?? "", /first\n/);
		assert.match(shown.at(-1) ?? "", /warning: careful\n/);
		assert.match(shown.at(-1) ?? "", /Password: /);

		const count = shown.length;
		await wait(60);
		assert.equal(shown.length, count, "nothing new, nothing sent");

		// What arrives between the last tick and the end is not lost.
		appendFileSync(join(runDir, "stdout"), "\ndone\n");
		feed.stop();
		assert.match(shown.at(-1) ?? "", /done\n$/);
		assert.equal(existsSync(handshake.file), false);
		appendFileSync(join(runDir, "stdout"), "after\n");
		await wait(40);
		assert.doesNotMatch(shown.at(-1) ?? "", /after/, "stopped means stopped");
	});

	test("two streams that grew between two reads are shown in the order they were written", () => {
		// Seen in a real session: `echo warn >&2; printf 'Proceed? [y/N] '` drew
		// "Proceed? [y/N] warn" while it ran, stdout always being read first.
		const read = (name: string, stderrAt: number, stdoutAt: number) => {
			const runDir = join(temp, name);
			mkdirSync(runDir);
			writeFileSync(join(runDir, "stdout"), "Proceed? [y/N] ");
			writeFileSync(join(runDir, "stderr"), "warn\n");
			utimesSync(join(runDir, "stderr"), stderrAt, stderrAt);
			utimesSync(join(runDir, "stdout"), stdoutAt, stdoutAt);
			const seen: string[] = [];
			const follower = followRun(() => runDir, (data, stream) => seen.push(`${stream}:${data.toString()}`));
			follower.poll();
			const midLine = follower.isMidLine();
			follower.close();
			return { seen, midLine };
		};
		const warnedFirst = read("R5", 1_700_000_000, 1_700_000_000.5);
		assert.deepEqual(warnedFirst.seen, ["stderr:warn\n", "stdout:Proceed? [y/N] "]);
		assert.equal(warnedFirst.midLine, true, "the call is waiting at a prompt, and looks it");
		const askedFirst = read("R6", 1_700_000_000.5, 1_700_000_000);
		assert.deepEqual(askedFirst.seen, ["stdout:Proceed? [y/N] ", "stderr:warn\n"]);
		// A clock too coarse to tell them apart: stdout first, as it always was.
		assert.deepEqual(read("R7", 1_700_000_000, 1_700_000_000).seen, ["stdout:Proceed? [y/N] ", "stderr:warn\n"]);
	});

	test("a view that throws stops the feed, not the command", async () => {
		const handshake = liveHandshake();
		assert.ok(handshake);
		const runDir = join(temp, "R4");
		mkdirSync(runDir);
		writeFileSync(join(runDir, "stdout"), "x\n");
		writeFileSync(handshake.file, `${runDir}\n`);
		let calls = 0;
		const feed = startLiveFeed({
			handshake,
			onText: () => {
				calls++;
				throw new Error("the screen is gone");
			},
			intervalMs: 10,
		});
		await wait(50);
		appendFileSync(join(runDir, "stdout"), "y\n");
		await wait(50);
		assert.equal(calls, 1);
		feed.stop();
	});
});
