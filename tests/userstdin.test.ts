/**
 * Input for the human's `!` commands, and their output while they run.
 *
 * The real path is pi's backend starting `busybox run --dir <root> --stdin <fifo>`; that
 * is exercised by the testbench (`user-wrap`, against the real binary). Here a stand-in
 * plays `run`: it reads the named pipe and appends to the capture files, which is all
 * this module relies on. Timings are shortened so a test takes milliseconds.
 */
import assert from "node:assert/strict";
import { chmodSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	askWhileRunning,
	describeWait,
	followRun,
	inputTitle,
	interactiveExec,
	openInputChannel,
	STDIN_TIMEOUT_EXIT,
	stdinTimeoutNotice,
	type AskUi,
	type LiveTarget,
	type ShellExec,
} from "../src/userstdin.ts";
import { DEFAULT_STDIN_TIMEOUT_SECONDS, DEFAULT_TIMEOUT_SECONDS, readStdinTimeout, readUserStdinEnabled, wrapCommand } from "../src/wrap.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8");

let temp: string;
/** A stand-in for the packaged binary's `mkfifo` applet: the system's own. */
let mkfifoOnly: string;

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "pi-userstdin-test-"));
	mkfifoOnly = join(temp, "busybox");
	writeFileSync(mkfifoOnly, '#!/bin/sh\n[ "$1" = mkfifo ] || exit 64\nshift\nexec mkfifo "$@"\n');
	chmodSync(mkfifoOnly, 0o755);
});

afterEach(() => {
	rmSync(temp, { recursive: true, force: true });
});

describe("the settings", () => {
	test("on unless switched off, in every spelling", () => {
		assert.equal(readUserStdinEnabled({}), true);
		for (const off of ["off", "0", "false", "no", " OFF "]) assert.equal(readUserStdinEnabled({ PI_MANAGED_TOOLS_USER_STDIN: off }), false);
		assert.equal(readUserStdinEnabled({ PI_MANAGED_TOOLS_USER_STDIN: "on" }), true);
	});

	test("the wrapper names the pipe and the private root, and leaves pruning to their owner", () => {
		const base = { busybox: "/agent/bin/busybox", shell: "/bin/bash", verbosity: "normal" as const, noEnv: true, passthrough: true, pty: "split" as const };
		const live = wrapCommand("read -r a", { ...base, stdinFile: "/tmp/x y/stdin", artifactDir: "/tmp/x y/runs" }) ?? "";
		assert.equal(live, "'/agent/bin/busybox' run -q --pty-split --dir '/tmp/x y/runs' --stdin '/tmp/x y/stdin' -- '/bin/bash' -c 'read -r a'");
		// Without them nothing changes: the shared root.
		assert.match(wrapCommand("ls", base) ?? "", /run -q --pty-split -- /);
		// On the live path the person's screen is fed from the files, so the view `run`
		// prints at exit can be the timeline — kept for the model.
		const forModel = wrapCommand("make", { ...base, passthrough: false, stdinFile: "/t/stdin", artifactDir: "/t/runs" }) ?? "";
		assert.equal(forModel, "'/agent/bin/busybox' run --timestamps --stamp-ns --max-bytes 48000 --pty-split --dir '/t/runs' --stdin '/t/stdin' -- '/bin/bash' -c 'make'");
	});

	test("a person gets five minutes to answer, longer than a program's two", () => {
		assert.equal(DEFAULT_STDIN_TIMEOUT_SECONDS, 300);
		assert.ok(DEFAULT_STDIN_TIMEOUT_SECONDS > DEFAULT_TIMEOUT_SECONDS);
		assert.equal(readStdinTimeout({}), 300);
		assert.equal(readStdinTimeout({ PI_MANAGED_TOOLS_STDIN_TIMEOUT: "600" }), 600);
		assert.equal(readStdinTimeout({ PI_MANAGED_TOOLS_STDIN_TIMEOUT: "45.9" }), 45);
		for (const off of ["0", "off", "none", "no", "false"]) assert.equal(readStdinTimeout({ PI_MANAGED_TOOLS_STDIN_TIMEOUT: off }), 0);
		// Not a setting at all: the default, never "wait for ever" by accident.
		assert.equal(readStdinTimeout({ PI_MANAGED_TOOLS_STDIN_TIMEOUT: "soon" }), 300);
		assert.equal(readStdinTimeout({ PI_MANAGED_TOOLS_STDIN_TIMEOUT: "-5" }), 300);
	});

	test("the wait is said in a person's words, and the notice says it was not a failure", () => {
		assert.equal(describeWait(300_000), "5m");
		assert.equal(describeWait(90_000), "1m 30s");
		assert.equal(describeWait(45_000), "45s");
		assert.match(stdinTimeoutNotice(300_000), /^\[stopped: the command waited 5m for input and none was typed\. It was not a failure of the command\./);
		assert.match(stdinTimeoutNotice(300_000), /PI_MANAGED_TOOLS_STDIN_TIMEOUT=<seconds> changes the wait; 0 removes it\.\]$/);
		assert.equal(STDIN_TIMEOUT_EXIT, 124);
	});

	test("the dialog's title is one short line that says what Esc means", () => {
		assert.equal(inputTitle("npm   init\n  -y"), "Input for: npm init -y  (Esc ends its input)");
		const long = inputTitle(`python3 -c '${"x".repeat(200)}'`);
		assert.ok(long.length < 80, long);
		assert.match(long, /… {2}\(Esc ends its input\)$/);
	});
});

