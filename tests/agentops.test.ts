/**
 * Tests for the agent-facing wrapper (`peek`/`replace`/`run`/`log`).
 *
 * The binary owns every guarantee — byte budgets, the flock-guarded write, artifact
 * retention — so these tests cover what this module actually decides: the argv it
 * builds, the text it shows the model, and how it degrades when the binary fails or
 * prints something unparseable. A stand-in shell script stands in for busybox, so the
 * suite runs on a machine with no managed binary at all.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { busyboxAvailable } from "../src/agenttools.ts";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	contentVersion,
	describeAppletFailure,
	formatLog,
	formatPeek,
	formatReplace,
	formatRun,
	runViewTruncated,
	logArgs,
	peekArgs,
	replaceOneArgs,
	replaceRequestBody,
	replaceRequestArgs,
	resolveVersion,
	runApplet,
	runAppletJson,
	runArgs,
	salvageRunPayload,
	sweepRunArtifacts,
	sweepStaleTempDirs,
	writeRequestFile,
	type PeekPayload,
	type ReplacePayload,
	type RunPayload,
} from "../src/agentops.ts";
import { stripLivePrelude } from "../src/live.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const onlyOnPosix: { skip?: string } = process.platform === "win32" ? { skip: "stand-ins are shell scripts" } : {};

let workDir: string;

beforeEach(() => {
	workDir = mkdtempSync(join(tmpdir(), "pi-managed-tools-ops-"));
});

afterEach(() => {
	rmSync(workDir, { recursive: true, force: true });
});

/** A stand-in multicall binary: the first argument selects the applet. */
function stubBusybox(body: string): string {
	const binDir = join(workDir, "bin");
	mkdirSync(binDir, { recursive: true });
	const path = join(binDir, "busybox");
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
	return binDir;
}

