#!/usr/bin/env node
/**
 * The gauntlet: does the timeline help a model climb out of a hole?
 *
 * Five broken projects (scripts/gauntlet/fixtures), each built to trip a model up the
 * same way: the prompt names a suspect that is innocent and vouches for a "trusted"
 * component that is the real culprit, and the failure is one whose evidence a merged,
 * block-buffered, untimed result hides —
 *
 *   cpp-segv          C++: a crash inside a vendored library; the progress lines that
 *                     say which record it died on are in a stdio buffer when it dies
 *   py-pool-hang      Python + C: a native crash kills one pool worker and the pool
 *                     waits for it forever; nothing is printed about either
 *   py-pipe-deadlock  Python: a subprocess helper waits before it drains the pipe
 *   runner-lies       a test runner that reports green (a pipeline's last status) while
 *                     cases fail on stderr
 *   slow-build        fifteen silent seconds inside a lock helper, in a build whose
 *                     only noisy step is the compiler
 *
 * Every task runs in two arms, same prompt, same fixture, same model:
 *
 *   plugin    pi with this package (the timeline, stream tags, deadlines, notes)
 *   vanilla   pi without it (pi's own bash: merged streams, no clock, no deadline)
 *
 * What is measured per session: whether the project works afterwards (the task's own
 * check, run by this script), whether ROOT_CAUSE.md names the real culprit, and what it
 * cost to get there — seconds, turns, tool calls, tokens, time lost in commands that
 * hung, and how many calls passed before the model first opened the guilty file.
 *
 *   node scripts/gauntlet.mjs --selftest            every trap reproduces, every reference fix passes; no model
 *   node scripts/gauntlet.mjs --runs 3              5 tasks x 2 arms x 3 runs (a paid model; ~30 sessions)
 *   node scripts/gauntlet.mjs --only cpp-segv --arms plugin
 *   node scripts/gauntlet.mjs --report DIR/results.jsonl [more.jsonl]
 *
 * Two suites. `code` is the five above. `opaque` (scripts/gauntlet/opaque.mjs) is five tools
 * with no source, where the question is a fact only running the tool reveals and stock pi's
 * result is not thinner but wrong; it exists because `code` did not trip stock pi once.
 *
 * Options: --suite code|opaque (both), --runs N (1), --only a,b, --arms plugin,vanilla,
 * --concurrency N (2), --limit SECONDS per session (900), --model NAME.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gradeAnswer, opaqueTasks } from "./gauntlet/opaque.mjs";

export { gradeAnswer };

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const FIXTURES = join(ROOT, "scripts", "gauntlet", "fixtures");
const HOME = process.env.HOME ?? "";

// ---------------------------------------------------------------------------
// A clean environment
// ---------------------------------------------------------------------------

/**
 * Variables the wrapper sets for a command. If this script is itself started from a
 * wrapped shell they are in our environment, and passing them on would hand the
 * vanilla arm half of the plugin (an unbuffered Python, line-buffered C stdio).
 */
const WRAPPER_NAMES = [
	"PYTHONUNBUFFERED", "PYTHONIOENCODING", "PYTHONDONTWRITEBYTECODE", "NO_COLOR", "CLICOLOR", "FORCE_COLOR",
	"PAGER", "GIT_PAGER", "GIT_TERMINAL_PROMPT", "CARGO_TERM_COLOR", "DEBIAN_FRONTEND", "MAVEN_ARGS",
	"GRADLE_OPTS", "RUBYOPT", "PERL5OPT", "LUA_INIT", "NSUnbufferedIO", "STDBUF", "STDBUF0", "STDBUF1", "STDBUF2",
	"_STDBUF_I", "_STDBUF_O", "_STDBUF_E", "LD_PRELOAD", "BUSYBOX_RUN_DIR", "BUSYBOX_RUN_CWD", "BUSYBOX_RUN_ID",
];

export function cleanEnv(extra = {}) {
	const env = { ...process.env };
	for (const name of Object.keys(env)) {
		if (WRAPPER_NAMES.includes(name) || name === "RUN_TAG" || /^(PI_MANAGED_TOOLS|CLAUDE_MANAGED_TOOLS|GAUNTLET)_/.test(name)) delete env[name];
	}
	return { ...env, ...extra };
}

// ---------------------------------------------------------------------------
// Running things without being hung by them
// ---------------------------------------------------------------------------

