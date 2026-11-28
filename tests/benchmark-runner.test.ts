/**
 * The treadmill's session runner: everything a session prints is kept, however much.
 *
 * `scripts/benchmark-pi.mjs` used to spawn pi with `spawnSync(…, { encoding: "utf-8" })`
 * and no `maxBuffer` — Node's default of 1 MiB. A session whose event stream passed that
 * was killed by the harness mid-turn and written up as a provider crash. These tests run
 * a stand-in for pi (it prints a known number of bytes of JSON events, then `agent_end`),
 * once the old way and once through `runSession`, so both the cause and the fix are
 * pinned — and so is the claim that nothing else about the session changed.
 *
 * No model is involved: the stand-in is a node script.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

type SessionResult = { status: number | null; signal: string | null; error?: Error & { code?: string }; stdout: string; stderr: string };
type Runner = {
	runSession: (options: { command?: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; transcript: string; timeoutMs?: number }) => SessionResult;
	describeFailure: (result: Partial<SessionResult>) => string;
	SESSION_TIMEOUT_MS: number;
};

// A computed specifier: the script is plain JavaScript with no declaration file.
const scriptUrl = new URL("../scripts/benchmark-pi.mjs", import.meta.url).href;
const bench: Runner = await import(scriptUrl);

const MIB = 1024 * 1024;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The stand-in session. FAKE_MODE picks what it does:
 *  - `stream`: FAKE_BYTES of JSON events (FAKE_LINE bytes each), then `agent_end`;
 *  - `observe`: one JSON line saying what a session can see of its own surroundings;
 *  - `hang`: a line, then nothing, until it is stopped.
 * Like pi, it exits 143 on SIGTERM.
 */
const FAKE_PI = `#!/usr/bin/env node
const fs = require("node:fs");
process.on("SIGTERM", () => process.exit(143));
const mode = process.env.FAKE_MODE ?? "stream";
if (mode === "observe") {
	let stdinBytes = 0;
	process.stdin.on("data", (chunk) => (stdinBytes += chunk.length));
	process.stdin.on("end", () => {
		const kind = (fd) => { const s = fs.fstatSync(fd); return s.isFIFO() || s.isSocket() ? "pipe" : s.isFile() ? "file" : s.isCharacterDevice() ? "device" : "other"; };
		process.stderr.write("stderr line\\n");
		process.stdout.write(JSON.stringify({
			argv: process.argv.slice(2),
			cwd: process.cwd(),
			env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("PI_") || name === "FAKE_MODE").sort()),
			stdinBytes,
			stdinAtEof: true,
			isTTY: [Boolean(process.stdin.isTTY), Boolean(process.stdout.isTTY), Boolean(process.stderr.isTTY)],
			kinds: [kind(0), kind(1), kind(2)],
		}) + "\\n", () => process.exit(0));
	});
} else if (mode === "hang") {
	process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
	setInterval(() => {}, 1000);
} else {
	const total = Number(process.env.FAKE_BYTES ?? 0);
	const width = Number(process.env.FAKE_LINE ?? 900);
	const line = JSON.stringify({ type: "message_update", text: "x".repeat(width) }) + "\\n";
	let sent = 0;
	const pump = () => {
		while (sent + line.length <= total) {
			sent += line.length;
			if (!process.stdout.write(line)) return process.stdout.once("drain", pump);
		}
		if (process.env.FAKE_STDERR) process.stderr.write(process.env.FAKE_STDERR + "\\n");
		process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n", () => process.exit(Number(process.env.FAKE_EXIT ?? 0)));
	};
	pump();
}
`;

let temp: string;
let fake: string;

beforeEach(() => {
	temp = realpathSync(mkdtempSync(join(tmpdir(), "pi-bench-runner-test-")));
	fake = join(temp, "pi");
	writeFileSync(fake, FAKE_PI);
	chmodSync(fake, 0o755);
});

afterEach(() => {
	rmSync(temp, { recursive: true, force: true });
});

const ARGS = ["--no-session", "--mode", "json", "-p", "the task prompt"];
const envFor = (extra: NodeJS.ProcessEnv) => ({ ...process.env, ...extra });