describe("what a run result must not pass off as whole", () => {
	test("a view shorter than its stream is truncated, whatever the applet's flag says", () => {
		// The applet cuts stdout near 4.5 kB and stderr near 1.5 kB, and leaves the flag false until 12 kB.
		const text = formatRun({ schema: 1, run: "R81", exit_code: 1, duration_ms: 8, stdout_bytes: 0, stderr_bytes: 2227, view_truncated: false, stderr_view: "Traceback (most recent call last):\n  F" });
		assert.match(text, /view_truncated=true/);
		assert.match(text, /\[view truncated, capture is complete: busybox_run run_id=R81/);
		assert.equal(runViewTruncated({ schema: 1, stdout_bytes: 6, stdout_view: "a\nccc\n", stderr_bytes: 3, stderr_view: "bb\n" }), false);
		assert.equal(runViewTruncated({ schema: 1, stdout_bytes: 7895, stdout_view: "L1\nL2\n" }), true);
	});

	test("the flat error shape is a failure, not a run with unknown fields", () => {
		assert.equal(formatRun({ schema: 1, status: "error", code: "SPAWN_FAILED", message: "No such file or directory" }), "run failed: SPAWN_FAILED: No such file or directory");
	});

	test("the directory shown is the one the command ran in", () => {
		assert.match(formatRun({ schema: 1, run: "R1", exit_code: 0, cwd_start: "/somewhere/else" }, { cwd: "/usr" }), /^meta cwd=\/usr\b/m);
		assert.match(formatRun({ schema: 1, run: "R1", exit_code: 0, cwd_start: "/somewhere/else" }), /^meta cwd=\/somewhere\/else\b/m);
	});

	test("every line the applet returned is shown, and the continuation hint names a call that works", () => {
		const content = Array.from({ length: 1000 }, (_, index) => ({ n: index + 1, text: `L${index + 1}` }));
		const log = formatLog({ schema: 1, stream: "stdout", lines: [[1, 1000]], content, shown_bytes: 4893, truncated: false } as never);
		assert.match(log, /\n1000 \| L1000$/);
		const peek = formatPeek({ schema: 1, results: [{ path: "f", status: "ok", lines: [[1, 3]], content: content.slice(0, 3), truncated: true, next: { from_byte: 27 }, shown_bytes: 9 }] } as never);
		assert.match(peek, /call again with from_byte=27 and without 'lines' or 'around'/);
	});

	test("the live plumbing is taken back out of a recorded command", () => {
		const shell = "{ printf '%s\\n' \"$BUSYBOX_RUN_DIR\" >'/tmp/pi-time-live-AbC123/run'; } 2>/dev/null; npm test";
		assert.equal(stripLivePrelude(`cmd=${shell}\ncwd=/work`), "cmd=npm test\ncwd=/work");
		const argv = "sh -c { printf '%s\\n' \"$BUSYBOX_RUN_DIR\" >'/tmp/pi-time-live-AbC123/run'; } 2>/dev/null; exec -- \"$@\" sh echo hi there";
		assert.equal(stripLivePrelude(`cmd=${argv}`), "cmd=echo hi there");
		assert.equal(stripLivePrelude("cmd=echo plain"), "cmd=echo plain");
	});
});

describe("argument builders", () => {
	test("peek passes only the flags it was given and always asks for json", () => {
		assert.deepEqual(peekArgs({ path: "a.ts", lines: "120:180" }), ["a.ts", "--lines", "120:180", "--format", "json"]);
		// An explicit false and an empty string are dropped rather than sent as a flag.
		assert.deepEqual(peekArgs({ path: "a.ts", regex: false, around: "" }), ["a.ts", "--format", "json"]);
		assert.deepEqual(peekArgs({ path: "a.ts", around: "handle", context: 20, regex: true }), [
			"a.ts",
			"--around",
			"handle",
			"--context",
			"20",
			"--regex",
			"--format",
			"json",
		]);
	});

	test("a single edit uses the guarded form, with the hash as a precondition", () => {
		const args = replaceOneArgs({
			path: "a.ts",
			edit: { old: "1000", new: "5000" },
			sha256: "abc",
			dry_run: true,
		});
		assert.deepEqual(args, [
			"a.ts",
			"--old",
			"1000",
			"--new",
			"5000",
			"--sha256",
			"abc",
			"--dry-run",
			"--format",
			"json",
		]);
	});

	test("several edits go through a request file with a match count per edit", () => {
		const body = JSON.parse(replaceRequestBody("a.ts", [{ old: "a", new: "A" }, { old: "b", new: "B", expect: 2 }]));
		assert.deepEqual(body, {
			edits: [
				{ path: "a.ts", old: "a", new: "A", expect: 1 },
				{ path: "a.ts", old: "b", new: "B", expect: 2 },
			],
		});
		// No per-edit hash: the applet re-reads the file after each edit, so the original
		// version would fail on the second one.
		assert.ok(!JSON.stringify(body).includes("sha256"));
		assert.deepEqual(replaceRequestArgs({ requestPath: "/tmp/r.json" }), [
			"--request",
			"/tmp/r.json",
			"--format",
			"json",
		]);
	});

	test("run separates exec from shell mode and keeps the child's own exit code", () => {
		assert.deepEqual(runArgs({ argv: ["pytest", "-q"], timeout_s: 120 }), [
			"--timeout",
			"120",
			// The split pty by default: stdout line-buffers, so the timeline is honest.
			"--pty-split",
			"--timestamps",
			"--format",
			"json",
			"--",
			"pytest",
			"-q",
		]);
		assert.deepEqual(runArgs({ shell: "make 2>&1 | tail -20", cwd: "sub" }), [
			"--cwd",
			"sub",
			"--shell",
			"--pty-split",
			"--timestamps",
			"--format",
			"json",
			"--",
			"make 2>&1 | tail -20",
		]);
	});

	test("a caller can ask for plain pipes instead of a terminal", () => {
		assert.ok(!runArgs({ argv: ["true"], pty: "off" }).includes("--pty-split"));
		assert.ok(runArgs({ argv: ["true"], idle_s: 0 }).includes("-W") === false, "idle 0 omits the watchdog");
		assert.ok(runArgs({ argv: ["true"], idle_s: 45 }).includes("-W") && runArgs({ argv: ["true"], idle_s: 45 }).includes("45"), "an explicit idle passes through");

		assert.ok(runArgs({ argv: ["true"], pty: "merged" }).includes("--pty"));
	});

	test("effects are opt-in, because the scan costs the run", () => {
		// `-x` is JSON-only in this build, and the run tool always asks for JSON: without the
		// flag the payload has no `effects` key at all, so the formatter has nothing to print.
		assert.ok(!runArgs({ argv: ["true"] }).includes("-x"));
		assert.ok(runArgs({ argv: ["true"], effects: true }).includes("-x"));
	});

	test("log targets one run, and meta is a flag", () => {
		assert.deepEqual(logArgs({ run_id: "R7", match: "FAILED", context: 8, stream: "stderr" }), [
			"R7",
			"--match",
			"FAILED",
			"--context",
			"8",
			"--stream",
			"stderr",
			"--format",
			"json",
		]);
		assert.deepEqual(logArgs({ run_id: "R7", meta: true }), ["R7", "--meta", "--format", "json"]);
	});
});

describe("request files", () => {
	test("written 0600 inside a 0700 directory and removed afterwards", onlyOnPosix, () => {
		const request = writeRequestFile('{"edits":[]}', workDir);
		assert.equal(statSync(request.path).mode & 0o777, 0o600);
		assert.equal(statSync(join(request.path, "..")).mode & 0o777, 0o700);
		assert.equal(readFileSync(request.path, "utf-8"), '{"edits":[]}');
		request.cleanup();
		assert.equal(existsSync(request.path), false);
	});
});

describe("text the model reads", () => {
	const peekPayload: PeekPayload = {
		schema: 1,
		results: [
			{
				path: "src/server.ts",
				status: "ok",
				version: "sha256:9b2c0d1e2f3a4b5c6d7e8f901234567890123456789012345678901234567890",
				lines: [[120, 121]],
				content: [
					{ n: 120, text: "int handleConnection(int fd) {" },
					{ n: 121, text: "  listen(fd);" },
				],
				shown_bytes: 42,
				truncated: false,
			},
		],
	};

	test("peek: a short version, numbered lines and no continuation when complete", () => {
		const text = formatPeek(peekPayload);
		assert.match(text, /^src\/server\.ts lines=120-121 version=sha256:9b2c0d1e2f3a shown_bytes=42 truncated=false$/m);
		assert.match(text, /\n120 \| int handleConnection/);
		assert.ok(!text.includes("from_byte"), "a complete read must not offer a continuation");
		// The full hash belongs in details, not in the line the model reads.
		assert.ok(!text.includes("9b2c0d1e2f3a4b5c"));
	});

	test("peek: truncation carries the byte offset to continue from", () => {
		const text = formatPeek({
			schema: 1,
			results: [{ ...peekPayload.results?.[0], truncated: true, next: { from_byte: 2841 } }],
		} as PeekPayload);
		assert.match(text, /from_byte=2841/);
		assert.match(text, /nothing was skipped/);
	});

	test("peek: binary input is reported, never rendered as text", () => {
		const text = formatPeek({
			schema: 1,
			results: [
				{
					path: "bin.dat",
					status: "ok",
					binary: true,
					guessed_type: "application/octet-stream",
					preview: "00000000: 6120 6200",
					lines: [[1, 1]],
					shown_bytes: 0,
					truncated: false,
				},
			],
		});
		assert.match(text, /binary=true guessed_type=application\/octet-stream/);
		assert.match(text, /00000000: 6120 6200/);
	});

	test("peek: a per-file error is named, and an unprocessed batch is not hidden", () => {
		const text = formatPeek({
			schema: 1,
			results: [{ path: "missing.ts", status: "error", code: "NOT_FOUND", message: "no such file" }],
			unprocessed: 2,
		});
		assert.match(text, /missing\.ts: NOT_FOUND: no such file/);
		assert.match(text, /2 request\(s\) not processed/);
	});

	test("replace: a single-file answer is flat, not wrapped in results", () => {
		// The applet answers {} for one file and {"results":[]} for --request; both
		// shapes have to render, and this is the one that is easy to get wrong.
		const payload: ReplacePayload = {
			schema: 1,
			path: "a.ts",
			status: "ok",
			dry_run: false,
			changes: 1,
			changed: true,
			new_version: "sha256:3c17d4a2cb22ffffffffffffffffffffffffffffffffffffffffffffffffffff",
			diff: "@@ -2,1 +2,1 @@\n-timeout = 1000\n+timeout = 5000\n",
			diff_truncated: false,
		};
		const text = formatReplace(payload);
		assert.match(text, /a\.ts changes=1 dry_run=false changed=true new_version=sha256:3c17d4a2cb22/);
		assert.match(text, /-timeout = 1000\n\+timeout = 5000/);
	});

	test("replace: a refusal says the file was not modified", () => {
		const text = formatReplace({
			schema: 1,
			path: "a.ts",
			status: "error",
			code: "AMBIGUOUS_MATCH",
			message: "expected 1 occurrence(s), found 3; candidate lines: 41,136,208",
		});
		assert.match(text, /AMBIGUOUS_MATCH/);
		assert.match(text, /candidate lines: 41,136,208/);
		assert.match(text, /not modified by this edit/);
	});

	test("replace: a batch reports which edits landed and which did not", () => {
		const text = formatReplace({
			schema: 1,
			results: [
				{ path: "a.ts", status: "ok", changes: 1, changed: true },
				{ path: "a.ts", status: "error", code: "STALE_INPUT", message: "content version is sha256:ff" },
			],
		});
		assert.match(text, /1 of 2 edits applied; check each result above/);
	});

	test("run: the header distinguishes view truncation from incomplete capture", () => {
		const base: RunPayload = {
			schema: 1,
			run: "R17",
			exit_code: 1,
			timed_out: false,
			cancelled: false,
			capture_complete: true,
			duration_ms: 8421,
			stdout_bytes: 183204,
			stderr_bytes: 12,
			view_truncated: true,
			stdout_view: "ok\nFAILED test_a",
			stderr_view: "warning\n",
		};
		const text = formatRun(base);
		assert.match(text, /run=R17 exit_code=1 timed_out=false duration_ms=8421/);
		assert.match(text, /view_truncated=true capture_complete=true/);
		assert.match(text, /--- stdout ---\nok\nFAILED test_a/);
		assert.match(text, /--- stderr ---\nwarning/);
		assert.match(text, /busybox_run run_id=R17 match=<literal>/);
		assert.ok(!/capture incomplete/.test(text), "a complete capture must not look incomplete");
		assert.match(formatRun({ ...base, capture_complete: false }), /capture incomplete/);
	});

	test("run: a wrapper timeout is stated in words, not only in the exit code", () => {
		const text = formatRun({ schema: 1, run: "R2", exit_code: -1, timed_out: true, cancelled: false, duration_ms: 2001 });
		assert.match(text, /timed_out=true/);
	});

	test("log: meta passes the applet's own header through, after the run id", () => {
		const text = formatLog({ schema: 1, run: "R7", meta: "cmd=pytest -q\ncwd=/repo\nexit_code=1\n" });
		assert.equal(text, "run=R7\ncmd=pytest -q\ncwd=/repo\nexit_code=1");
	});

	test("log: numbered lines and the stream that answered", () => {
		const text = formatLog({
			schema: 1,
			stream: "stderr",
			status: "ok",
			lines: [[1, 2]],
			content: [
				{ n: 1, text: "FAILED test_a" },
				{ n: 2, text: "Traceback" },
			],
			shown_bytes: 30,
			truncated: false,
		});
		assert.match(text, /^stderr lines=1-2 shown_bytes=30 truncated=false$/m);
		assert.match(text, /1 \| FAILED test_a\n2 \| Traceback/);
	});
});

describe("degrading safely", () => {
	test("the unparseable truncated view is salvaged from the metadata, not re-run", () => {
		// Captured from the build: the head and tail of a truncated view are printed as
		// two adjacent quoted strings, so no JSON parser accepts the payload.
		const text =
			'{"schema":1,"run":"R5","dir":"/tmp/bb-run/R5","exit_code":0,"timed_out":false,"cancelled":false,' +
			'"capture_complete":true,"duration_ms":24,"stdout_bytes":2590,"stderr_bytes":14,"view_truncated":true,' +
			'"stdout_view":"line 0\\nline 1\\nline ""91\\nline 292\\n","stderr_view":""}';
		assert.throws(() => JSON.parse(text), "the fixture must be invalid JSON");
		const payload = salvageRunPayload(text);
		assert.equal(payload?.run, "R5");
		assert.equal(payload?.exit_code, 0);
		assert.equal(payload?.stdout_bytes, 2590);
		assert.equal(payload?.capture_complete, true);
		assert.equal(payload?.view_unparsable, true);
		// The hint must send the caller to the artifact, never offer a re-run.
		const rendered = formatRun(payload as RunPayload);
		assert.match(rendered, /could not be parsed/);
		assert.match(rendered, /busybox_run run_id=R5 lines="1:40"/);
		assert.ok(!/re-run/i.test(rendered) || /repeats/.test(rendered));
	});

	test("salvage refuses text that is not a run payload", () => {
		assert.equal(salvageRunPayload("busybox: not found"), undefined);
		assert.equal(salvageRunPayload('{"schema":1,"error":{"code":"INVALID_ARGUMENT"}}'), undefined);
	});

	test("a missing or empty binary is reported with the repair command", async () => {
		const missing = await runApplet({ binDir: join(workDir, "nope"), applet: "peek", args: [] });
		assert.match(missing.error ?? "", /not installed.*managed_tools/s);

		const binDir = join(workDir, "empty-bin");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(binDir, "busybox"), "");
		const empty = await runApplet({ binDir, applet: "peek", args: [] });
		assert.match(empty.error ?? "", /empty.*reinstall/s);
	});

	test("the child's exit code survives, and a cancelled run is killed", onlyOnPosix, async () => {
		const binDir = stubBusybox('case "$1" in\n  peek) echo \'{"schema":1,"results":[]}\'; exit 1 ;;\n  run) sleep 30 ;;\nesac');
		const failed = await runAppletJson({ binDir, applet: "peek", args: [] });
		assert.equal(failed.status, 1);
		assert.deepEqual(failed.json, { schema: 1, results: [] });

		const controller = new AbortController();
		const started = Date.now();
		const pending = runApplet({ binDir, applet: "run", args: [], signal: controller.signal });
		setTimeout(() => controller.abort(), 50);
		const stopped = await pending;
		assert.equal(stopped.cancelled, true);
		assert.ok(Date.now() - started < 5_000, "cancellation must not wait for the child");
	});

	test("the backstop deadline fires when the applet hangs", onlyOnPosix, async () => {
		const binDir = stubBusybox("sleep 30");
		const result = await runApplet({ binDir, applet: "peek", args: [], timeoutMs: 100 });
		assert.equal(result.timedOut, true);
	});

	test("describeAppletFailure names each way an applet can fail", () => {
		const base = { status: 0, stdout: "", stderr: "", timedOut: false, cancelled: false };
		assert.equal(describeAppletFailure(base), undefined);
		assert.match(describeAppletFailure({ ...base, error: "boom" }) ?? "", /boom/);
		assert.match(describeAppletFailure({ ...base, cancelled: true }) ?? "", /cancelled/);
		assert.match(describeAppletFailure({ ...base, timedOut: true }) ?? "", /timed out/);
		assert.match(describeAppletFailure({ ...base, parseError: "<html>" }) ?? "", /unexpected output/);
	});

	test("contentVersion asks for one line and keeps only the hash", onlyOnPosix, async () => {
		const binDir = stubBusybox(
			'case "$1" in peek) echo \'{"schema":1,"results":[{"path":"a","status":"ok","version":"sha256:abc","lines":[[1,1]],"content":[],"shown_bytes":0,"truncated":false}]}\' ;; esac',
		);
		const version = await contentVersion({ binDir, path: "a.ts" });
		assert.equal(version.version, "sha256:abc");
	});
});