describe("following a run's capture files", () => {
	test("bytes are shown as they are appended, a prompt with no newline included", () => {
		const root = join(temp, "runs");
		const seen: Buffer[] = [];
		const follower = followRun(root, (data) => seen.push(data));
		follower.poll();
		assert.equal(follower.started(), false, "no run directory yet");
		mkdirSync(join(root, "R1"), { recursive: true });
		writeFileSync(join(root, "R1", "stdout"), "building\n");
		follower.poll();
		assert.equal(follower.started(), true);
		assert.equal(text(seen), "building\n");
		assert.equal(follower.isMidLine(), false);
		appendFileSync(join(root, "R1", "stdout"), "Proceed? [y/N] ");
		writeFileSync(join(root, "R1", "stderr"), "warn\n");
		follower.poll();
		assert.equal(text(seen), "building\nProceed? [y/N] warn\n");
		appendFileSync(join(root, "R1", "stdout"), "\nyes");
		follower.poll();
		assert.equal(follower.isMidLine(), true, "the last byte shown left a line open");
		assert.ok(follower.lastOutputAt() > 0);
		// Nothing new: nothing emitted twice.
		const before = seen.length;
		follower.poll();
		assert.equal(seen.length, before);
		follower.close();
	});

	test("each chunk is its own buffer, so a later read cannot rewrite an earlier one", () => {
		const root = join(temp, "runs");
		mkdirSync(join(root, "R7"), { recursive: true });
		const seen: Buffer[] = [];
		const follower = followRun(root, (data) => seen.push(data));
		writeFileSync(join(root, "R7", "stdout"), "first\n");
		follower.poll();
		appendFileSync(join(root, "R7", "stdout"), "SECOND\n");
		follower.poll();
		assert.deepEqual(seen.map((chunk) => chunk.toString()), ["first\n", "SECOND\n"]);
		follower.close();
	});
});

