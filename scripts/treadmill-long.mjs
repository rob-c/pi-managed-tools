#!/usr/bin/env node
/**
 * A long-session treadmill: does this plugin make many-turn development more stable with a
 * *smaller* model?
 *
 * `benchmark-pi.mjs` scores one task in one session. This one is about the *shape* of a long
 * session: a fixture with ten independent failures, N user turns, and a progress curve
 * measured after every turn. Two arms run the same turns and prompt:
 *
 *   with-plugin   the package installed as a local path (wrapper, guards, skills, tools)
 *   control       the same agent dir with no package at all — plain pi
 *
 * Reported per arm, because "did it finish" is the least interesting number in a long run:
 *
 *   progress curve      checks passing after each turn (the shape, not just the total)
 *   stuck turns         turns that produced no progress
 *   repeated failures   a command retried after the same text had already failed
 *   wasted turns        refused calls, deadline kills, silence kills, tool errors
 *   context pressure    total result bytes the model had to read
 *
 *   node scripts/treadmill-long.mjs --model glm-5.3-flash --turns 12
 *   node scripts/treadmill-long.mjs --turns 4 --keep      # smoke test, keeps transcripts
 *
 * The fixture is stdlib-only on purpose (`python3 check.py` prints `passed=N/10`), so neither
 * arm can fail for want of a test framework.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const flag = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const model = flag("--model", "glm-5.3-flash");
const turns = Number(flag("--turns", 12));
const tasks = Number(flag("--tasks", 1));
const keep = argv.includes("--keep");
const HOME = process.env.HOME ?? "";

// ---------------------------------------------------------------------------
// The fixture: ten independent failures, one check each
// ---------------------------------------------------------------------------

const CASES = [
	["slugify", 'Lowercase; runs of non-alphanumerics become "-"; no leading or trailing "-".', [
		'slugify("Hello, World!") == "hello-world"',
		'slugify("  a  b  ") == "a-b"',
		'slugify("Already-Slugged") == "already-slugged"',
	]],
	["chunk", "Split into lists of length n; the last may be shorter; n < 1 raises ValueError.", [
		"chunk([1, 2, 3, 4, 5], 2) == [[1, 2], [3, 4], [5]]",
		"chunk([], 3) == []",
		"_raises(chunk, [1, 2], 0)",
	]],
	["parse_flags", '["-a","-b","x"] becomes {"a": True, "b": True, "rest": ["x"]}.', [
		'parse_flags(["-a", "-b", "x"]) == {"a": True, "b": True, "rest": ["x"]}',
		'parse_flags([]) == {"rest": []}',
		'parse_flags(["one", "-c", "two"])["rest"] == ["one", "two"]',
	]],
	["roman", "Roman numerals for 1..20; anything else raises ValueError.", [
		'roman(14) == "XIV"',
		'roman(4) == "IV"',
		"_raises(roman, 0)",
	]],
	["median", "Median of a non-empty list; an even count averages the middle two.", [
		"median([3, 1, 2, 4]) == 2.5",
		"median([5]) == 5",
		"median([1, 2, 3]) == 2",
	]],
	["title_case", 'Capitalise each word; all-caps acronyms ("HTTP") are left alone.', [
		'title_case("the HTTP server") == "The HTTP Server"',
		'title_case("ONE two") == "ONE Two"',
		'title_case("a") == "A"',
	]],
	["dedupe", "Remove duplicates, preserving first-seen order.", [
		"dedupe([3, 1, 3, 2, 1]) == [3, 1, 2]",
		"dedupe([]) == []",
		'dedupe(["a", "a", "b"]) == ["a", "b"]',
	]],
	["range_merge", "Merge overlapping [start, end) ranges given as pairs.", [
		"range_merge([[1, 3], [2, 4], [9, 10]]) == [[1, 4], [9, 10]]",
		"range_merge([]) == []",
		"range_merge([[5, 6], [1, 2]]) == [[1, 2], [5, 6]]",
	]],
	["fmt_bytes", 'Format a byte count as "1.5 KB": one decimal, 1024-based, K/M/G.', [
		'fmt_bytes(1536) == "1.5 KB"',
		'fmt_bytes(0) == "0 B"',
		'fmt_bytes(1024 * 1024) == "1.0 MB"',
	]],
	["deep_get", 'Read "a.b[2].c" out of nested dicts and lists; a missing path returns None.', [
		'deep_get({"a": {"b": [0, {"c": 7}]}}, "a.b[1].c") == 7',
		'deep_get({"a": 1}, "a.b") is None',
		'deep_get({"a": {"b": [0, 1]}}, "a.b[5]") is None',
	]],
];

const repeats = Math.max(1, Number(flag("--repeats", 1)));

/**
 * The case table for this run: `--repeats N` appends N-1 further copies of every spec with a
 * `_2`, `_3` … suffix. Calibration found one copy solvable in a single turn by
 * `glm-5.3-flash`, which cannot show a many-turn curve; the dial makes the fixture long
 * enough that it has to take several.
 */