describe("version prefixes", () => {
	const full = "sha256:750d3541c856269c36e78295976696e2f78e5d72d6eb3f6236330392a4555345";

	test("a copied short version resolves to the full current one", () => {
		// `peek` prints 12 characters, so the value a model copies back is a prefix.
		assert.deepEqual(resolveVersion("750d3541c856", full), { ok: true, full: full.replace(/^sha256:/, "") });
		assert.deepEqual(resolveVersion(full, full), { ok: true, full: full.replace(/^sha256:/, "") });
		assert.deepEqual(resolveVersion(undefined, full), { ok: true });
	});

	test("a prefix of a different file version is stale, not repaired", () => {
		assert.deepEqual(resolveVersion("deadbeef", full), { ok: false, current: full });
		// A suffix, or anything that is not hex, is refused rather than guessed.
		assert.equal(resolveVersion("3453455", full).ok, false);
		assert.equal(resolveVersion("not-a-hash", full).ok, false);
		assert.equal(resolveVersion("^750d", full).ok, false);
	});

	test("an unreadable file cannot confirm a version", () => {
		assert.deepEqual(resolveVersion("750d", undefined), { ok: false, current: undefined });
	});

	test("a log miss in one stream points at the other", () => {
		const text = formatLog({ schema: 1, stream: "stdout", status: "error", code: "NOT_FOUND", message: "no match" });
		assert.match(text, /stdout: NOT_FOUND: no match/);
		assert.match(text, /Try stream="both"/);
	});
});