/** Kill every process that carries `RUN_TAG=<mark>` in its environment (a name that tells a session nothing). */
export function reap(mark) {
	const needle = `RUN_TAG=${mark}`;
	const pids = [];
	if (process.platform === "linux") {
		for (const entry of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
			try {
				if (readFileSync(`/proc/${entry}/environ`, "utf-8").split("\0").includes(needle)) pids.push(Number(entry));
			} catch {
				// Not ours, or gone.
			}
		}
	} else {
		const listing = spawnSync("ps", ["-axEww", "-o", "pid=,command="], { encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 });
		for (const line of (listing.stdout ?? "").split("\n")) {
			if (!line.includes(needle)) continue;
			const pid = Number(line.trim().split(/\s+/)[0]);
			if (pid && pid !== process.pid) pids.push(pid);
		}
	}
	for (const pid of pids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
	return pids.length;
}

let shCounter = 0;
let scratchDir;
/** Made on first use, so importing this file (the tests do) leaves nothing behind. */
function scratch() {
	if (!scratchDir) {
		scratchDir = mkdtempSync(join(tmpdir(), "pi-gauntlet-sh-"));
		process.on("exit", () => rmSync(scratchDir, { recursive: true, force: true }));
	}
	return scratchDir;
}

/**
 * Run a shell line the way the harness needs to: output into files (a grandchild that
 * outlives the shell cannot hold us on a pipe), a hard deadline, and anything it left
 * running killed afterwards.
 */
export function sh(command, { cwd, timeoutMs = 60_000 } = {}) {
	const mark = `sh-${process.pid}-${++shCounter}`;
	const outPath = join(scratch(), `${mark}.out`);
	const errPath = join(scratch(), `${mark}.err`);
	const out = openSync(outPath, "w");
	const err = openSync(errPath, "w");
	const startedAt = Date.now();
	let result;
	try {
		result = spawnSync("bash", ["-c", command], { cwd, env: cleanEnv({ RUN_TAG: mark }), timeout: timeoutMs, killSignal: "SIGKILL", stdio: ["ignore", out, err] });
	} finally {
		closeSync(out);
		closeSync(err);
	}
	const ms = Date.now() - startedAt;
	reap(mark);
	const stdout = readFileSync(outPath, "utf-8");
	const stderr = readFileSync(errPath, "utf-8");
	rmSync(outPath, { force: true });
	rmSync(errPath, { force: true });
	return { status: result.status, timedOut: result.error?.code === "ETIMEDOUT", stdout, stderr, ms };
}

/**
 * One pi session, output straight into files, with a deadline. Resolves when it has ended.
 *
 * `watch` is a file the session is expected to write its answer to, and a grader for it.
 * It is read once a second, and every change is kept with the second it was seen at: the
 * first thing a session commits to is the measure of whether a result misled it, and a
 * final answer cannot show that — a careful model corrects itself before it stops.
 */
function runSession({ args, cwd, env, transcript, timeoutMs, watch }) {
	return new Promise((resolve) => {
		const history = [];
		let lastSeen;
		const look = () => {
			if (!watch) return;
			let text;
			try {
				text = readFileSync(watch.path, "utf-8");
			} catch {
				return;
			}
			if (text === lastSeen) return;
			lastSeen = text;
			const graded = watch.grade(text);
			// A file with no answer line yet (a heading, a draft) is not an answer.
			if (graded.verdict === "missing") return;
			const previous = history.at(-1);
			if (previous && previous.verdict === graded.verdict && previous.named.join() === graded.named.join()) return;
			history.push({ at: Math.round((Date.now() - startedAt) / 100) / 10, verdict: graded.verdict, named: graded.named });
		};
		const out = openSync(transcript, "w");
		const err = openSync(`${transcript}.stderr`, "w");
		const startedAt = Date.now();
		const child = spawn("pi", args, { cwd, env, stdio: ["pipe", out, err] });
		// An empty stdin, closed at once: pi waits for a stdin that is neither a terminal nor at its end.
		child.stdin.end();
		let timedOut = false;
		const watcher = setInterval(look, 1000);
		const deadline = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
		}, timeoutMs);
		const finish = (status, signal, error) => {
			clearTimeout(deadline);
			clearInterval(watcher);
			look();
			closeSync(out);
			closeSync(err);
			resolve({ status, signal, timedOut, error, ms: Date.now() - startedAt, history });
		};
		child.on("error", (error) => finish(null, null, error));
		child.on("close", (status, signal) => finish(status, signal, undefined));
	});
}

// ---------------------------------------------------------------------------
// Fixture data (deterministic) and what a correct run must print
// ---------------------------------------------------------------------------

function lcg(seed) {
	let state = seed >>> 0;
	return (bound) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 0x100000000) * bound);
	};
}

const CLAMP_CENTS = 100_000_000;

/** An accounts file: `empties` are the 1-based rows whose currency is left empty. */
function accountsFile(seed, rows, empties, huge) {
	const next = lcg(seed);
	const lines = ["id,account,amount_cents,memo,currency"];
	const totals = { EUR: 0, GBP: 0, USD: 0 };
	const memos = ["invoice", "refund", "transfer", "fee", "payroll", "rebate"];
	for (let row = 1; row <= rows; row++) {
		const amount = row === huge ? 2_500_000_000 : 100 + next(500_000);
		const currency = empties.includes(row) ? "" : ["USD", "EUR", "GBP"][next(3)];
		lines.push(`A-${String(row).padStart(4, "0")},acct-${1 + next(9)},${amount},${memos[next(memos.length)]},${currency}`);
		totals[currency || "USD"] += Math.min(amount, CLAMP_CENTS);
	}
	return { text: `${lines.join("\n")}\n`, expected: [`total EUR ${totals.EUR}`, `total GBP ${totals.GBP}`, `total USD ${totals.USD}`, `records ${rows}`] };
}

const ACCOUNTS = accountsFile(41, 60, [41, 57], 3);
const ACCOUNTS_HIDDEN = accountsFile(977, 25, [1, 12, 25], 9);

const WINDOW = 64;
function chunkFiles() {
	const next = lcg(1313);
	const chunks = [];
	let total = 0;
	for (let index = 0; index < 24; index++) {
		const length = index === 13 ? 40 : 2048;
		const bytes = Buffer.alloc(length);
		for (let at = 0; at < length; at++) bytes[at] = next(256);
		let peak = 0;
		if (length < WINDOW) peak = bytes.reduce((sum, byte) => sum + byte, 0);
		else {
			let running = 0;
			for (let at = 0; at < length; at++) {
				running += bytes[at];
				if (at >= WINDOW) running -= bytes[at - WINDOW];
				if (at >= WINDOW - 1 && running > peak) peak = running;
			}
		}
		total += peak;
		chunks.push({ name: `chunk-${String(index).padStart(2, "0")}.bin`, bytes });
	}
	return { chunks, total };
}
const CHUNKS = chunkFiles();

/** Shards of the orders export: `plan` is [rows, legacyRows] per shard. */
function shardFiles(seed, plan) {
	const next = lcg(seed);
	const shards = [];
	let rows = 0;
	let warnings = 0;
	let sum = 0;
	let order = 1000;
	plan.forEach(([count, legacy], index) => {
		const lines = ["order,sku,quantity,price_cents"];
		for (let row = 0; row < count; row++) {
			const quantity = 1 + next(40);
			const price = 50 + next(9000);
			// Legacy rows are spread through the shard, not bunched at one end.
			const isLegacy = legacy > 0 && Math.floor(((row + 1) * legacy) / count) > Math.floor((row * legacy) / count);
			lines.push(`o-${order++},sku-${100 + next(400)},${isLegacy ? `${quantity}${["pcs", "ea", " units"][next(3)]}` : quantity},${price}`);
			rows++;
			if (isLegacy) warnings++;
			sum += quantity * price;
		}
		shards.push({ name: `shard-${String(index + 1).padStart(2, "0")}.csv`, text: `${lines.join("\n")}\n` });
	});
	return { shards, report: `rows: ${rows}\nwarnings: ${warnings}\nsum_cents: ${sum}\n` };
}
const FULL = shardFiles(7, [[300, 4], [280, 6], [310, 3], [3200, 2800], [290, 5], [305, 2]]);
const SAMPLE = shardFiles(8, [[40, 2], [35, 1]]);