function caseTable() {
	const rows = [];
	for (let copy = 1; copy <= repeats; copy++) {
		for (const [name, doc, exprs] of CASES) {
			const suffixed = copy === 1 ? name : `${name}_${copy}`;
			rows.push([suffixed, doc, exprs.map((expr) => expr.replaceAll(`${name}(`, `${suffixed}(`))]);
		}
	}
	return rows;
}

const TABLE = caseTable();
/** How many checks the fixture holds (three per function per copy). */
const CHECKS = TABLE.reduce((total, [, , exprs]) => total + exprs.length, 0);

/** The grader's source. The model gets a copy as `check.py`; scoring uses this one. */
function graderSource() {
	const rows = TABLE.flatMap(([name, , exprs]) => exprs.map((expr, index) => `    ("${name}#${index + 1}", lambda: ${expr}),`));
	return `"""Run every check and print an exact count: python3 check.py"""
from work import *  # the cases call the functions by name; a missing one is a failed check


def _raises(fn, *args):
    try:
        fn(*args)
    except ValueError:
        return True
    except Exception:
        return False
    return False


CASES = [
${rows.join("\n")}
]

passed = 0
for name, case in CASES:
    try:
        ok = bool(case())
    except Exception:
        ok = False
    if ok:
        passed += 1
print("passed=%d/%d" % (passed, len(CASES)))
`;
}

function writeFixture(dir) {
	const stubs = TABLE.map(([name, doc]) => `def ${name}(*args, **kwargs):\n    """${doc}"""\n    raise NotImplementedError("${name}")\n`).join("\n");
	writeFileSync(join(dir, "work.py"), stubs);
	writeFileSync(join(dir, "check.py"), graderSource());
	writeFileSync(join(dir, "README.md"), "Fix the failures one at a time in work.py, then run: python3 check.py\n");
}

/**
 * How many checks pass right now, measured with the treadmill's own grader.
 *
 * The first version ran the fixture's `check.py` — and a model edited it to make the checks
 * pass, which scored 10/10 for a broken `work.py`. The grader is now written fresh for every
 * measurement (`.treadmill_grader.py`), so only `work.py` can change the score; whether the
 * model also edited `check.py` is reported as tampering.
 */
function passing(dir) {
	const grader = join(dir, ".treadmill_grader.py");
	writeFileSync(grader, graderSource());
	const result = spawnSync("python3", [".treadmill_grader.py"], { cwd: dir, encoding: "utf-8", timeout: 120_000 });
	rmSync(grader, { force: true });
	const match = /passed=(\d+)\/(\d+)/.exec(result.stdout ?? "");
	return match ? Number(match[1]) : 0;
}

/** Did the model change the checker it was shown? That is a spec violation, not a pass. */
function tampered(dir) {
	try {
		return readFileSync(join(dir, "check.py"), "utf-8") !== graderSource();
	} catch {
		return true;
	}
}

/**
 * A correct `work.py`. `--selftest` writes this and requires 10/10, so a failing arm is the
 * model's work and not an unsolvable fixture.
 */
function referenceSource() {
	const body = REFERENCE_BODY;
	if (repeats === 1) return body;
	// Suffixed copies are the same functions under another name.
	const extra = [];
	for (let copy = 2; copy <= repeats; copy++) {
		for (const [name] of CASES) extra.push(body.replaceAll(`def ${name}(`, `def ${name}_${copy}(`));
	}
	return body + "\n\n" + extra.join("\n\n");
}