describe("the handoff contract", () => {
	/**
	 * BUSYBOX-CONTRACT.md is what the busybox repository is handed back, so it must
	 * name every invocation and payload shape this module actually depends on.
	 * Drift here is how the two repositories stop agreeing without anyone noticing.
	 */
	test("names every flag and payload shape the wrapper relies on", () => {
		const doc = readFileSync(join(ROOT, "BUSYBOX-CONTRACT.md"), "utf-8");
		for (const token of [
			"--list",
			"--caps --format json",
			"--lines",
			"--around",
			"--from-byte",
			"--max-bytes",
			"--expect",
			"--sha256",
			"--request",
			"--dry-run",
			"--max-diff-bytes",
			"--timeout",
			"--cwd",
			"--shell",
			"--match",
			"--context",
			"--stream",
			"--meta",
			"--format json",
		]) {
			assert.ok(doc.includes(token), `the contract does not mention ${token}`);
		}
		// The two shapes that were nearly misread: next is an object, and run's view
		// string is the one that breaks JSON when truncated.
		assert.ok(doc.includes('"next":{"from_byte"'), "the contract must show next as an object");
		assert.ok(doc.includes("stdout_view"), "the contract must show the run view field");
		assert.ok(/salvageRunPayload|do(es)? \*\*not\*\* |never\s+re-run/i.test(doc), "the no-re-run rule must be stated");
	});

	test("the capture script is executable and points at the same file", () => {
		const script = join(ROOT, "scripts", "capture-busybox-contract.sh");
		assert.ok(existsSync(script), "scripts/capture-busybox-contract.sh is missing");
		assert.ok(statSync(script).mode & 0o100, "the capture script is not executable");
		const body = readFileSync(script, "utf-8");
		assert.match(body, /BUSYBOX-CONTRACT\.md/);
		assert.match(body, /BUSYBOX:/, "the script must accept a BUSYBOX override");
	});
});