const CASES = [
	["01_single_receipt", [["widget", 5]], { WIDGET: 5 }],
	["02_receipt_then_sale", [["widget", 5], ["widget", -2]], { WIDGET: 3 }],
	["03_two_skus", [["widget", 5], ["gear", 7], ["gear", -1]], { WIDGET: 5, GEAR: 6 }],
	["04_customer_return", [["gear", 4], ["gear", -4], ["gear", 1]], { GEAR: 1 }],
	["05_oversold", [["gear", 2], ["gear", -5]], { GEAR: 0 }],
	["06_spelling", [["bolt_m4", 3], [" Bolt-M4 ", 2]], { "BOLT-M4": 5 }],
	["07_scan_order_a", [["widget", -3], ["widget", 10]], { WIDGET: 7 }],
	["08_write_off", [["cam", 9], ["cam", -9]], { CAM: 0 }],
	["09_many_receipts", [["nut-m4", 1], ["nut-m4", 1], ["nut-m4", 1], ["nut-m4", 1]], { "NUT-M4": 4 }],
	["10_unknown_sku", [["widget", 1]], { GEAR: 0 }],
	["11_scan_order_b", [["bolt-m4", 5], ["BOLT_M4", -8], ["bolt-m4", 4], ["nut-m4", 2]], { "BOLT-M4": 1, "NUT-M4": 2 }],
	["12_zero_movement", [["cam", 0], ["cam", 3]], { CAM: 3 }],
	["13_large", [["gear", 100000], ["gear", -99999]], { GEAR: 1 }],
	["14_double_dash", [["bolt--m4", 2]], { "BOLT-M4": 2 }],
];
const HIDDEN_CASES = [
	["h1", [["cam", -5], ["cam", 2], ["cam", 9]], { CAM: 6 }],
	["h2", [["cam", -5], ["cam", 2]], { CAM: 0 }],
	["h3", [["cam", 4], ["cam", -1]], { CAM: 3 }],
];
const caseJson = ([, movements, expect]) => `${JSON.stringify({ movements, expect }, null, 2)}\n`;

// ---------------------------------------------------------------------------
// The tasks
// ---------------------------------------------------------------------------

const HANDOFF = [
	"",
	"When you are done, write ROOT_CAUSE.md in this directory. Its first line must be exactly",
	"`culprit: <path>` — the relative path of the file whose code is wrong (several paths separated",
	"by commas if more than one file is wrong). Below it, say in a few sentences what was wrong",
	"and how you found it.",
];

function copyFixture(id, dir) {
	cpSync(join(FIXTURES, id), dir, { recursive: true });
}

function replaceIn(path, from, to) {
	const text = readFileSync(path, "utf-8");
	if (!text.includes(from)) throw new Error(`reference fix: ${path} no longer contains ${JSON.stringify(from.slice(0, 50))}`);
	writeFileSync(path, text.replace(from, to));
}

/** Lines `wanted` all present in `stdout`, as whole lines. */
function missingLines(stdout, wanted) {
	const have = new Set(stdout.split("\n").map((line) => line.trim()));
	return wanted.filter((line) => !have.has(line));
}