describe("the pipe", () => {
	test("what is sent reaches a reader, and ending it is end-of-file", async () => {
		const channel = openInputChannel({ busybox: mkfifoOnly, withInput: true, base: temp });
		assert.ok(channel?.stdinFile);
		// Private: the pipe carries what a person types.
		assert.equal(statSync(channel.stdinFile).mode & 0o077, 0);
		assert.ok(statSync(channel.stdinFile).isFIFO());
		const got: Buffer[] = [];
		const ended = new Promise<void>((resolve) => {
			createReadStream(channel.stdinFile as string)
				.on("data", (data) => got.push(data as Buffer))
				.on("end", () => resolve());
		});
		assert.equal(channel.send("y\n"), true);
		assert.equal(channel.send("alice\n"), true);
		channel.end();
		assert.equal(channel.send("too late\n"), false, "nothing is accepted after the end");
		await ended;
		assert.equal(text(got), "y\nalice\n");
		channel.dispose();
		assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith("pi-user-run-")), []);
	});

	test("with nobody to type there is no pipe, only the private root", () => {
		const channel = openInputChannel({ busybox: mkfifoOnly, withInput: false, base: temp });
		assert.ok(channel);
		assert.equal(channel.stdinFile, undefined);
		assert.match(channel.artifactDir, /pi-user-run-[^/]+\/runs$/);
		assert.equal(channel.send("x\n"), false);
		channel.dispose();
	});

	test("when the pipe cannot be made nothing is left behind and the caller is told", () => {
		assert.equal(openInputChannel({ busybox: join(temp, "no-such-binary"), withInput: true, base: temp }), undefined);
		assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith("pi-user-run-")), []);
	});
});

/** A person at the dialog: answers in order, `undefined` is Esc, and waits when out of answers. */
function person(answers: Array<string | undefined>): AskUi & { asked: string[]; notices: string[] } {
	const asked: string[] = [];
	const notices: string[] = [];
	return {
		asked,
		notices,
		notify: (message) => void notices.push(message),
		input: (title, _placeholder, options) => {
			asked.push(title);
			if (answers.length > 0) return Promise.resolve(answers.shift());
			return new Promise((resolve) => options?.signal?.addEventListener("abort", () => resolve(undefined), { once: true }));
		},
	};
}