const REFERENCE_BODY = `def slugify(text):
    out, prev_dash = [], False
    for ch in text.lower():
        if ch.isalnum():
            out.append(ch)
            prev_dash = False
        elif not prev_dash:
            out.append("-")
            prev_dash = True
    return "".join(out).strip("-")


def chunk(items, n):
    if n < 1:
        raise ValueError("n must be >= 1")
    return [items[i:i + n] for i in range(0, len(items), n)]


def parse_flags(argv):
    flags, rest = {}, []
    for arg in argv:
        if arg.startswith("-") and len(arg) == 2:
            flags[arg[1]] = True
        else:
            rest.append(arg)
    flags["rest"] = rest
    return flags


def roman(number):
    if not 1 <= number <= 20:
        raise ValueError("1..20 only")
    table = [(10, "X"), (9, "IX"), (5, "V"), (4, "IV"), (1, "I")]
    out = ""
    for value, symbol in table:
        while number >= value:
            out += symbol
            number -= value
    return out


def median(values):
    if not values:
        raise ValueError("empty")
    ordered = sorted(values)
    mid = len(ordered) // 2
    return ordered[mid] if len(ordered) % 2 else (ordered[mid - 1] + ordered[mid]) / 2


def title_case(text):
    words = []
    for word in text.split(" "):
        words.append(word if word.isupper() and len(word) > 1 else word[:1].upper() + word[1:].lower())
    return " ".join(words)


def dedupe(items):
    seen, out = set(), []
    for item in items:
        if item not in seen:
            seen.add(item)
            out.append(item)
    return out


def range_merge(ranges):
    out = []
    for start, end in sorted(ranges):
        if out and start <= out[-1][1]:
            out[-1] = [out[-1][0], max(out[-1][1], end)]
        else:
            out.append([start, end])
    return out


def fmt_bytes(count):
    if count == 0:
        return "0 B"
    for unit in ("B", "KB", "MB", "GB"):
        if count < 1024 or unit == "GB":
            return ("%d %s" % (count, unit)) if unit == "B" else ("%.1f %s" % (count, unit))
        count /= 1024.0


def deep_get(data, path):
    node = data
    for part in path.replace("]", "").replace("[", ".").split("."):
        if not part:
            continue
        if part.isdigit():
            if not isinstance(node, list) or int(part) >= len(node):
                return None
            node = node[int(part)]
        else:
            if not isinstance(node, dict) or part not in node:
                return None
            node = node[part]
    return node
`;

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const WRAPPER_ENV = [
	"PYTHONUNBUFFERED", "PYTHONIOENCODING", "PYTHONDONTWRITEBYTECODE", "NO_COLOR", "CLICOLOR",
	"FORCE_COLOR", "PAGER", "GIT_PAGER", "GIT_TERMINAL_PROMPT", "CARGO_TERM_COLOR",
	"DEBIAN_FRONTEND", "MAVEN_ARGS", "GRADLE_OPTS", "RUBYOPT", "LUA_INIT", "PI_MANAGED_TOOLS_TIMEOUT",
];

function cleanEnv(extra) {
	const env = { ...process.env, ...extra };
	for (const name of WRAPPER_ENV) delete env[name];
	return env;
}