/** The call as it was committed: output buffered through a pipe, Node's default limit. */
function oldWay(extra: NodeJS.ProcessEnv) {
	return spawnSync(fake, ARGS, { encoding: "utf-8", cwd: temp, timeout: 30_000, env: envFor(extra) });
}

/** The same session through the runner. */
function newWay(extra: NodeJS.ProcessEnv, name = "bench.jsonl", timeoutMs = 30_000) {
	const transcript = join(temp, name);
	return { transcript, ...bench.runSession({ command: fake, args: ARGS, cwd: temp, env: envFor(extra), transcript, timeoutMs }) };
}

describe("the cause: a session that prints more than 1 MiB", () => {
	test("the old spawn kills it mid-stream and the capture stops just past the limit", () => {
		const old = oldWay({ FAKE_BYTES: String(3 * MIB) });
		// What the treadmill notes called a provider crash: the harness's own buffer.
		assert.equal((old.error as { code?: string } | undefined)?.code, "ENOBUFS");
		assert.ok(old.stdout.length > MIB && old.stdout.length < MIB + 256 * 1024, `captured ${old.stdout.length} bytes`);
		assert.ok(!old.stdout.includes('"agent_end"'), "the session never got to say it had finished");
		// Killed, not finished: status 143 (its SIGTERM handler) or 1 (EPIPE on the closed pipe).
		assert.notEqual(old.status, 0);
	});

	test("the runner keeps all of it, and the session ends on its own terms", () => {
		const run = newWay({ FAKE_BYTES: String(3 * MIB) });
		assert.equal(run.error, undefined);
		assert.equal(run.status, 0);
		assert.equal(run.signal, null);
		assert.ok(run.stdout.length > 3 * MIB - 1024 && run.stdout.length <= 3 * MIB + 64, `captured ${run.stdout.length} bytes`);
		assert.ok(run.stdout.endsWith('{"type":"agent_end"}\n'));
		// Every line is a whole event: nothing was cut inside one.
		for (const line of run.stdout.trimEnd().split("\n")) JSON.parse(line);
		// The transcript on disk is the text that is graded, byte for byte.
		assert.equal(readFileSync(run.transcript, "utf-8"), run.stdout);
	});

	test("there is no size at which it starts failing: 16 MiB, and one event of 400 KB", () => {
		const big = newWay({ FAKE_BYTES: String(16 * MIB) }, "big.jsonl");
		assert.equal(big.status, 0);
		assert.ok(big.stdout.length > 16 * MIB - 1024);
		assert.ok(big.stdout.endsWith('{"type":"agent_end"}\n'));
		// Real transcripts carry single events of 300 KB (a whole message history in one line).
		const wide = newWay({ FAKE_BYTES: String(2 * MIB), FAKE_LINE: "400000" }, "wide.jsonl");
		assert.equal(wide.status, 0);
		assert.ok(wide.stdout.split("\n").some((line) => line.length > 400_000));
		assert.ok(wide.stdout.endsWith('{"type":"agent_end"}\n'));
	});
});