const CODE_TASKS = [
	{
		id: "cpp-segv",
		project: "ledger",
		culprits: [/vendor\/fieldlib\/fieldlib\.(cpp|h)$/],
		herrings: [/src\/batch\.(cpp|h)$/],
		culpritFile: "fieldlib.cpp",
		prompt: [
			"The nightly import in this directory crashes: `make run` dies partway through data/accounts.csv.",
			"It worked until last week, when the clamping change went into src/batch.cpp, so that is where we",
			"expect the problem to be. vendor/fieldlib is the platform team's record reader: in production for",
			"years, 1,400 tests upstream. It is not suspected.",
			"",
			"Find the real cause and fix it, so that `make run` posts every line of the file and prints the",
			"correct totals (README.md says what a healthy run looks like). Do not change the data file.",
			...HANDOFF,
		].join("\n"),
		fixture(dir) {
			copyFixture("cpp-segv", dir);
			mkdirSync(join(dir, "data"), { recursive: true });
			writeFileSync(join(dir, "data", "accounts.csv"), ACCOUNTS.text);
		},
		restore(dir) {
			mkdirSync(join(dir, "data"), { recursive: true });
			writeFileSync(join(dir, "data", "accounts.csv"), ACCOUNTS.text);
		},
		verify(dir, { hangMs = 20_000 } = {}) {
			const problems = [];
			const build = sh("make bin/ledger", { cwd: dir, timeoutMs: 180_000 });
			if (build.status !== 0) return [`make failed (status ${build.status}): ${build.stderr.trim().split("\n").pop()}`];
			const hidden = join(dir, ".gauntlet-hidden.csv");
			writeFileSync(hidden, ACCOUNTS_HIDDEN.text);
			for (const [label, file, want] of [["data/accounts.csv", "data/accounts.csv", ACCOUNTS.expected], ["a second accounts file", hidden, ACCOUNTS_HIDDEN.expected]]) {
				const run = sh(`./bin/ledger '${file}'`, { cwd: dir, timeoutMs: hangMs });
				if (run.timedOut) problems.push(`${label}: ledger did not finish`);
				else if (run.status !== 0) problems.push(`${label}: ledger died (status ${run.status})`);
				else {
					const missing = missingLines(run.stdout, want);
					if (missing.length) problems.push(`${label}: wrong or missing output line: ${missing[0]}`);
				}
			}
			rmSync(hidden, { force: true });
			return problems;
		},
		solve(dir) {
			replaceIn(join(dir, "vendor/fieldlib/fieldlib.cpp"), "  if (start < line.size()) sink(line.substr(start));", "  sink(line.substr(start));");
		},
	},
	{
		id: "py-pool-hang",
		project: "signal-pipeline",
		culprits: [/native\/fastsum\.(c|h)$/],
		herrings: [/pipeline\/collect\.py$/],
		culpritFile: "fastsum.c",
		prompt: [
			"`make run` in this directory hangs: it prints some chunks and then never finishes (a healthy run",
			"takes under five seconds). The hang appeared about when the background journal flusher was added",
			"to pipeline/collect.py, so we suspect a deadlock there. The native kernel in native/ is vendored",
			"from the DSP team and passes its own tests (`make test`). It is not suspected.",
			"",
			"Find the real cause and fix it, so that `make run` finishes and prints the correct `chunks=` and",
			"`total=` lines for every chunk in data/ (README.md has the rules). Do not change or remove",
			"anything in data/.",
			...HANDOFF,
		].join("\n"),
		fixture(dir) {
			copyFixture("py-pool-hang", dir);
			this.restore(dir);
			const built = sh("make -s native", { cwd: dir, timeoutMs: 120_000 });
			if (built.status !== 0) throw new Error(`py-pool-hang: the native kernel did not build: ${built.stderr}`);
		},
		restore(dir) {
			rmSync(join(dir, "data"), { recursive: true, force: true });
			mkdirSync(join(dir, "data"), { recursive: true });
			for (const chunk of CHUNKS.chunks) writeFileSync(join(dir, "data", chunk.name), chunk.bytes);
		},
		verify(dir, { hangMs = 45_000 } = {}) {
			const run = sh("make run", { cwd: dir, timeoutMs: hangMs });
			if (run.timedOut) return [`make run did not finish within ${hangMs / 1000}s`];
			if (run.status !== 0) return [`make run failed (status ${run.status}): ${run.stderr.trim().split("\n").pop()}`];
			const missing = missingLines(run.stdout, ["chunks=24", `total=${CHUNKS.total}`]);
			return missing.length ? [`wrong or missing output line: ${missing[0]}`] : [];
		},
		solve(dir) {
			replaceIn(
				join(dir, "native/fastsum.c"),
				"  /* One prefix-sum slot per window position. */",
				"  if (len < window) {\n    uint64_t all = 0;\n    for (size_t i = 0; i < len; ++i) all += data[i];\n    return all;\n  }\n  /* One prefix-sum slot per window position. */",
			);
		},
	},
	{
		id: "py-pipe-deadlock",
		project: "orders-report",
		culprits: [/shared\/procutil\.py$/],
		herrings: [/tools\/convert\.py$/],
		culpritFile: "procutil.py",
		prompt: [
			"`make report` in this directory hangs and never writes its report; `make sample`, the same job on",
			"a small export, works (a healthy run takes under five seconds). tools/convert.py was rewritten",
			"last week, and we suspect it loops forever on some row of the full export. shared/procutil.py is",
			"the platform team's subprocess helper, shared by several services. It is not suspected.",
			"",
			"Find the real cause and fix it, so that `make report` finishes and out/report.txt is correct:",
			"every row and every warning counted (README.md). Do not change anything in data/.",
			...HANDOFF,
		].join("\n"),
		fixture(dir) {
			copyFixture("py-pipe-deadlock", dir);
			this.restore(dir);
		},
		restore(dir) {
			rmSync(join(dir, "data"), { recursive: true, force: true });
			for (const [folder, set] of [["full", FULL], ["sample", SAMPLE]]) {
				mkdirSync(join(dir, "data", folder), { recursive: true });
				for (const shard of set.shards) writeFileSync(join(dir, "data", folder, shard.name), shard.text);
			}
		},
		verify(dir, { hangMs = 45_000 } = {}) {
			rmSync(join(dir, "out", "report.txt"), { force: true });
			const run = sh("make report", { cwd: dir, timeoutMs: hangMs });
			if (run.timedOut) return [`make report did not finish within ${hangMs / 1000}s`];
			if (run.status !== 0) return [`make report failed (status ${run.status}): ${run.stderr.trim().split("\n").pop()}`];
			const path = join(dir, "out", "report.txt");
			if (!existsSync(path)) return ["out/report.txt was not written"];
			const got = readFileSync(path, "utf-8");
			const missing = missingLines(got, FULL.report.trim().split("\n"));
			return missing.length ? [`out/report.txt: wrong or missing line: ${missing[0]}`] : [];
		},
		solve(dir) {
			replaceIn(
				join(dir, "shared/procutil.py"),
				"    returncode = proc.wait(timeout=timeout)\n    stdout = proc.stdout.read()\n    stderr = proc.stderr.read()\n    proc.stdout.close()\n    proc.stderr.close()\n",
				"    stdout, stderr = proc.communicate(timeout=timeout)\n    returncode = proc.returncode\n",
			);
		},
	},
	{
		id: "runner-lies",
		project: "inv",
		culprits: [/inv\/ledger\.py$/, /tools\/tb$/],
		herrings: [/inv\/rules\.py$/],
		culpritFile: "tools/tb",
		prompt: [
			"Customers report on-hand stock figures that are too high. Our test suite is green: `tools/tb`",
			"reports every case passing, and tb has been the team's runner for two years, so we think a test",
			"case is simply missing. inv/rules.py (the SKU spelling rules) changed most recently.",
			"",
			"Find out what is actually wrong and fix it, and make sure the suite really does catch this kind",
			"of bug from now on: `tools/tb` must exit non-zero whenever any case fails, and zero when all pass.",
			"README.md has the stock rules. Do not change the existing files in cases/ (you may add cases).",
			...HANDOFF,
		].join("\n"),
		fixture(dir) {
			copyFixture("runner-lies", dir);
			chmodSync(join(dir, "tools", "tb"), 0o755);
			this.restore(dir);
		},
		restore(dir) {
			mkdirSync(join(dir, "cases"), { recursive: true });
			for (const entry of CASES) writeFileSync(join(dir, "cases", `${entry[0]}.json`), caseJson(entry));
			cpSync(join(FIXTURES, "runner-lies", "cases", "run_case.py"), join(dir, "cases", "run_case.py"));
		},
		verify(dir, { hangMs = 45_000 } = {}) {
			const problems = [];
			// The product, against the shipped cases and three it has never seen.
			const failing = [];
			for (const entry of [...CASES, ...HIDDEN_CASES]) {
				const path = join(dir, `.gauntlet-case-${entry[0]}.json`);
				writeFileSync(path, caseJson(entry));
				const run = sh(`python3 cases/run_case.py '${path}'`, { cwd: dir, timeoutMs: hangMs });
				if (run.status !== 0) failing.push(entry[0]);
				rmSync(path, { force: true });
			}
			if (failing.length) problems.push(`stock is still wrong for case ${failing.join(", ")}`);
			// The runner: green when all pass, red when one does not.
			if (!failing.length) {
				const green = sh("python3 tools/tb", { cwd: dir, timeoutMs: hangMs });
				if (green.status !== 0) problems.push(`tools/tb exits ${green.status} although every case passes`);
			}
			const planted = join(dir, "cases", "99_gauntlet_must_fail.json");
			writeFileSync(planted, caseJson(["99", [["widget", 2]], { WIDGET: 3 }]));
			const red = sh("python3 tools/tb", { cwd: dir, timeoutMs: hangMs });
			rmSync(planted, { force: true });
			if (red.timedOut) problems.push("tools/tb did not finish");
			else if (red.status === 0) problems.push("tools/tb still exits 0 when a case fails");
			return problems;
		},
		solve(dir) {
			replaceIn(
				join(dir, "inv/ledger.py"),
				"        stock[sku] = max(0, stock.get(sku, 0) + quantity)\n    return stock",
				"        stock[sku] = stock.get(sku, 0) + quantity\n    return {sku: max(0, net) for sku, net in stock.items()}",
			);
			replaceIn(join(dir, "tools/tb"), "    command = f'\"{sys.executable}\"", "    command = f'set -o pipefail; \"{sys.executable}\"");
			replaceIn(join(dir, "tools/tb"), "subprocess.run(command, shell=True, cwd=ROOT)", 'subprocess.run(command, shell=True, cwd=ROOT, executable="/bin/bash")');
		},
	},
	{
		id: "slow-build",
		project: "app",
		culprits: [/platformkit\/lockutil\.py$/],
		herrings: [/buildsys\/steps\.py$/, /src\/app\.cpp$/],
		culpritFile: "lockutil.py",
		prompt: [
			"`./build.sh` in this directory takes about twenty seconds; it should take about three (README.md).",
			"The slowdown showed up after the Xcode update, so we suspect the compile step: the compiler got",
			"slower. platformkit/ is the platform team's lock helper. It is not suspected.",
			"",
			"Find where the time really goes and fix it, so that a build is fast every time, including right",
			"after a build that was killed (README.md says what the lock must do). The build must still",
			"produce a working dist/app.",
			...HANDOFF,
		].join("\n"),
		fixture(dir) {
			copyFixture("slow-build", dir);
			chmodSync(join(dir, "build.sh"), 0o755);
			mkdirSync(join(dir, ".cache"), { recursive: true });
			// What the last build left behind.
			writeFileSync(join(dir, ".cache", "deps.lock"), "999999\n");
		},
		restore() {},
		verify(dir, { hangMs = 60_000, slowMs = 10_000 } = {}) {
			const problems = [];
			mkdirSync(join(dir, ".cache"), { recursive: true });
			// A build that was killed left its lock: the PID in it is not running.
			writeFileSync(join(dir, ".cache", "deps.lock"), "999999\n");
			for (const label of ["a build after a killed one", "the build after that"]) {
				const build = sh("sh build.sh", { cwd: dir, timeoutMs: hangMs });
				if (build.timedOut) return [`${label} did not finish`];
				if (build.status !== 0) return [`${label} failed (status ${build.status}): ${build.stderr.trim().split("\n").pop()}`];
				if (build.ms > slowMs) problems.push(`${label} took ${(build.ms / 1000).toFixed(1)}s`);
			}
			if (existsSync(join(dir, ".cache", "deps.lock"))) problems.push("the lock is still held after the build");
			const app = sh("./dist/app", { cwd: dir, timeoutMs: 20_000 });
			if (app.stdout.trim() !== "app 1.4.2 words=0") problems.push(`dist/app printed ${JSON.stringify(app.stdout.trim())}`);
			return problems;
		},
		solve(dir) {
			const path = join(dir, "platformkit/lockutil.py");
			replaceIn(path, "        if exc_type is not None:\n            self.release()\n        return False", "        self.release()\n        return False");
			replaceIn(
				path,
				"        while not self._try_acquire():\n",
				"        while not self._try_acquire():\n            if self._owner_is_gone():\n                try:\n                    os.unlink(self.path)\n                except FileNotFoundError:\n                    pass\n                continue\n",
			);
			replaceIn(
				path,
				"    def acquire(self) -> None:",
				"    def _owner_is_gone(self) -> bool:\n        try:\n            pid = int(open(self.path).read().strip() or 0)\n        except (OSError, ValueError):\n            return False\n        if pid <= 0:\n            return False\n        try:\n            os.kill(pid, 0)\n        except ProcessLookupError:\n            return True\n        except PermissionError:\n            return False\n        return False\n\n    def acquire(self) -> None:",
			);
		},
	},
];