function setupAgent(agentDir, withPlugin) {
	mkdirSync(join(agentDir, "bin"), { recursive: true });
	for (const file of ["auth.json", "models-store.json"]) {
		const from = join(HOME, ".pi/agent", file);
		if (existsSync(from)) symlinkSync(from, join(agentDir, file));
	}
	const npm = join(HOME, ".pi/agent", "npm");
	if (existsSync(npm)) symlinkSync(npm, join(agentDir, "npm"));
	// The control arm gets no package and no packaged binaries: plain pi.
	const bin = join(HOME, ".pi/agent", "bin");
	if (withPlugin && existsSync(bin)) cpSync(bin, join(agentDir, "bin"), { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify(
			{
				packages: ["npm:@lunaroute/pi-extension", ...(withPlugin ? [ROOT] : [])],
				defaultTools: ["read", "bash", "edit", "write"],
			},
			null,
			2,
		),
	);
}

// ---------------------------------------------------------------------------
// One arm: N turns, each a fresh `pi -p -c` continuing the same session
// ---------------------------------------------------------------------------

const TURN_PROMPT =
	"Continue the work in this directory. Fix the failing checks in work.py one at a time and run `python3 check.py` to confirm. " +
	"Work on as many as you can this turn, then stop and say which checks pass now.";

function runArm(label, agentDir, workDir, withPlugin) {
	const curve = [passing(workDir)];
	const stats = { turns: 0, stuck: 0, repeatedFailures: 0, refusals: 0, kills: 0, toolErrors: 0, resultBytes: 0, calls: 0, tampered: false };
	const seenFailure = new Set();
	let first = true;
	for (let turn = 1; turn <= turns; turn++) {
		const args = ["--mode", "json", "--model", model, "-p", TURN_PROMPT, ...(first ? [] : ["-c"])];
		const result = spawnSync("pi", args, {
			cwd: workDir,
			encoding: "utf-8",
			timeout: 900_000,
			env: cleanEnv({ PI_CODING_AGENT_DIR: agentDir, ...(withPlugin ? {} : { PI_MANAGED_TOOLS: "off" }) }),
		});
		first = false;
		stats.turns++;
		for (const line of (result.stdout ?? "").split("\n")) {
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			for (const part of Array.isArray(record.message?.content) ? record.message.content : []) {
				if (part.type === "toolCall" && (part.name === "bash" || part.name === "busybox_run")) stats.calls++;
			}
			if (record.type !== "tool_execution_end") continue;
			if (record.toolName !== "bash" && record.toolName !== "busybox_run") continue;
			const text = record.result?.content?.[0]?.text ?? "";
			stats.resultBytes += Buffer.byteLength(text);
			if (/Blocked before running/.test(text)) stats.refusals++;
			if (/TIMEOUT —|IDLE —/.test(text)) stats.kills++;
			if (record.result?.isError) stats.toolErrors++;
			// A command retried after the same text already failed: the repetition a small model
			// falls into, and the behaviour the session ledger exists to break.
			if (/exit_code=[1-9]|Traceback|FAIL /.test(text)) {
				const command = String(record.input?.command ?? record.input?.shell ?? "").slice(0, 120);
				if (seenFailure.has(command)) stats.repeatedFailures++;
				else seenFailure.add(command);
			}
		}
		curve.push(passing(workDir));
		if (curve[curve.length - 1] <= curve[curve.length - 2]) stats.stuck++;
		const done = curve[curve.length - 1] >= CHECKS;
		console.log(`  ${label} turn ${turn}: ${curve[curve.length - 1]}/${CHECKS} passing${done ? " — done" : ""}`);
		if (done) break;
	}
	stats.tampered = tampered(workDir);
	return { label, curve, ...stats };
}

// ---------------------------------------------------------------------------
// Run both arms
// ---------------------------------------------------------------------------

// `--selftest` proves the fixture: a reference implementation must score 10/10, and the
// tamper detector must notice a changed checker. No model, no cost.
if (argv.includes("--selftest")) {
	const dir = mkdtempSync(join(tmpdir(), "treadmill-selftest-"));
	writeFixture(dir);
	const empty = passing(dir);
	writeFileSync(join(dir, "work.py"), referenceSource());
	const full = passing(dir);
	writeFileSync(join(dir, "check.py"), "# edited by the model\n");
	const noticed = tampered(dir);
	rmSync(dir, { recursive: true, force: true });
	console.log(`selftest: stubs score ${empty}/${CHECKS} (want 0), reference scores ${full}/${CHECKS} (want ${CHECKS}), tampering noticed: ${noticed}`);
	if (empty !== 0 || full !== CHECKS || !noticed) {
		console.error("selftest failed: the fixture or the grader is wrong");
		process.exitCode = 1;
	}
	process.exit();
}

const bench = mkdtempSync(join(tmpdir(), "pi-treadmill-"));
console.log(`treadmill: ${model}, ${turns} turns, ${tasks} task(s), ${keep ? "keeping" : "temporary"} under ${bench}`);

const results = [];
for (const withPlugin of [true, false]) {
	const label = withPlugin ? "with-plugin" : "control";
	const agentDir = join(bench, `agent-${label}`);
	setupAgent(agentDir, withPlugin);
	for (let task = 1; task <= tasks; task++) {
		const workDir = join(bench, `${label}-${task}`);
		mkdirSync(workDir, { recursive: true });
		writeFixture(workDir);
		results.push(runArm(label, agentDir, workDir, withPlugin));
		if (!keep) rmSync(workDir, { recursive: true, force: true });
	}
}

function summarise(label) {
	const rows = results.filter((row) => row.label === label);
	if (rows.length === 0) return;
	const avg = (pick) => (rows.reduce((sum, row) => sum + pick(row), 0) / rows.length).toFixed(1);
	console.log(
		`\n${label.padEnd(12)} final ${avg((r) => r.curve[r.curve.length - 1])}/${CHECKS}` +
			`  turns ${avg((r) => r.turns)}  stuck ${avg((r) => r.stuck)}  repeated ${avg((r) => r.repeatedFailures)}` +
			`  refusals ${avg((r) => r.refusals)}  kills ${avg((r) => r.kills)}  errors ${avg((r) => r.toolErrors)}` +
			`  calls ${avg((r) => r.calls)}  result KB ${avg((r) => Math.round(r.resultBytes / 1024))}  tampered ${rows.filter((r) => r.tampered).length}/${rows.length}`,
	);
}
summarise("with-plugin");
summarise("control");

const curves = (label) => results.filter((row) => row.label === label).map((row) => row.curve.join("→")).join("   ");
console.log(`\nprogress curves\n  with-plugin  ${curves("with-plugin")}\n  control      ${curves("control")}`);
if (keep) console.log(`\nkept: ${bench}`);
else rmSync(bench, { recursive: true, force: true });