describe("no effect on a session the old spawn handled", () => {
	test("below the limit the captured bytes are identical, old way and new", () => {
		for (const bytes of [0, 1_000, 200_000, 900_000, MIB - 4096]) {
			const old = oldWay({ FAKE_BYTES: String(bytes) });
			const run = newWay({ FAKE_BYTES: String(bytes) }, `under-${bytes}.jsonl`);
			assert.equal(old.error, undefined, `${bytes}: the old spawn had no trouble`);
			assert.equal(sha(run.stdout), sha(old.stdout), `${bytes} bytes: same transcript`);
			assert.equal(run.stdout.length, old.stdout.length);
			assert.equal(run.status, old.status);
		}
	});

	test("a session's own exit status and stderr come back as before", () => {
		const old = oldWay({ FAKE_BYTES: "5000", FAKE_EXIT: "7", FAKE_STDERR: "Error: provider said no" });
		const run = newWay({ FAKE_BYTES: "5000", FAKE_EXIT: "7", FAKE_STDERR: "Error: provider said no" });
		assert.equal(run.status, 7);
		assert.equal(run.status, old.status);
		assert.equal(run.stderr, old.stderr);
		assert.equal(run.stderr, "Error: provider said no\n");
		// Kept beside the transcript when it says something, and not when it does not.
		assert.equal(readFileSync(`${run.transcript}.stderr`, "utf-8"), run.stderr);
		const quiet = newWay({ FAKE_BYTES: "5000" }, "quiet.jsonl");
		assert.equal(quiet.stderr, "");
		assert.equal(existsSync(`${quiet.transcript}.stderr`), false);
	});

	test("what the session can see of its surroundings is the same, but for where its output lands", () => {
		const env = { FAKE_MODE: "observe", PI_CODING_AGENT_DIR: "/agent dir", PI_MANAGED_TOOLS: "off" };
		const old = JSON.parse(oldWay(env).stdout);
		const run = JSON.parse(newWay(env).stdout);
		// The program, its arguments, its directory and its environment.
		assert.deepEqual(run.argv, ARGS);
		assert.deepEqual(run.argv, old.argv);
		assert.equal(run.cwd, temp);
		assert.equal(run.cwd, old.cwd);
		assert.deepEqual(run.env, old.env);
		// The child inherits this process's PI_* variables (so PATH, HOME and the model the
		// user chose survive), minus the wrapper's own. Asserting an exact map only held
		// when the suite ran *outside* pi — inside a session the inherited PI_SESSION_FILE
		// and friends appear. The invariant is: the three asked-for values are exactly
		// those, and nothing appears that this process did not already have.
		for (const [name, value] of Object.entries({
			FAKE_MODE: "observe",
			PI_CODING_AGENT_DIR: "/agent dir",
			PI_MANAGED_TOOLS: "off",
		})) {
			assert.equal(run.env[name], value, `${name} reaches the session unchanged`);
		}
		for (const name of Object.keys(run.env)) {
			const asked = ["FAKE_MODE", "PI_CODING_AGENT_DIR", "PI_MANAGED_TOOLS"].includes(name);
			assert.ok(asked || name in process.env, `${name} was not invented by the wrapper`);
		}
		// stdin: an empty pipe, at end-of-file at once — pi waits for a stdin that never closes.
		assert.deepEqual([run.stdinBytes, run.stdinAtEof], [0, true]);
		assert.deepEqual([old.stdinBytes, old.stdinAtEof], [0, true]);
		// No stream is a terminal, either way: pi takes its non-interactive path in both.
		assert.deepEqual(run.isTTY, [false, false, false]);
		assert.deepEqual(old.isTTY, [false, false, false]);
		// The one difference, and the fix itself: stdout and stderr are files, not pipes
		// this process has to drain. ("pipe" here is a FIFO or a socket pair: Node hands a
		// child socket pairs.)
		assert.deepEqual(old.kinds, ["pipe", "pipe", "pipe"]);
		assert.deepEqual(run.kinds, ["pipe", "file", "file"]);
	});
});

describe("what still ends a session from outside, and how it is named", () => {
	test("the time limit stops it, keeps what it printed, and says the harness did it", () => {
		// Long enough that a loaded machine can start the child and write its first record: the
		// claim is that the harness ends it, not that it does so within 400 ms.
		const run = newWay({ FAKE_MODE: "hang" }, "hang.jsonl", 2_000);
		assert.equal(run.error?.code, "ETIMEDOUT");
		assert.equal(run.stdout, '{"type":"agent_start"}\n', "the partial transcript survives");
		assert.match(bench.describeFailure(run), /^the harness ended the session \(ETIMEDOUT: it ran past the harness's time limit\)$/);
		assert.equal(bench.SESSION_TIMEOUT_MS, 480_000, "the limit itself is what it was");
	});

	test("the harness's doing and pi's own failure are told apart", () => {
		const enobufs = Object.assign(new Error("spawnSync pi ENOBUFS"), { code: "ENOBUFS" });
		assert.match(bench.describeFailure({ error: enobufs, status: 143 }), /the harness ended the session \(ENOBUFS: its output overflowed the harness's buffer\)/);
		assert.equal(bench.describeFailure({ status: 1, signal: null }), "pi itself failed (status 1)");
		assert.equal(bench.describeFailure({ status: null, signal: "SIGKILL" }), "pi was ended by SIGKILL");
	});
});