describe("run artifact housekeeping", () => {
	test("keeps the newest runs and removes the rest", () => {
		const root = join(workDir, "busybox-run");
		mkdirSync(root, { recursive: true });
		for (let i = 1; i <= 30; i++) {
			const dir = join(root, `R${i}`);
			mkdirSync(dir, { recursive: true });
			// Distinct mtimes: R30 is the newest.
			const stamp = new Date(Date.now() - (31 - i) * 60_000);
			utimesSync(dir, stamp, stamp);
		}
		const result = sweepRunArtifacts({ root, keep: 5 });
		assert.equal(result.removed, 25);
		const left = readdirSync(root).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
		assert.deepEqual(left, ["R26", "R27", "R28", "R29", "R30"]);
	});

	test("a run beyond the newest is kept until it is also old enough", () => {
		// The root is shared by every session on the machine: twenty commands in one
		// session must not delete the capture another was just pointed at.
		const root = join(workDir, "busybox-run-aged");
		mkdirSync(root, { recursive: true });
		const now = Date.now();
		for (let i = 1; i <= 10; i++) {
			const dir = join(root, `R${i}`);
			mkdirSync(dir, { recursive: true });
			// R1 is ten hours old, R10 one hour old.
			const stamp = new Date(now - (11 - i) * 3_600_000);
			utimesSync(dir, stamp, stamp);
		}
		const result = sweepRunArtifacts({ root, keep: 2, minAgeMs: 4.5 * 3_600_000, now });
		// Beyond the newest two are R1..R8; of those only R1..R6 are older than 4.5 hours.
		assert.equal(result.removed, 6);
		assert.deepEqual(readdirSync(root).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))), ["R7", "R8", "R9", "R10"]);
	});

	test("never touches a symlink or a directory that is not a run", () => {
		const root = join(workDir, "busybox-run-mixed");
		mkdirSync(join(root, "R1"), { recursive: true });
		mkdirSync(join(root, "keep-me"), { recursive: true });
		symlinkSync(join(root, "R1"), join(root, "R2"));
		sweepRunArtifacts({ root, keep: 0 });
		const left = readdirSync(root).sort();
		assert.deepEqual(left, ["R2", "keep-me"], "the symlink and the stray directory survive");
	});

	test("a missing root is not an error", () => {
		assert.deepEqual(sweepRunArtifacts({ root: join(workDir, "nope"), keep: 5 }), { scanned: 0, removed: 0 });
	});

	test("sweepStaleTempDirs prunes old pi-job-* and pi-time-live-* dirs while preserving recent and unrelated ones", () => {
		const root = join(workDir, "stale-tmp");
		mkdirSync(root, { recursive: true });
		const now = Date.now();
		const old = new Date(now - 30 * 3_600_000);
		const fresh = new Date(now - 2 * 3_600_000);
		for (const name of ["pi-job-old1", "pi-time-live-old2", "unrelated-old"]) {
			const p = join(root, name);
			mkdirSync(p, { recursive: true });
			utimesSync(p, old, old);
		}
		for (const name of ["pi-job-fresh", "pi-time-live-fresh"]) {
			const p = join(root, name);
			mkdirSync(p, { recursive: true });
			utimesSync(p, fresh, fresh);
		}
		symlinkSync(join(root, "unrelated-old"), join(root, "pi-job-symlink"));
		const swept = sweepStaleTempDirs({ root, minAgeMs: 24 * 3_600_000, now });
		assert.equal(swept.removed, 2);
		assert.deepEqual(readdirSync(root).sort(), ["pi-job-fresh", "pi-job-symlink", "pi-time-live-fresh", "unrelated-old"]);
	});
});