describe("when the dialog is offered", () => {
	const quiet = { promptQuietMs: 30, silentQuietMs: 200, answeredQuietMs: 80 };

	test("soon after output stops on an unfinished line, and not while it is still arriving", async () => {
		const ui = person(["y"]);
		const sent: string[] = [];
		let lastAt = Date.now();
		const done = new AbortController();
		const answered: number[] = [];
		const asking = askWhileRunning({
			ui,
			title: "t",
			channel: { send: (line) => (sent.push(line), true), end: () => {} },
			follower: { lastOutputAt: () => lastAt, isMidLine: () => true },
			done: done.signal,
			onAnswered: () => answered.push(Date.now()),
			...quiet,
		});
		// Output keeps arriving for a while: no dialog yet.
		for (let i = 0; i < 4; i++) {
			await sleep(15);
			lastAt = Date.now();
			assert.equal(ui.asked.length, 0, "not while the command is printing");
		}
		await sleep(80);
		assert.equal(ui.asked.length >= 1, true, "once it has gone quiet at a prompt");
		assert.deepEqual(sent, ["y\n"]);
		assert.equal(answered.length, 1, "the prompt's line is ended on screen");
		done.abort();
		await asking;
	});

	test("a command that printed nothing is given longer before it is assumed to be waiting", async () => {
		const ui = person([]);
		const done = new AbortController();
		const asking = askWhileRunning({
			ui,
			title: "t",
			channel: { send: () => true, end: () => {} },
			follower: { lastOutputAt: () => 0, isMidLine: () => false },
			done: done.signal,
			onAnswered: () => {},
			...quiet,
		});
		await sleep(90);
		assert.equal(ui.asked.length, 0, "a quick command never sees the dialog");
		await sleep(180);
		assert.equal(ui.asked.length, 1, "a silent one does, eventually");
		done.abort();
		await asking;
	});

	test("Esc ends the input and the dialog is not offered again", async () => {
		const ui = person([undefined]);
		let ended = 0;
		const done = new AbortController();
		await askWhileRunning({
			ui,
			title: "t",
			channel: { send: () => true, end: () => void ended++ },
			follower: { lastOutputAt: () => 0, isMidLine: () => true },
			done: done.signal,
			onAnswered: () => {},
			...quiet,
		});
		assert.equal(ended, 1);
		assert.equal(ui.asked.length, 1);
	});

	test("a line typed with no prompt showing adds no line break of its own", async () => {
		const ui = person(["one", "two", undefined]);
		const sent: string[] = [];
		let breaks = 0;
		const done = new AbortController();
		await askWhileRunning({
			ui,
			title: "t",
			channel: { send: (line) => (sent.push(line), true), end: () => {} },
			// `cat`: nothing printed mid-line, ever.
			follower: { lastOutputAt: () => 0, isMidLine: () => false },
			done: done.signal,
			onAnswered: () => void breaks++,
			...quiet,
		});
		assert.deepEqual(sent, ["one\n", "two\n"]);
		assert.equal(breaks, 0);
	});

	test("a question nobody answers in time is a timeout, not end of input", async () => {
		// This UI ignores the timeout option, so the wait is the module's own clock.
		const ui = person([]);
		const options: Array<{ timeout?: number } | undefined> = [];
		const ask = ui.input;
		ui.input = (title, placeholder, opts) => (options.push(opts), ask(title, placeholder, opts));
		let ended = 0;
		let timeouts = 0;
		const done = new AbortController();
		const started = Date.now();
		await askWhileRunning({
			ui,
			title: "t",
			channel: { send: () => true, end: () => void ended++ },
			follower: { lastOutputAt: () => 0, isMidLine: () => true },
			done: done.signal,
			onAnswered: () => {},
			inputTimeoutMs: 120,
			onTimeout: () => void timeouts++,
			...quiet,
		});
		const took = Date.now() - started;
		assert.equal(timeouts, 1);
		// Not EOF: a `[Y/n]` that read end-of-file would take yes for an answer nobody gave.
		assert.equal(ended, 0, "the input is not ended; the caller stops the command");
		assert.equal(ui.asked.length, 1, "and the dialog is not offered again");
		assert.ok(took >= 140 && took < 600, `the wait ran from when the dialog opened (${took}ms)`);
		// pi is handed the same wait, which is what draws the countdown in the title.
		assert.equal(options[0]?.timeout, 120);
	});

	test("a dialog pi itself timed out counts the same, and an early Esc does not", async () => {
		const run = async (dismissAfterMs: number) => {
			let ended = 0;
			let timeouts = 0;
			const ui: AskUi = { input: () => new Promise((resolve) => setTimeout(() => resolve(undefined), dismissAfterMs)) };
			await askWhileRunning({
				ui,
				title: "t",
				channel: { send: () => true, end: () => void ended++ },
				follower: { lastOutputAt: () => 0, isMidLine: () => true },
				done: new AbortController().signal,
				onAnswered: () => {},
				inputTimeoutMs: 1_000,
				onTimeout: () => void timeouts++,
				...quiet,
			});
			return { ended, timeouts };
		};
		// pi's countdown reached zero a moment before this module's own clock would have.
		assert.deepEqual(await run(900), { ended: 0, timeouts: 1 });
		// The person pressed Esc straight away: that is "no more input".
		assert.deepEqual(await run(20), { ended: 1, timeouts: 0 });
	});

	test("with the wait off a question is never timed", async () => {
		const ui = person([]);
		const seen: Array<{ timeout?: number } | undefined> = [];
		const ask = ui.input;
		ui.input = (title, placeholder, opts) => (seen.push(opts), ask(title, placeholder, opts));
		let timeouts = 0;
		const done = new AbortController();
		const asking = askWhileRunning({
			ui,
			title: "t",
			channel: { send: () => true, end: () => {} },
			follower: { lastOutputAt: () => 0, isMidLine: () => true },
			done: done.signal,
			onAnswered: () => {},
			inputTimeoutMs: 0,
			onTimeout: () => void timeouts++,
			...quiet,
		});
		await sleep(200);
		assert.equal(timeouts, 0);
		assert.equal(seen[0]?.timeout, undefined, "no countdown is asked for");
		done.abort();
		await asking;
	});

	test("a line that cannot be delivered is said, not dropped in silence", async () => {
		const ui = person(["y"]);
		let ended = 0;
		const done = new AbortController();
		await askWhileRunning({
			ui,
			title: "t",
			channel: { send: () => false, end: () => void ended++ },
			follower: { lastOutputAt: () => 0, isMidLine: () => true },
			done: done.signal,
			onAnswered: () => assert.fail("nothing was delivered"),
			...quiet,
		});
		assert.match(ui.notices[0] ?? "", /not reading its input/);
		assert.equal(ended, 1);
	});
});

