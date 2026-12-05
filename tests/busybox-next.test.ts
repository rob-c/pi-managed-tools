/**
 * Coverage for the post-v0.7.0 busybox-static release features:
 * - BuildProbe capability detection (`run-ready`, `run-ctl`, `timeline-brief`, `log-follow`, `job`, `writefile`, `tree-flags`)
 * - Transactional `replace` (`atomic: true`), native `candidate_lines`, and `busybox_writefile`
 * - `run` native `--ready-file`, `--run-dir`, `--no-stdin`, `--ctl`, `--prune-age`, `-t --brief`, `child_exit_ms`, `idle_cpu_resets`
 * - `busybox_job` `action: "send"` (stdin/raw/eof/signal/resize) and `meta state=running/done`
 * - `guard` (`busybox_writefile`, unbounded `fswatch`) and feature-gated `CORE_APPLETS` (`tree` + compression/agent applets)
 * - End-to-end checks against the real new busybox binary when present (`BUSYBOX_NEXT_BIN` or `../busybox-static/dist/darwin-arm64/bin/busybox`).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	formatReplace,
	formatRun,
	formatWritefile,
	logArgs,
	replaceAtomicRequestBody,
	runArgs,
	writefileArgs,
} from "../src/agentops.ts";
import { registerAgentTools } from "../src/agenttools.ts";
import { probeBuild } from "../src/build.ts";
import { stripTimeline } from "../src/display.ts";
import { detectEndless, detectToolAsCommand, toolCommandReason } from "../src/guard.ts";
import { formatControlCommands, jobArgs, parseMeta, registerJobTool, stopAllJobs } from "../src/jobs.ts";
import { liveHandshake, parseReadyFile } from "../src/live.ts";
import { chooseApplets, syncBusyboxApplets } from "../src/tools.ts";
import { interactiveExec } from "../src/userstdin.ts";
import { describeVerbosity, wrapCommand } from "../src/wrap.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

let workDir: string;
before(() => {
	workDir = mkdtempSync(join(tmpdir(), "pi-managed-tools-next-"));
});
after(() => {
	stopAllJobs();
	rmSync(workDir, { recursive: true, force: true });
});

describe("post-0.7.0 unit features", () => {
	test("display strips [timeline-brief] reduction footer", () => {
		const wrapped = [
			"run=R9 exit_code=0 timed_out=false cancelled=false idle=false duration_ms=8",
			"timeline_lines=6 shown=6 truncated=false stamp=ns res_ns=41",
			"--- timeline ---",
			"[0.009380625 out] (5x ..0.009380625 ) same",
			"[0.009380625 out] end",
			"[timeline-brief] lines_in=6 shown=2 collapsed=4",
		].join("\n");
		assert.equal(stripTimeline(wrapped), "(5x ..0.009380625 ) same\nend");
	});

	test("formatReplace renders native candidate_lines and atomic rollback text", () => {
		const ambig = formatReplace({
			schema: 1,
			path: "a.ts",
			status: "error",
			code: "AMBIGUOUS_MATCH",
			message: "expected 1 occurrence(s), found 2; candidate lines: 2,4",
			candidates: [2, 4],
			candidate_lines: [
				{ n: 2, text: "  const x = foo;" },
				{ n: 4, text: "  return foo;" },
			],
		});
		assert.match(ambig, /The candidates, so you can widen `old` without a search:/);
		assert.match(ambig, /2: const x = foo;/);
		assert.match(ambig, /4: return foo;/);
		assert.match(ambig, /Pass `expect: 2`/);

		const rolledBack = formatReplace(
			{
				schema: 1,
				results: [
					{ path: "a.ts", status: "ok", changes: 1 },
					{ path: "a.ts", status: "error", code: "NOT_FOUND", message: "no match" },
				],
			},
			{ atomic: true },
		);
		assert.match(rolledBack, /transaction rolled back and the file was left unchanged/);
	});

	test("replaceAtomicRequestBody and writefile helpers build exact shapes", () => {
		const body = JSON.parse(replaceAtomicRequestBody("f.ts", [{ old: "a", new: "b" }, { old: "c", new: "d", expect: 2 }], "deadbeef"));
		assert.deepEqual(body, {
			path: "f.ts",
			atomic: true,
			sha256: "deadbeef",
			edits: [
				{ old: "a", new: "b", expect: 1 },
				{ old: "c", new: "d", expect: 2 },
			],
		});

		assert.deepEqual(
			writefileArgs({ path: "sub/a.txt", must_not_exist: true, mkdir: true, mode: "0644", dry_run: true }),
			["sub/a.txt", "--from", "-", "--must-not-exist", "--mkdir", "--mode", "0644", "--dry-run", "--format", "json"],
		);
		assert.match(
			formatWritefile({
				schema: 1,
				path: "sub/a.txt",
				status: "ok",
				created: true,
				dry_run: false,
				bytes: 12,
				eol: "lf",
				final_newline: true,
				version: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
			}),
			/sub\/a\.txt created=true dry_run=false bytes=12 version=sha256:0123456789ab eol=lf/,
		);
		assert.match(
			formatWritefile({ schema: 1, path: "sub/a.txt", status: "error", code: "ALREADY_EXISTS", message: "file already exists" }),
			/ALREADY_EXISTS: file already exists\nThe file was not modified\./,
		);
	});

	test("formatRun surfaces idle_cpu_resets, child_exit_ms lag, and authoritative idle=false", () => {
		const heldOpen = formatRun({
			schema: 1,
			run: "R20",
			exit_code: 0,
			duration_ms: 4200,
			child_exit_ms: 150,
			idle: false,
			idle_cpu_resets: 3,
			stdout_bytes: 3,
			stderr_bytes: 0,
			stdout_view: "ok\n",
		});
		assert.match(heldOpen, /idle_cpu_resets=3/);
		assert.match(heldOpen, /main command exited at 0\.15s; a child process held stdout\/stderr open for 4\.05s longer/);

		// When the build explicitly reports `idle: false`, a late SIGTERM is KILLED, not IDLE.
		const killed = formatRun(
			{
				schema: 1,
				run: "R21",
				exit_code: -1,
				signal: 15,
				signal_name: "TERM",
				timed_out: false,
				cancelled: false,
				idle: false,
				duration_ms: 120_000,
			},
			{ idleSeconds: 120 },
		);
		assert.match(killed, /^KILLED —/m);
		assert.doesNotMatch(killed, /^IDLE —/m);
	});

	test("runArgs and logArgs emit new Tier 1/A flags", () => {
		assert.deepEqual(
			runArgs({ argv: ["echo", "hi"], ready_file: "/tmp/r", run_dir: "/tmp/d", no_stdin: true, ctl: "/tmp/c", pty: "off" }),
			["--ready-file", "/tmp/r", "--run-dir", "/tmp/d", "--no-stdin", "--ctl", "/tmp/c", "--timestamps", "--format", "json", "--", "echo", "hi"],
		);
		assert.deepEqual(
			logArgs({ run_id: "R5", follow: true, from_byte: 42, wait_for: "READY", timeout_s: 15 }),
			["R5", "--follow", "--from-byte", "42", "--wait-for", "READY", "--timeout", "15", "--format", "json"],
		);
	});

	test("wrapCommand supports timeline-brief, readyFile, runDir, ctlFile, and pruneAge", () => {
		const briefTl = wrapCommand("pytest", {
			busybox: "/bin/bb",
			shell: "/bin/bash",
			verbosity: "brief",
			timelineBrief: true,
			readyFile: "/tmp/ready",
			pruneKeep: 200,
			pruneAgeSeconds: 7200,
			noEnv: true,
		});
		assert.ok(briefTl);
		assert.match(briefTl, /--timestamps --stamp-ns --max-bytes 12000 --brief both/);
		assert.match(briefTl, /--prune 200 --prune-age 7200/);
		assert.match(briefTl, /--ready-file '\/tmp\/ready'/);
		assert.match(describeVerbosity("brief", true), /timeline with repeats collapsed/);

		const ctlWrapped = wrapCommand("read x", {
			busybox: "/bin/bb",
			shell: "/bin/bash",
			verbosity: "normal",
			runDir: "/tmp/run-1",
			ctlFile: "/tmp/ctl",
			noEnv: true,
		});
		assert.ok(ctlWrapped);
		assert.match(ctlWrapped, /--run-dir '\/tmp\/run-1'/);
		assert.match(ctlWrapped, /--ctl '\/tmp\/ctl'/);
	});

	test("parseReadyFile and liveHandshake({ readyFile: true }) need no shell prelude", () => {
		const parsed = parseReadyFile("run=R73131\ndir=/tmp/busybox-run/R73131\npgid=37371\n");
		assert.deepEqual(parsed, { run: "R73131", dir: "/tmp/busybox-run/R73131", pgid: 37371 });
		assert.deepEqual(parseReadyFile("/tmp/legacy-dir\n"), { dir: "/tmp/legacy-dir" });

		const hs = liveHandshake("darwin", { readyFile: true });
		assert.ok(hs);
		assert.equal(hs.prelude, "");
		assert.ok(hs.readyFile);
		const target = join(workDir, "ready-target");
		mkdirSync(target, { recursive: true });
		writeFileSync(hs.readyFile, `run=R9\ndir=${target}\npgid=1234\n`);
		assert.equal(hs.runDir(), target);
		assert.deepEqual(hs.readyInfo?.(), { run: "R9", dir: target, pgid: 1234 });
		hs.cleanup();
	});

	test("jobs: parseMeta state=running/done, formatControlCommands, and jobArgs", () => {
		const running = parseMeta("cmd=srv\nstate=running\nexit_code=0\npgid=4321\nduration_ms=0\n");
		assert.equal(running?.isFinal, false, "state=running overrides pgid > 0");
		const done = parseMeta("cmd=srv\nstate=done\nexit_code=0\npgid=4321\nduration_ms=500\nchild_exit_ms=120\n");
		assert.equal(done?.isFinal, true);
		assert.equal(done?.childExitMs, 120);

		const ctl1 = formatControlCommands({ input: "hello", eof: true, signal: "int", resize: "120x40" });
		assert.deepEqual(ctl1, { ok: true, lines: ["stdin hello", "eof", "sig INT", "resize 120x40"] });
		const ctlRaw = formatControlCommands({ input: "a\nb", raw: true });
		assert.deepEqual(ctlRaw, { ok: true, lines: ["stdin_raw 610a62"] });
		assert.equal(formatControlCommands({ signal: "bad sig!" }).ok, false);
		assert.equal(formatControlCommands({ resize: "0x24" }).ok, false);
		assert.equal(formatControlCommands({}).ok, false);

		const argsNonInteractive = jobArgs({ root: "/r", runDir: "/r/run", shell: "echo hi", maxRuntimeS: 60, noStdin: true, ctlPath: "/r/ctl" });
		assert.ok(argsNonInteractive.includes("--run-dir"));
		assert.ok(argsNonInteractive.includes("--no-stdin"));
		assert.ok(argsNonInteractive.includes("--ctl"));
		assert.equal(argsNonInteractive[argsNonInteractive.length - 1], "echo hi");

		const argsInteractive = jobArgs({ root: "/r", runDir: "/r/run", shell: "python3 -i", maxRuntimeS: 60, interactive: true, ctlPath: "/r/ctl" });
		assert.ok(!argsInteractive.includes("--no-stdin"));
		assert.ok(argsInteractive.includes("--ctl"));
		assert.equal(argsInteractive[argsInteractive.length - 1], "python3 -i");
	});

	test("guard catches busybox_writefile as command and unbounded fswatch", () => {
		const hit = detectToolAsCommand('busybox_writefile path=a.txt content="hi"');
		assert.equal(hit?.name, "busybox_writefile");
		assert.match(toolCommandReason(hit!), /must_not_exist/);

		assert.ok(detectEndless("fswatch src/"));
		assert.equal(detectEndless("fswatch --once src/"), undefined);
		assert.equal(detectEndless("fswatch -T 10 src/"), undefined);
	});

	test("chooseApplets links new read-only/compression applets and gates tree on tree-flags", () => {
		const avail = ["tree", "zstd", "unzstd", "zstdcat", "semver", "codec", "codestat", "procinfo", "cert", "ports", "writefile", "job", "ast", "sqlite", "lua"];
		const oldBuild = chooseApplets(avail, "core", [], []);
		assert.ok(!oldBuild.includes("tree"), "tree stays unlinked without tree-flags");
		assert.ok(oldBuild.includes("zstd"));
		assert.ok(oldBuild.includes("semver"));
		assert.ok(!oldBuild.includes("writefile"));
		assert.ok(!oldBuild.includes("job"));
		assert.ok(!oldBuild.includes("ast"));

		const newBuild = chooseApplets(avail, "core", [], ["tree-flags"]);
		assert.ok(newBuild.includes("tree"), "tree links once tree-flags is advertised");
	});
});

// =============================================================================
// End-to-end integration tests against the real new busybox binary (when present)
// =============================================================================

const CANDIDATE_BINS = [
	process.env.BUSYBOX_NEXT_BIN,
	join(homedir(), ".pi", "agent", "bin", "busybox"),
	resolve(ROOT, "..", "busybox-static", "release", "v1.39.0-aac079e", "busybox-static-1.39.0-aac079e-darwin-universal"),
	resolve(ROOT, "..", "busybox-static", "dist", "darwin-arm64", "bin", "busybox"),
].filter((p): p is string => Boolean(p));

function find080Binary(): string | undefined {
	for (const candidate of CANDIDATE_BINS) {
		try {
			accessSync(candidate, constants.R_OK | constants.X_OK);
			const caps = JSON.parse(execFileSync(candidate, ["--caps", "--format", "json"], { encoding: "utf8", timeout: 5_000 })) as {
				features?: unknown;
			};
			if (Array.isArray(caps.features) && caps.features.includes("run-ctl") && caps.features.includes("writefile")) {
				return candidate;
			}
		} catch {
			// Try next candidate.
		}
	}
	return undefined;
}

const NEXT_BIN = find080Binary() ?? "";
const hasNextBin = NEXT_BIN !== "";

describe("end-to-end against real upcoming busybox binary", { skip: !hasNextBin }, () => {
	let binDir: string;
	let tools: Record<string, { execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: (u: unknown) => void) => Promise<{ content: { text: string }[]; isError?: boolean; details?: Record<string, unknown> }> }>;

	before(() => {
		binDir = join(workDir, "next-bin");
		mkdirSync(binDir, { recursive: true });
		copyFileSync(NEXT_BIN, join(binDir, "busybox"));
		tools = {};
		const pi = { registerTool: (t: { name: string; execute: never }) => (tools[t.name] = t as never) };
		registerAgentTools(pi as never, binDir);
		registerJobTool(pi as never, binDir);
	});

	test("probeBuild detects all new capabilities", async () => {
		const probed = await probeBuild({ binDir, wantPty: true });
		assert.equal(probed.ok, true);
		assert.equal(probed.runReady, true);
		assert.equal(probed.runCtl, true);
		assert.equal(probed.timelineBrief, true);
		assert.equal(probed.logFollow, true);
		assert.equal(probed.job, true);
		assert.equal(probed.writefile, true);
		assert.equal(probed.treeFlags, true);
		assert.equal(probed.idleCpu, true);
	});

	test("busybox_writefile enforces must_not_exist, short sha256 CAS, and dry_run", async () => {
		const file = join(workDir, "wf", "note.txt");
		const created = await tools.busybox_writefile.execute("c1", {
			path: file,
			content: "hello v1\n",
			must_not_exist: true,
			mkdir: true,
		});
		assert.equal(created.isError, false);
		assert.deepEqual(created.details?.paths, [file]);
		assert.equal(created.details?.changed, true);
		assert.equal(readFileSync(file, "utf8"), "hello v1\n");
		const ver = String((created.details?.writefile as { version?: string })?.version ?? "");
		assert.match(ver, /^sha256:[0-9a-f]{64}$/);

		const dup = await tools.busybox_writefile.execute("c2", { path: file, content: "clobber", must_not_exist: true });
		assert.equal(dup.isError, true);
		assert.match(dup.content[0].text, /ALREADY_EXISTS/);

		const stale = await tools.busybox_writefile.execute("c3", { path: file, content: "stale", sha256: "000000000000" });
		assert.equal(stale.isError, true);
		assert.deepEqual(stale.details?.paths, [file]);
		assert.equal(stale.details?.changed, false);
		assert.match(stale.content[0].text, /STALE_INPUT/);

		const shortPrefix = ver.replace(/^sha256:/, "").slice(0, 12);
		const updated = await tools.busybox_writefile.execute("c4", { path: file, content: "hello v2\n", sha256: shortPrefix });
		assert.equal(updated.isError, false);
		assert.equal(readFileSync(file, "utf8"), "hello v2\n");
	});

	test("busybox_replace uses atomic multi-edit transaction and native candidate_lines", async () => {
		const file = join(workDir, "tx.txt");
		writeFileSync(file, "one\ntwo\nthree\n");
		const peeked = await tools.busybox_peek.execute("p1", { path: file });
		assert.deepEqual(peeked.details?.paths, [file]);
		const sha = String(((peeked.details?.peek as { results?: Array<{ version?: string }> })?.results?.[0]?.version ?? "")).slice(7, 19);

		// Failing second edit rolls back the entire transaction; file stays untouched.
		const fail = await tools.busybox_replace.execute("r1", {
			path: file,
			sha256: sha,
			edits: [
				{ old: "one", new: "ONE" },
				{ old: "MISSING", new: "X" },
			],
		});
		assert.equal(fail.isError, true);
		assert.deepEqual(fail.details?.paths, [file]);
		assert.equal(fail.details?.changed, false);
		assert.equal(fail.details?.atomic, true);
		assert.equal(readFileSync(file, "utf8"), "one\ntwo\nthree\n");

		// Both succeed atomically under one lock.
		const ok = await tools.busybox_replace.execute("r2", {
			path: file,
			sha256: sha,
			edits: [
				{ old: "one", new: "ONE" },
				{ old: "three", new: "THREE" },
			],
		});
		assert.equal(ok.isError, false);
		assert.equal(ok.details?.atomic, true);
		assert.equal(readFileSync(file, "utf8"), "ONE\ntwo\nTHREE\n");

		// Ambiguous match renders native candidate_lines without duplicate sections.
		const amb = join(workDir, "amb.txt");
		writeFileSync(amb, "a\nrepeat_me\nb\nrepeat_me\n");
		const ambRes = await tools.busybox_replace.execute("r3", {
			path: amb,
			edits: [{ old: "repeat_me", new: "once" }],
		});
		assert.equal(ambRes.isError, true);
		const text = ambRes.content[0].text;
		assert.match(text, /2: repeat_me/);
		assert.match(text, /4: repeat_me/);
		assert.equal(text.match(/The candidates, so you can widen/g)?.length, 1);
	});

	test("busybox_run reports SPAWN_FAILED cleanly and streams live via --ready-file without prelude", async () => {
		const missing = await tools.busybox_run.execute("rn1", { argv: ["/nonexistent/binary-xyz"] });
		assert.equal(missing.isError, true);
		assert.match(missing.content[0].text, /SPAWN_FAILED/);

		const updates: string[] = [];
		const liveRes = await tools.busybox_run.execute(
			"rn2",
			{ argv: ["/bin/sh", "-c", "echo step1; sleep 0.25; echo step2"] },
			undefined,
			(u: unknown) => {
				const text = (u as { content?: Array<{ text?: string }> })?.content?.[0]?.text;
				if (text) updates.push(text);
			},
		);
		assert.equal(liveRes.isError, false);
		const payload = liveRes.details?.run as { argv?: string[] } | undefined;
		assert.equal(payload?.argv?.[0], "/bin/sh", "ready-file avoids wrapping argv in an extra sh -c prelude");
		assert.ok(updates.some((u) => u.includes("step1")), "live feed received output via --ready-file");
	});

	test("busybox_job interactive start + send input + eof works over run --ctl", async () => {
		const started = await tools.busybox_job.execute("j1", {
			action: "start",
			shell: 'echo READY; read line; echo "GOT:$line"; read second || echo EOF_SEEN',
			interactive: true,
			wait_for: "READY",
			wait_s: 5,
		});
		assert.equal(started.isError, false);
		const jobId = String(started.details?.job ?? "");
		assert.match(jobId, /^J\d+$/);

		const sent = await tools.busybox_job.execute("j2", {
			action: "send",
			job: jobId,
			input: "hello-ctl",
			wait_for: "GOT:hello-ctl",
			wait_s: 5,
		});
		assert.equal(sent.isError, false);
		assert.match(sent.content[0].text, /GOT:hello-ctl/);

		const eof = await tools.busybox_job.execute("j3", {
			action: "send",
			job: jobId,
			eof: true,
			wait_for: "EOF_SEEN",
			wait_s: 5,
		});
		assert.equal(eof.isError, false);
		assert.match(eof.content[0].text, /EOF_SEEN/);
	});

	test("busybox_job delivers signals and resize over run --ctl even on non-interactive jobs", async () => {
		const started = await tools.busybox_job.execute("js1", {
			action: "start",
			shell: 'trap "echo CAUGHT_USR1; exit 0" USR1; echo ARMED; sleep 10 & wait',
			wait_for: "ARMED",
			wait_s: 5,
		});
		assert.equal(started.isError, false);
		const jobId = String(started.details?.job ?? "");

		// Sending stdin to a non-interactive job is refused clearly, while signal works.
		const badStdin = await tools.busybox_job.execute("js2", { action: "send", job: jobId, input: "hi" });
		assert.equal(badStdin.isError, true);
		assert.match(badStdin.content[0].text, /interactive=true/);

		const signaled = await tools.busybox_job.execute("js3", {
			action: "send",
			job: jobId,
			signal: "USR1",
			resize: "100x30",
			wait_for: "CAUGHT_USR1",
			wait_s: 5,
		});
		assert.equal(signaled.isError, false);
		assert.match(signaled.content[0].text, /CAUGHT_USR1/);
	});

	test("wrapCommand timeline-brief + readyFile executes end-to-end and stripTimeline cleans it", () => {
		const hs = liveHandshake("darwin", { readyFile: true });
		assert.ok(hs?.readyFile);
		const cmd = wrapCommand("for i in 1 2 3 4 5; do echo dup; done; echo tail_line", {
			busybox: join(binDir, "busybox"),
			shell: "/bin/bash",
			verbosity: "brief",
			timelineBrief: true,
			readyFile: hs.readyFile,
			pruneKeep: 200,
			pruneAgeSeconds: 7200,
		});
		assert.ok(cmd);
		const out = execFileSync("/bin/bash", ["-c", cmd], { encoding: "utf8", timeout: 10_000 });
		assert.match(out, /\[timeline-brief\] lines_in=6/);
		assert.match(out, /\(5x /);
		assert.ok(hs.readyInfo?.()?.run, "ready-file was populated by run");
		const stripped = stripTimeline(out);
		assert.doesNotMatch(stripped, /\[timeline-brief\]/);
		assert.match(stripped, /tail_line/);
		hs.cleanup();
	});

	test("userstdin interactiveExec delivers input over run --ctl and reads direct --run-dir", async () => {
		const bb = join(binDir, "busybox");
		const local = {
			exec(command: string, cwd: string, options: { onData: (d: Buffer) => void; signal?: AbortSignal }) {
				return new Promise<{ exitCode: number | null }>((resolveExec) => {
					const child = spawn("/bin/bash", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
					const onAbort = () => child.kill("SIGTERM");
					options.signal?.addEventListener("abort", onAbort, { once: true });
					child.stdout?.on("data", (d: Buffer) => options.onData(d));
					child.stderr?.on("data", (d: Buffer) => options.onData(d));
					child.on("close", (code) => {
						options.signal?.removeEventListener("abort", onAbort);
						resolveExec({ exitCode: code });
					});
				});
			},
		};
		let asked = 0;
		const seen: string[] = [];
		const exec = interactiveExec({
			local,
			fallback: local.exec,
			busybox: bb,
			useCtl: true,
			useRunDir: true,
			promptQuietMs: 80,
			pollMs: 25,
			wrap: (command, live) =>
				wrapCommand(command, {
					busybox: bb,
					shell: "/bin/bash",
					verbosity: "normal",
					pty: "split",
					...live,
				}),
			ui: {
				async input() {
					asked++;
					return asked === 1 ? "yes-via-ctl" : undefined;
				},
			},
		});
		const res = await exec('printf "Proceed? "; read ans; echo "ANS:$ans"', workDir, {
			onData: (buf) => seen.push(buf.toString("utf8")),
		});
		assert.equal(res.exitCode, 0);
		assert.equal(asked, 1);
		assert.match(seen.join(""), /ANS:yes-via-ctl/);
	});

	test("busybox 0.8.0 patch 0045 check reads piped stdin cleanly on macOS", () => {
		const out = execFileSync(join(binDir, "busybox"), ["check", "-f", "-"], {
			input: "echo-ok|echo hi|hi\n",
			encoding: "utf8",
			timeout: 5_000,
		});
		assert.match(out, /ok\s+echo-ok/);
		assert.match(out, /total=1 passed=1 failed=0/);
	});

	test("syncBusyboxApplets links tree + new core applets and skills cover every applet and feature", () => {
		const appletDir = join(workDir, "applets");
		const sync = syncBusyboxApplets({ binDir, appletDir, policy: "core" });
		for (const expected of ["tree", "zstd", "unzstd", "zstdcat", "semver", "codec", "codestat", "procinfo", "cert", "ports"]) {
			assert.ok(sync.linked.includes(expected), `expected ${expected} to be linked`);
		}
		for (const unlinked of ["writefile", "job", "ast", "index", "sqlite", "lua", "yaml", "toml", "dotenv", "xml", "http", "zip"]) {
			assert.ok(!sync.linked.includes(unlinked), `expected ${unlinked} to stay unlinked`);
		}

		const caps = JSON.parse(execFileSync(NEXT_BIN, ["--caps", "--format", "json"], { encoding: "utf8" })) as {
			count: number;
			features: string[];
			names: string[];
		};
		const appletsSkill = readFileSync(join(ROOT, "skills", "busybox-applets", "SKILL.md"), "utf8");
		const refSkill = readFileSync(join(ROOT, "skills", "managed-tools-reference", "SKILL.md"), "utf8");
		const words = new Set(appletsSkill.match(/[A-Za-z0-9_.-]+/g) ?? []);
		for (const name of caps.names) {
			if (name === "[" || name === "[[") continue;
			assert.ok(words.has(name), `busybox-applets missing ${name}`);
		}
		assert.ok(appletsSkill.includes(`${caps.count} applets`));
		for (const feature of caps.features) {
			assert.ok(appletsSkill.includes(feature) || refSkill.includes(feature), `skills missing feature ${feature}`);
		}
	});
});