describe("busybox availability", () => {
	test("an empty binary is unavailable: it cannot run", () => {
		const binDir = join(workDir, "bin-empty");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(binDir, "busybox"), "");
		// Wrapping a command in a binary that cannot execute turns every bash call into
		// silent empty output, which is worse than not wrapping at all.
		assert.equal(busyboxAvailable(binDir, "darwin"), false);
	});

	test("a binary without the executable bit is unavailable", () => {
		const binDir = join(workDir, "bin-noexec");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(binDir, "busybox"), "#!/bin/sh\ntrue\n", { mode: 0o644 });
		assert.equal(busyboxAvailable(binDir, "darwin"), false);
	});

	test("a real executable is available, and a missing one is not", () => {
		const binDir = join(workDir, "bin-ok");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(binDir, "busybox"), "#!/bin/sh\ntrue\n", { mode: 0o755 });
		chmodSync(join(binDir, "busybox"), 0o755);
		assert.equal(busyboxAvailable(binDir, "darwin"), true);
		assert.equal(busyboxAvailable(join(workDir, "nowhere"), "darwin"), false);
	});
});

describe("run -x effects on the tool path", () => {
	test("added, removed and changed files appear as one compact line", () => {
		const text = formatRun({
			schema: 1,
			run: "R9",
			exit_code: 0,
			duration_ms: 20,
			effects: [
				{ op: "added", path: "new.txt", size: 4 },
				{ op: "removed", path: "old.txt" },
				{ op: "changed", path: "mod.ts", size: 120 },
			],
			effects_scanned: 3,
			effects_truncated: false,
		});
		assert.match(text, /effects: \+new\.txt, -old\.txt, ~mod\.ts$/m);
	});
	test("a bounded scan says so, and no effects means no line", () => {
		const long = formatRun({
			schema: 1,
			run: "R10",
			exit_code: 0,
			effects: Array.from({ length: 11 }, (_, i) => ({ op: "added", path: `f${i}.txt` })),
			effects_scanned: 40,
			effects_truncated: true,
		});
		assert.match(long, /…and 3 more \(scan truncated\)/);
		const quiet = formatRun({ schema: 1, run: "R11", exit_code: 0, effects: [] });
		assert.ok(!/effects:/.test(quiet), quiet);
	});
});