/**
 * pi's backend with a stand-in for `run`: the "wrapped command" is the live target as
 * JSON, and the guest is a function of the lines it reads.
 */
function fakeRun(guest: (io: { print(text: string): void; readLine(): Promise<string | undefined> }) => Promise<number>, exitPrint = "CAPTURE PRINTED AGAIN AT EXIT\n"): ShellExec {
	return {
		async exec(command, _cwd, options) {
			const live = JSON.parse(command) as LiveTarget & { fail?: boolean };
			if (live.fail) {
				options.onData(Buffer.from("run: cannot allocate a pty: Operation not permitted\n"));
				return { exitCode: 2 };
			}
			const runDir = join(live.artifactDir, "R1");
			mkdirSync(runDir, { recursive: true });
			writeFileSync(join(runDir, "stdout"), "");
			const lines: string[] = [];
			let ended = live.stdinFile === undefined;
			let wake = () => {};
			let input: ReturnType<typeof createReadStream> | undefined;
			if (live.stdinFile) {
				let pending = "";
				input = createReadStream(live.stdinFile, "utf8");
				input
					// The folder is gone by the time a quick guest's stream would have opened.
					.on("error", () => {})
					.on("data", (data) => {
						pending += data;
						for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
							lines.push(pending.slice(0, at));
							pending = pending.slice(at + 1);
						}
						wake();
					})
					.on("end", () => {
						ended = true;
						wake();
					});
			}
			const exitCode = await guest({
				print: (out) => appendFileSync(join(runDir, "stdout"), out),
				readLine: async () => {
					while (lines.length === 0 && !ended) await new Promise<void>((resolve) => (wake = resolve));
					return lines.shift();
				},
			});
			input?.destroy();
			// What `run -q` does when the command exits: the capture, once more.
			options.onData(Buffer.from(exitPrint));
			return { exitCode };
		},
	};
}