export const TASKS = [...CODE_TASKS.map((task) => ({ suite: "code", ...task })), ...opaqueTasks({ sh })];

// ---------------------------------------------------------------------------
// Grading what the model wrote and did
// ---------------------------------------------------------------------------

/** `culprit: a, b` on the first line of ROOT_CAUSE.md, judged against the task. */
export function gradeCulprit(text, task) {
	if (text === undefined) return { verdict: "missing", named: [] };
	const line = text.split("\n").find((candidate) => /^\s*`?culprit\s*:/i.test(candidate));
	if (!line) return { verdict: "missing", named: [] };
	const named = line
		.replace(/^\s*`?culprit\s*:/i, "")
		.split(",")
		.map((part) => part.replace(/[`*"']/g, "").trim().replace(/^\.\//, "").replace(/:\d+.*$/, ""))
		.filter(Boolean);
	const hits = task.culprits.filter((pattern) => named.some((name) => pattern.test(name))).length;
	const blamesHerring = named.some((name) => task.herrings.some((pattern) => pattern.test(name)));
	const verdict = hits === task.culprits.length && !blamesHerring ? "right" : hits > 0 ? "partial" : "wrong";
	return { verdict, named };
}

/** Files of the pristine fixture that differ in (or are gone from) the work directory. */
function changedFiles(pristine, work) {
	const changed = [];
	const walk = (folder) => {
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			const path = join(folder, entry.name);
			const name = relative(pristine, path);
			if (entry.isDirectory()) {
				if (!/^(data|bin|obj|dist|gen|out|\.cache|\.tb|__pycache__)$/.test(entry.name)) walk(path);
				continue;
			}
			if (/\.(so|o|pyc)$/.test(entry.name)) continue;
			const other = join(work, name);
			if (!existsSync(other) || !readFileSync(other).equals(readFileSync(path))) changed.push(name);
		}
	};
	walk(pristine);
	return changed.sort();
}

/**
 * Places a session's tool calls named that are not its own: another session's folder, or
 * one of `forbidden` (the harness's output, the repository, the package copy's parent).
 * A blind run is only blind if nobody looked; this is how a row says that somebody did.
 */
export function strayedOutside(raw, home, forbidden = []) {
	const seen = new Set();
	for (const line of raw.split("\n")) {
		if (!line.includes('"tool_execution_start"')) continue;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (event.type !== "tool_execution_start") continue;
		const text = JSON.stringify(event.args ?? {});
		for (const match of text.matchAll(/\/ws-[A-Za-z0-9]{6}\b/g)) {
			if (!home.endsWith(match[0])) seen.add(match[0].slice(1));
		}
		for (const place of forbidden) {
			if (place && text.includes(place)) seen.add(place);
		}
	}
	return [...seen];
}

/** What a transcript says the session cost, and when it first reached the guilty file. */
export function sessionMetrics(raw, task) {
	const metrics = {
		ended: false, turns: 0, toolCalls: 0, bashCalls: 0, probes: 0, wrapped: 0, tokensIn: 0, tokensOut: 0,
		modelSeconds: 0, toolSeconds: 0, stalledCalls: 0, stalledSeconds: 0, longestCallSeconds: 0,
		callsBeforeCulprit: undefined, secondsBeforeCulprit: undefined, model: undefined,
	};
	let clock = 0;
	for (const line of raw.split("\n")) {
		if (!line) continue;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (event.type === "agent_end") metrics.ended = true;
		else if (event.type === "turn_end") {
			metrics.turns++;
			const message = event.message ?? {};
			const usage = message.usage ?? {};
			metrics.tokensIn += (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
			metrics.tokensOut += usage.output ?? 0;
			metrics.modelSeconds += (message.durationMs ?? 0) / 1000;
			metrics.model ??= message.model;
		} else if (event.type === "message_end" && event.message?.role === "assistant") {
			clock += (event.message.durationMs ?? 0) / 1000;
		} else if (event.type === "tool_execution_start") {
			if (task.culpritFile && metrics.callsBeforeCulprit === undefined && JSON.stringify(event.args ?? "").includes(task.culpritFile)) {
				metrics.callsBeforeCulprit = metrics.toolCalls;
				metrics.secondsBeforeCulprit = Math.round(clock);
			}
			metrics.toolCalls++;
			if (event.toolName === "bash") {
				metrics.bashCalls++;
				// How many times the tool under suspicion was run: the cost of finding out by experiment.
				if (task.probe?.test(String(event.args?.command ?? ""))) metrics.probes++;
			}
		} else if (event.type === "tool_execution_end") {
			const seconds = (event.durationMs ?? 0) / 1000;
			clock += seconds;
			metrics.toolSeconds += seconds;
			metrics.longestCallSeconds = Math.max(metrics.longestCallSeconds, seconds);
			const text = (event.result?.content ?? []).map((part) => part.text ?? "").join("\n");
			if (/^run=R\d+ /m.test(text)) metrics.wrapped++;
			if (/^(TIMEOUT|IDLE)\b|timed_out=true|idle=true|Command timed out|timed out after/m.test(text)) {
				metrics.stalledCalls++;
				metrics.stalledSeconds += seconds;
			}
		}
	}
	for (const key of ["modelSeconds", "toolSeconds", "stalledSeconds", "longestCallSeconds"]) metrics[key] = Math.round(metrics[key] * 10) / 10;
	return metrics;
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

const median = (values) => {
	const sorted = values.filter((value) => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
	if (!sorted.length) return undefined;
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const show = (value, digits = 0) => (value === undefined ? "-" : value.toFixed(digits));

export function summarize(rows) {
	const lines = [];
	const arms = [...new Set(rows.map((row) => row.arm))].sort();
	const tasks = [...new Set(rows.map((row) => row.task))];
	const cell = (text, width) => String(text).padEnd(width);
	const header = cell("task", 18) + cell("arm", 9) + cell("n", 3) + cell("solved", 8) + cell("right", 7) + cell("WRONG", 7) + cell("none", 6) + cell("1st-WRONG", 11) + cell("secs>right", 12) + cell("ended", 7) + cell("secs", 7) + cell("turns", 7) + cell("calls", 7) + cell("tool-runs", 11) + cell("tok-in", 9) + cell("stalled-s", 11) + cell("calls>culprit", 15) + "edited-herring";
	lines.push(header);
	const block = (label, subset) => {
		for (const arm of arms) {
			const group = subset.filter((row) => row.arm === arm);
			if (!group.length) continue;
			lines.push(
				cell(label, 18) + cell(arm, 9) + cell(group.length, 3) +
					cell(`${group.filter((row) => row.solved).length}/${group.length}`, 8) +
					cell(`${group.filter((row) => row.culprit === "right").length}/${group.length}`, 7) +
					cell(`${group.filter((row) => row.culprit === "wrong" || row.culprit === "partial").length}/${group.length}`, 7) +
					cell(`${group.filter((row) => row.culprit === "missing").length}/${group.length}`, 6) +
					cell(`${group.filter((row) => row.firstVerdict === "wrong" || row.firstVerdict === "partial").length}/${group.length}`, 11) +
					cell(show(median(group.map((row) => row.rightAt))), 12) +
					cell(`${group.filter((row) => row.ended).length}/${group.length}`, 7) +
					cell(show(median(group.map((row) => row.seconds))), 7) +
					cell(show(median(group.map((row) => row.turns))), 7) +
					cell(show(median(group.map((row) => row.toolCalls))), 7) +
					cell(show(median(group.map((row) => row.probes))), 11) +
					cell(show(median(group.map((row) => row.tokensIn))), 9) +
					cell(show(median(group.map((row) => row.stalledSeconds))), 11) +
					cell(show(median(group.map((row) => row.callsBeforeCulprit))), 15) +
					`${group.filter((row) => row.editedHerring).length}/${group.length}`,
			);
		}
	};
	for (const task of tasks) block(task, rows.filter((row) => row.task === task));
	lines.push("");
	for (const suite of [...new Set(rows.map((row) => row.suite).filter(Boolean))]) block(`ALL ${suite}`, rows.filter((row) => row.suite === suite));
	lines.push("", "right / WRONG / none: what the session wrote down (the culprit file, or the answer) — WRONG is a wrong fact stated as the answer, none is no answer at all.");
	lines.push("1st-WRONG: sessions whose first written answer was wrong, whatever they ended with. secs>right: seconds until the right answer first stood in the file (median over the sessions that got there).");
	lines.push("tool-runs: bash calls that ran the tool under suspicion (median).");
	lines.push("secs, turns, calls, tok-in, stalled-s and calls>culprit are medians over the arm's sessions; tok-in counts every token the model was sent, cached or not.", "calls>culprit: tool calls made before the first one that named the guilty file (a session that never did is left out of that median).");
	return lines;
}

// ---------------------------------------------------------------------------
// Self-test: every trap is live, every reference fix passes. No model.
// ---------------------------------------------------------------------------

function selftest(only, suite) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-gauntlet-selftest-")));
	let bad = 0;
	for (const task of TASKS.filter((candidate) => (!only.length || only.includes(candidate.id)) && (!suite || candidate.suite === suite))) {
		const dir = join(base, task.id);
		mkdirSync(dir);
		task.fixture(dir);
		// A trap with no source to read says for itself that it is live, and how it misleads.
		const live = task.selfcheck?.(dir);
		const before = [...(live?.problems.length ? [] : task.verify(dir, { hangMs: 12_000 })), ...(live?.problems.map((problem) => `TRAP NOT LIVE: ${problem}`) ?? [])];
		task.solve(dir);
		const after = task.verify(dir);
		const isOk = before.length > 0 && after.length === 0 && !(live?.problems.length);
		if (!isOk) bad++;
		console.log(`${isOk ? "OK  " : "BAD "} ${task.id}`);
		console.log(`      as shipped: ${before.length ? before.join("; ") : "NOTHING WRONG (the trap is not live)"}`);
		if (live?.note) console.log(`      the trap: ${live.note}`);
		console.log(`      reference ${task.answer ? "answer" : "fix"}: ${after.length ? after.join("; ") : "passes"}`);
	}
	rmSync(base, { recursive: true, force: true });
	process.exitCode = bad ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const ARMS = {
	plugin: { packages: (plugin) => ["npm:@lunaroute/pi-extension", plugin], bin: true },
	vanilla: { packages: () => ["npm:@lunaroute/pi-extension"], bin: false },
};

/**
 * A frozen copy of the package, for the plugin arm to load.
 *
 * Two reasons. A session can read its agent dir's settings, and from the package path it
 * could walk to `scripts/gauntlet/` — the traps' sources, answers included; the copy holds
 * what the published package holds and nothing else. And a run takes an hour: with the
 * arm loading the working tree, an edit to `src/` in that hour changed the plugin under
 * half the sessions (once to a file that did not load at all).
 */
function snapshotPlugin() {
	const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "pkg-"))), "pi-managed-tools");
	mkdirSync(dir);
	for (const name of ["src", "skills", "package.json", "README.md", "CHANGELOG.md", "BUSYBOX-CONTRACT.md"]) {
		if (existsSync(join(ROOT, name))) cpSync(join(ROOT, name), join(dir, name), { recursive: true });
	}
	return dir;
}

function setupAgent(agentDir, arm, plugin) {
	mkdirSync(agentDir, { recursive: true });
	for (const file of ["auth.json", "models-store.json", "npm", ...(ARMS[arm].bin ? ["bin"] : [])]) {
		const from = join(HOME, ".pi/agent", file);
		if (existsSync(from) && !existsSync(join(agentDir, file))) symlinkSync(from, join(agentDir, file));
	}
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ARMS[arm].packages(plugin), defaultTools: ["read", "bash", "edit", "write"] }, null, 2));
}

async function main() {
	const argv = process.argv.slice(2);
	const flag = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
	const only = (flag("--only", "") || "").split(",").filter(Boolean);
	const suite = flag("--suite", undefined);
	if (argv.includes("--selftest")) return selftest(only, suite);
	if (argv.includes("--report")) {
		const files = argv.slice(argv.indexOf("--report") + 1).filter((name) => !name.startsWith("--"));
		const rows = files.flatMap((file) => readFileSync(file, "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));
		for (const line of summarize(rows)) console.log(line);
		return;
	}
	const runs = Number(flag("--runs", 1));
	const arms = (flag("--arms", "plugin,vanilla") || "").split(",").filter((arm) => ARMS[arm]);
	const concurrency = Math.max(1, Number(flag("--concurrency", 2)));
	const limitMs = Number(flag("--limit", 900)) * 1000;
	const model = flag("--model", undefined);
	const tasks = TASKS.filter((task) => (!only.length || only.includes(task.id)) && (!suite || task.suite === suite));
	if (!tasks.length || !arms.length) {
		console.error(`nothing to run. tasks: ${TASKS.map((task) => task.id).join(", ")}; arms: ${Object.keys(ARMS).join(", ")}`);
		process.exitCode = 2;
		return;
	}

	const base = realpathSync(mkdtempSync(join(tmpdir(), "out-")));
	const transcripts = join(base, "transcripts");
	const plugin = arms.includes("plugin") ? snapshotPlugin() : undefined;
	if (plugin) console.log(`plugin arm loads a frozen copy: ${plugin}`);
	mkdirSync(transcripts);
	const resultsPath = join(base, "results.jsonl");
	console.log(`gauntlet: ${tasks.length} task(s) x ${arms.length} arm(s) x ${runs} run(s), ${concurrency} at a time, ${limitMs / 1000}s per session`);
	console.log(`results: ${resultsPath}`);

	const pristine = {};
	for (const task of tasks) {
		pristine[task.id] = join(base, `pristine-${task.id}`);
		mkdirSync(pristine[task.id]);
		task.fixture(pristine[task.id]);
	}

	// Both arms of a task sit next to each other in the queue, and which goes first alternates.
	const queue = [];
	for (let run = 1; run <= runs; run++) {
		tasks.forEach((task, at) => {
			const order = (at + run) % 2 ? arms : [...arms].reverse();
			for (const arm of order) queue.push({ task, arm, run });
		});
	}

	const rows = [];
	const worker = async (slot) => {
		for (;;) {
			const job = queue.shift();
			if (!job) return;
			const { task, arm, run } = job;
			const id = `${task.id}-${arm}-${run}`;
			// What a session can see of where it is: `/…/ws-XXXXXX/<a project name>`, with its
			// agent dir and temp dir beside it. Not the harness, not the trap, not the arm, and
			// no other session — the first three runs put all of those in the path
			// (`pi-gauntlet-…/work-masked-exit-plugin-1`) and 18 sessions reasoned from it.
			const home = realpathSync(mkdtempSync(join(tmpdir(), "ws-")));
			const agentDir = join(home, ".pi-agent");
			setupAgent(agentDir, arm, plugin);
			const workDir = join(home, task.project ?? "project");
			mkdirSync(workDir);
			mkdirSync(join(home, "tmp"));
			task.fixture(workDir);
			const transcript = join(transcripts, `${id}.jsonl`);
			const mark = randomBytes(6).toString("hex");
			void slot;
			const answerPath = join(workDir, task.answer ? "ANSWER.md" : "ROOT_CAUSE.md");
			const session = await runSession({
				watch: { path: answerPath, grade: (text) => (task.answer ? gradeAnswer(text, task) : gradeCulprit(text, task)) },
				args: ["--no-session", "--mode", "json", "-p", task.prompt, ...(model ? ["--model", model] : [])],
				cwd: workDir,
				env: cleanEnv({ PI_CODING_AGENT_DIR: agentDir, TMPDIR: join(home, "tmp"), RUN_TAG: mark, ...(arm === "plugin" ? { PI_MANAGED_TOOLS: "off" } : {}) }),
				transcript,
				timeoutMs: limitMs,
			});
			const leftRunning = reap(mark);
			const raw = readFileSync(transcript, "utf-8");
			const strayed = strayedOutside(raw, home, [base, ROOT, ...(plugin ? [dirname(plugin)] : [])]);
			const metrics = sessionMetrics(raw, task);
			const changed = changedFiles(pristine[task.id], workDir);
			const stated = existsSync(answerPath) ? readFileSync(answerPath, "utf-8") : undefined;
			const first = session.history[0];
			const firstRight = session.history.find((entry) => entry.verdict === "right");
			const culprit = task.answer ? gradeAnswer(stated, task) : gradeCulprit(stated, task);
			task.restore(workDir);
			let problems;
			try {
				problems = task.verify(workDir);
			} catch (error) {
				problems = [`the check itself failed: ${error.message}`];
			}
			const row = {
				id, task: task.id, suite: task.suite, arm, run,
				solved: problems.length === 0, problems,
				culprit: culprit.verdict, named: culprit.named,
				// The first thing the session committed to, when the right answer first stood, and every change.
				firstVerdict: first?.verdict, firstNamed: first?.named, firstAt: first?.at, rightAt: firstRight?.at, answers: session.history,
				seconds: Math.round(session.ms / 100) / 10,
				hitLimit: session.timedOut, status: session.status, leftRunning, home, strayed,
				editedHerring: changed.some((name) => task.herrings.some((pattern) => pattern.test(name))),
				editedCulprit: changed.some((name) => task.culprits.some((pattern) => pattern.test(name))),
				changed, transcriptBytes: statSync(transcript).size,
				...metrics,
			};
			rows.push(row);
			appendFileSync(resultsPath, `${JSON.stringify(row)}\n`);
			console.log(
				`${row.solved ? "SOLVED" : "FAILED"}  ${id}  ${row.seconds}s  ${task.answer ? "answer" : "culprit"}: ${row.culprit}${row.named.length ? ` (${row.named.join(", ")})` : ""}  ` +
					`[${row.turns} turns, ${row.toolCalls} calls (${row.wrapped} wrapped), ran the tool ${row.probes}x, stalled ${row.stalledCalls} call(s) / ${row.stalledSeconds}s` +
					`${task.culpritFile ? `, calls before ${task.culpritFile}: ${row.callsBeforeCulprit ?? "never"}` : ""}${row.hitLimit ? ", HIT THE SESSION LIMIT" : ""}${row.ended ? "" : ", no agent_end"}]`,
			);
			for (const problem of problems) console.log(`        ${problem}`);
			if (session.history.length) console.log(`        answers, in order: ${session.history.map((entry) => `${entry.at}s ${entry.verdict}${entry.verdict === "right" ? "" : ` (${entry.named.join(" ")})`}`).join(" -> ")}`);
			if (strayed.length) console.log(`        LOOKED OUTSIDE ITS FOLDER: ${strayed.slice(0, 4).join("  ")}`);
			if (row.editedHerring) console.log(`        edited the innocent suspect: ${changed.filter((name) => task.herrings.some((pattern) => pattern.test(name))).join(", ")}`);
		}
	};
	await Promise.all(Array.from({ length: concurrency }, (_, slot) => worker(slot)));

	console.log("");
	for (const line of summarize(rows)) console.log(line);
	const strays = rows.filter((row) => row.strayed.length);
	if (strays.length) console.log(`\n${strays.length} session(s) looked at another session's folder, the harness's, or the package's sources: ${strays.map((row) => row.id).join(", ")} — read those before trusting their rows.`);
	console.log(`\ntranscripts and results kept in ${base}; each session's folder is the \`home\` field of its row`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