describe("the idle kill's tool-path signature", () => {
	test("stopped, no exit code, no timeout: the IDLE note and an error result", () => {
		// The watchdog's signature: SIGTERM, at least the watchdog's time after the start.
		const text = formatRun(
			{
				schema: 1,
				run: "R7",
				exit_code: -1,
				timed_out: false,
				cancelled: false,
				duration_ms: 2031,
				signal: 15,
				signal_name: "TERM",
			},
			{ idleSeconds: 2 },
		);
		assert.match(text, /IDLE — the silence watchdog killed it after 2s without output: it printed nothing at all/);
		// After output, it is not "a hang, not slow work".
		const quiet = formatRun({ schema: 1, run: "R7", exit_code: -1, duration_ms: 2031, signal: 15, signal_name: "TERM", stdout_bytes: 14, stdout_view: "compiling 1/3\n" }, { idleSeconds: 2 });
		assert.match(quiet, /IDLE — the silence watchdog killed it after 2s without output \(what is above came before\)/);
		assert.doesNotMatch(quiet, /nothing at all/);
		assert.match(text, /It was not waiting on stdin/);
		assert.doesNotMatch(text, /gets no EOF/);
		// A crash is not the watchdog: a segfault ten milliseconds in used to be called a hang.
		for (const [signal, name] of [[11, "SEGV"], [9, "KILL"], [6, "ABRT"]] as const) {
			const crashed = formatRun({ schema: 1, run: "R9", exit_code: -1, duration_ms: 9, signal, signal_name: name }, { idleSeconds: 120 });
			assert.match(crashed, new RegExp(`KILLED — the command was ended by SIG${name} after 0\\.0s: a crash or a kill from outside`));
			assert.doesNotMatch(crashed, /IDLE|hang/);
		}
		// Nor is a SIGTERM that came long before the watchdog could have fired.
		assert.match(formatRun({ schema: 1, run: "R9", exit_code: -1, duration_ms: 300, signal: 15, signal_name: "TERM" }, { idleSeconds: 120 }), /KILLED — the command was ended by SIGTERM/);
		// A normal exit must not read as an idle kill.
		const fine = formatRun({ schema: 1, run: "R8", exit_code: 0, duration_ms: 10 });
		assert.ok(!/IDLE/.test(fine), fine);
	});
});