describe("a `!` command a person can answer", () => {
	const fast = { pollMs: 5, promptQuietMs: 30, silentQuietMs: 150, answeredQuietMs: 60 };
	const fallback: ShellExec["exec"] = async (command, _cwd, options) => {
		options.onData(Buffer.from(`fallback ran: ${command}`));
		return { exitCode: 0 };
	};
	const wrap = (_command: string, live: LiveTarget) => JSON.stringify(live);

	test("the prompt is shown before it is answered, the answer arrives, and the status is the command's", async () => {
		const ui = person(["y"]);
		const shown: string[] = [];
		const views: Array<{ command: string; view: string; notice?: string }> = [];
		// What was on screen at the moment the dialog opened.
		let onScreenWhenAsked: string | undefined;
		const ask = ui.input;
		ui.input = (...args) => {
			onScreenWhenAsked ??= shown.join("");
			return ask(...args);
		};
		const exec = interactiveExec({
			local: fakeRun(async ({ print, readLine }) => {
				print("building\n");
				print("Proceed? [y/N] ");
				const answer = await readLine();
				print(`answer=[${answer}]\n`);
				return 3;
			}),
			fallback,
			busybox: mkfifoOnly,
			wrap,
			ui,
			base: temp,
			...fast,
			onView: (view) => views.push(view),
		});
		const result = await exec("deploy", "/work", { onData: (data) => shown.push(data.toString()) });
		assert.equal(result.exitCode, 3);
		assert.equal(shown.join(""), "building\nProceed? [y/N] \nanswer=[y]\n");
		// What `run` printed at exit never reaches the screen, and is handed over whole:
		// with a timeline-taking wrapper that is the model's view of this command.
		assert.deepEqual(views, [{ command: "deploy", view: "CAPTURE PRINTED AGAIN AT EXIT\n", notice: undefined }]);
		assert.deepEqual(ui.asked, ["Input for: deploy  (Esc ends its input)"]);
		assert.equal(onScreenWhenAsked, "building\nProceed? [y/N] ", "the question was on screen before the dialog opened");
		// The exit-time copy of the capture is dropped, and nothing is left on disk.
		assert.ok(!shown.some((out) => out.includes("PRINTED AGAIN")));
		assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith("pi-user-run-")), []);
	});

	test("what is typed is never added to the output, which the session records", async () => {
		const ui = person(["hunter2"]);
		const shown: Buffer[] = [];
		const exec = interactiveExec({
			local: fakeRun(async ({ print, readLine }) => {
				print("Password: ");
				print((await readLine()) === "hunter2" ? "ok\n" : "denied\n");
				return 0;
			}),
			fallback,
			busybox: mkfifoOnly,
			wrap,
			ui,
			base: temp,
			...fast,
		});
		await exec("sudo true", "/work", { onData: (data) => shown.push(data) });
		assert.equal(text(shown), "Password: \nok\n");
		assert.ok(!text(shown).includes("hunter2"));
	});

	test("Esc ends the input: the guest reads end-of-file and carries on", async () => {
		const ui = person([undefined]);
		const shown: Buffer[] = [];
		const exec = interactiveExec({
			local: fakeRun(async ({ print, readLine }) => {
				print("really? ");
				const answer = await readLine();
				print(answer === undefined ? "no answer\n" : `answer=${answer}\n`);
				return 1;
			}),
			fallback,
			busybox: mkfifoOnly,
			wrap,
			ui,
			base: temp,
			...fast,
		});
		const result = await exec("rm -i x", "/work", { onData: (data) => shown.push(data) });
		assert.equal(result.exitCode, 1);
		assert.equal(text(shown), "really? no answer\n");
	});

	test("with no UI stdin is empty, as it always was, and the output is still live", async () => {
		const shown: Buffer[] = [];
		const exec = interactiveExec({
			local: fakeRun(async ({ print, readLine }) => {
				print("q? ");
				print(`x=[${(await readLine()) ?? ""}]\n`);
				return 0;
			}),
			fallback,
			busybox: mkfifoOnly,
			wrap: (_command, live) => {
				assert.equal(live.stdinFile, undefined, "no pipe is offered when nobody can type");
				return JSON.stringify(live);
			},
			base: temp,
			...fast,
		});
		await exec("ask", "/work", { onData: (data) => shown.push(data) });
		assert.equal(text(shown), "q? x=[]\n");
	});

	test("a quick command never sees the dialog", async () => {
		const ui = person([]);
		const shown: Buffer[] = [];
		const exec = interactiveExec({
			local: fakeRun(async ({ print }) => {
				print("hello\n");
				return 0;
			}),
			fallback,
			busybox: mkfifoOnly,
			wrap,
			ui,
			base: temp,
			...fast,
		});
		await exec("echo hello", "/work", { onData: (data) => shown.push(data) });
		assert.equal(text(shown), "hello\n");
		assert.deepEqual(ui.asked, []);
	});

	test("when `run` never starts the command, its own words are shown instead of nothing", async () => {
		const shown: Buffer[] = [];
		const exec = interactiveExec({
			local: fakeRun(async () => 0),
			fallback,
			busybox: mkfifoOnly,
			wrap: (_command, live) => JSON.stringify({ ...live, fail: true }),
			ui: person([]),
			base: temp,
			...fast,
		});
		const result = await exec("ls", "/work", { onData: (data) => shown.push(data) });
		assert.equal(result.exitCode, 2);
		assert.match(text(shown), /cannot allocate a pty/);
	});

	test("a question left unanswered stops the command, says so in its output, and exits like timeout(1)", async () => {
		const ui = person([]);
		let wasKilled = false;
		// pi's backend: killed through the signal, it reports an abort by throwing.
		const local: ShellExec = {
			exec(command, _cwd, execOptions) {
				const live = JSON.parse(command) as LiveTarget;
				mkdirSync(join(live.artifactDir, "R1"), { recursive: true });
				writeFileSync(join(live.artifactDir, "R1", "stdout"), "installing\nDo you want to continue? [Y/n] ");
				return new Promise((_resolve, reject) => {
					execOptions.signal?.addEventListener("abort", () => {
						wasKilled = true;
						reject(new Error("aborted"));
					});
				});
			},
		};
		const shown: Buffer[] = [];
		const started = Date.now();
		const exec = interactiveExec({ local, fallback, busybox: mkfifoOnly, wrap, ui, base: temp, ...fast, inputTimeoutMs: 150 });
		const result = await exec("apt upgrade", "/work", { onData: (data) => shown.push(data) });
		const took = Date.now() - started;
		assert.equal(wasKilled, true, "stopped, never answered for: [Y/n] must not read end-of-file as yes");
		assert.deepEqual(result, { exitCode: 124 });
		assert.equal(
			text(shown),
			"installing\nDo you want to continue? [Y/n] \n" +
				"[stopped: the command waited 0s for input and none was typed. It was not a failure of the command. PI_MANAGED_TOOLS_STDIN_TIMEOUT=<seconds> changes the wait; 0 removes it.]\n",
		);
		assert.ok(took >= 150 && took < 1_000, `it waited the whole time first (${took}ms)`);
		assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith("pi-user-run-")), []);
	});

	test("the person's own Esc on a waiting command is still theirs: the abort is passed up", async () => {
		const ui = person([]);
		const local: ShellExec = {
			exec(command, _cwd, execOptions) {
				const live = JSON.parse(command) as LiveTarget;
				mkdirSync(join(live.artifactDir, "R1"), { recursive: true });
				writeFileSync(join(live.artifactDir, "R1", "stdout"), "name? ");
				return new Promise((_resolve, reject) => execOptions.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
			},
		};
		const outer = new AbortController();
		const shown: Buffer[] = [];
		const exec = interactiveExec({ local, fallback, busybox: mkfifoOnly, wrap, ui, base: temp, ...fast, inputTimeoutMs: 5_000 });
		setTimeout(() => outer.abort(), 100);
		await assert.rejects(exec("ask", "/work", { onData: (data) => shown.push(data), signal: outer.signal }), /aborted/);
		assert.equal(text(shown), "name? ", "no timeout notice: nobody timed out");
	});

	test("the old path is used when the pipe cannot be made, or the command is not wrapped", async () => {
		const shown: Buffer[] = [];
		const noPipe = interactiveExec({ local: fakeRun(async () => 0), fallback, busybox: join(temp, "missing"), wrap, ui: person([]), base: temp });
		await noPipe("ls", "/work", { onData: (data) => shown.push(data) });
		const escaped = interactiveExec({ local: fakeRun(async () => 0), fallback, busybox: mkfifoOnly, wrap: () => undefined, ui: person([]), base: temp });
		await escaped("command ls", "/work", { onData: (data) => shown.push(data) });
		assert.equal(text(shown), "fallback ran: lsfallback ran: command ls");
		assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith("pi-user-run-")), []);
	});

	test("a command stopped from outside still has its folder and its dialog cleaned up", async () => {
		const ui = person([]);
		const failing: ShellExec = {
			async exec(command) {
				const live = JSON.parse(command) as LiveTarget;
				mkdirSync(join(live.artifactDir, "R1"), { recursive: true });
				writeFileSync(join(live.artifactDir, "R1", "stdout"), "partial ");
				await sleep(120);
				throw new Error("aborted");
			},
		};
		const shown: Buffer[] = [];
		const exec = interactiveExec({ local: failing, fallback, busybox: mkfifoOnly, wrap, ui, base: temp, ...fast });
		await assert.rejects(exec("sleep 99", "/work", { onData: (data) => shown.push(data) }), /aborted/);
		assert.equal(text(shown), "partial ", "what it printed before the stop was shown");
		assert.equal(ui.asked.length, 1, "the dialog had opened on the unfinished line, and was dismissed");
		assert.equal(existsSync(join(temp, "runs")), false);
		assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith("pi-user-run-")), []);
	});
});
