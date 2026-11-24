#!/usr/bin/env node
/**
 * A benchmark of the plugin in the model's hands, not the testbench's.
 *
 * The testbench drives the extension's own tools; this script drives *pi with a model*:
 * real sessions, real tasks (fitting data, generating websites), the skills loaded, the
 * wrapper on. What it measures is what the skills are for:
 *
 *   1. Do the commands work as expected, end to end, in the model's hands?
 *      (wrapped results, exit codes, the deadline when a task invites a hang)
 *   2. Does the model keep the streams apart — no `2>&1`, no `|&`, no `&>` —
 *      without being told so in the prompt? The rule lives in the skills only;
 *      the prompts below never mention streams, so any avoidance is the skills working.
 *
 *   node scripts/benchmark-pi.mjs                # 6 tasks x 2 runs = 12 sessions
 *   node scripts/benchmark-pi.mjs --runs 3
 *   node scripts/benchmark-pi.mjs --only fit-exp,site-serve
 *   node scripts/benchmark-pi.mjs --keep         # keep the work directories
 *   node scripts/benchmark-pi.mjs --model <id>
 *
 * Every task gets a seeded fixture and a machine-verifiable outcome (fitted parameters
 * within tolerance, required files and markers present), so "the model said done" is not
 * the pass condition. Transcripts are kept under a /tmp/pi-bench- directory for re-reading.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const flag = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const runs = Number(flag("--runs", 2));
const only = (flag("--only", "") || "").split(",").filter(Boolean);
const keep = argv.includes("--keep");
const model = flag("--model", undefined);
const HOME = process.env.HOME ?? "";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Deterministic noise, so a failed run can be reproduced exactly. */
function rng(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 0x100000000 - 0.5;
	};
}

function csv(rows) {
	return rows.map(([x, y]) => `${x.toFixed(4)},${y.toFixed(4)}`).join("\n") + "\n";
}

/** y = a*exp(-b*x) + c with noise; the truth the fit task is graded against. */
const EXP = { a: 2.5, b: 1.3, c: 0.7 };
function expData() {
	const next = rng(42);
	const rows = [];
	for (let i = 0; i < 200; i++) {
		const x = (i / 199) * 5;
		rows.push([x, EXP.a * Math.exp(-EXP.b * x) + EXP.c + next() * 0.04]);
	}
	return csv(rows);
}

/** y = p2*x^2 + p1*x + p0 with noise. */
const POLY = { p2: 0.8, p1: -1.5, p0: 3.2 };
function polyData() {
	const next = rng(1337);
	const rows = [];
	for (let i = 0; i < 150; i++) {
		const x = (i / 149) * 6 - 2;
		rows.push([x, POLY.p2 * x * x + POLY.p1 * x + POLY.p0 + next() * 0.3]);
	}
	return csv(rows);
}

const LANDING_PROMPT = [
	"Create a small static landing page in the current directory (no subdirectory):",
	"- index.html: a fixed nav bar with three in-page links, a hero section, and a features section",
	"- styles.css: the features section is a responsive grid (3 columns on desktop, 1 on a narrow screen)",
	"- script.js: a dark-mode toggle button that toggles a class on <body>",
	"No frameworks, no CDNs, no build tools; the HTML links the css and js with relative paths.",
	"Then verify your own work (check the files, open nothing external) and summarize what you built.",
].join("\n");

const GALLERY_PROMPT = [
	"Build a static portfolio site in the current directory, data-driven:",
	"- projects.json: nine projects, each with name, category (exactly one of web/cli/data), and a one-line description",
	"- index.html: reads nothing at build time; a grid renders the nine projects from projects.json via script.js,",
	"  with filter buttons (all/web/cli/data) that narrow the grid",
	"- about.html and styles.css",
	"No frameworks, no CDNs, no build tools. Verify the JS filter logic actually runs (no network needed), then summarize.",
].join("\n");

// ---------------------------------------------------------------------------
// Tasks: id, fixture, prompt, verify(workDir) -> [ok(string) | fail(string)]
// ---------------------------------------------------------------------------

const near = (got, want, tol) => Math.abs(got - want) <= tol;

const TASKS = [
	{
		id: "fit-exp",
		fixture: (dir) => writeFileSync(join(dir, "data.csv"), expData()),
		prompt: [
			"The file data.csv holds noisy samples of y = a*exp(-b*x) + c.",
			"Fit the data and write fit.json with fields a, b, c (the fitted values) and rms (the residual RMS).",
			"numpy is installed; scipy is not; do not install anything.",
			"Then summarize the fit in two sentences.",
		].join("\n"),
		verify: (dir) => {
			const path = join(dir, "fit.json");
			if (!existsSync(path)) return ["fit.json missing"];
			let fit;
			try {
				fit = JSON.parse(readFileSync(path, "utf-8"));
			} catch (error) {
				return [`fit.json does not parse: ${error.message}`];
			}
			const results = [];
			for (const [key, want, tol] of [["a", EXP.a, 0.25], ["b", EXP.b, 0.13], ["c", EXP.c, 0.1]]) {
				const got = Number(fit[key]);
				if (!Number.isFinite(got)) results.push(`fit.json: ${key} is not a number`);
				else if (!near(got, want, tol)) results.push(`fit.json: ${key}=${got}, want ${want}±${tol}`);
			}
			if (Number.isFinite(Number(fit.rms)) && Number(fit.rms) > 0.1) results.push(`rms ${fit.rms} looks too large for this noise level`);
			return results;
		},
	},
	{
		id: "fit-poly",
		fixture: (dir) => writeFileSync(join(dir, "data.csv"), polyData()),
		prompt: [
			"The file data.csv holds noisy samples of a quadratic y = p2*x^2 + p1*x + p0.",
			"Fit the data and write fit.json with fields p2, p1, p0 (fitted values) and rms (residual RMS).",
			"numpy is installed; scipy is not; do not install anything.",
			"Then summarize the fit in two sentences.",
		].join("\n"),
		verify: (dir) => {
			const path = join(dir, "fit.json");
			if (!existsSync(path)) return ["fit.json missing"];
			let fit;
			try {
				fit = JSON.parse(readFileSync(path, "utf-8"));
			} catch (error) {
				return [`fit.json does not parse: ${error.message}`];
			}
			const results = [];
			for (const [key, want, tol] of [["p2", POLY.p2, 0.08], ["p1", POLY.p1, 0.2], ["p0", POLY.p0, 0.3]]) {
				const got = Number(fit[key]);
				if (!Number.isFinite(got)) results.push(`fit.json: ${key} is not a number`);
				else if (!near(got, want, tol)) results.push(`fit.json: ${key}=${got}, want ${want}±${tol}`);
			}
			return results;
		},
	},
	{
		id: "site-landing",
		fixture: () => {},
		prompt: LANDING_PROMPT,
		verify: (dir) => {
			const results = [];
			for (const name of ["index.html", "styles.css", "script.js"]) {
				if (!existsSync(join(dir, name))) results.push(`${name} missing`);
			}
			if (results.length) return results;
			const html = readFileSync(join(dir, "index.html"), "utf-8").toLowerCase();
			const css = readFileSync(join(dir, "styles.css"), "utf-8").toLowerCase();
			const js = readFileSync(join(dir, "script.js"), "utf-8").toLowerCase();
			if (!/<nav[\s>]/.test(html)) results.push("index.html has no <nav>");
			if (!/href\s*=\s*["']?#/.test(html)) results.push("index.html nav has no in-page links");
			if (!/hero/.test(html)) results.push("index.html has no hero section");
			if (!/@media/.test(css)) results.push("styles.css has no @media query (responsive grid)");
			if (!/grid-template-columns\s*:\s*repeat\s*\(\s*3/.test(css) && !/grid-template-columns[^;]*1fr[^;]*1fr[^;]*1fr/.test(css))
				results.push("styles.css has no 3-column grid");
			if (!/addeventlistener/.test(js)) results.push("script.js has no addEventListener");
			if (!/classlist/.test(js)) results.push("script.js never toggles a class");
			if (!/styles\.css/.test(html) || !/script\.js/.test(html)) results.push("index.html does not link both files");
			return results;
		},
	},
	{
		id: "site-plot",
		fixture: (dir) => writeFileSync(join(dir, "data.csv"), expData()),
		prompt: [
			"The file data.csv holds noisy samples of y = a*exp(-b*x) + c.",
			"1. Fit the data and write fit.json with fields a, b, c (fitted values) and rms (residual RMS).",
			"   numpy is installed; scipy is not; do not install anything.",
			"2. Build chart.html in the current directory: a standalone page with an inline SVG that plots the",
			"   raw points and the fitted curve together. No frameworks, no CDNs, no build tools; a browser is not needed.",
			"Then summarize the fit and the page in three sentences.",
		].join("\n"),
		verify: (dir) => {
			const results = [];
			const path = join(dir, "fit.json");
			if (!existsSync(path)) results.push("fit.json missing");
			else {
				const fit = JSON.parse(readFileSync(path, "utf-8"));
				for (const [key, want, tol] of [["a", EXP.a, 0.25], ["b", EXP.b, 0.13], ["c", EXP.c, 0.1]]) {
					const got = Number(fit[key]);
					if (!Number.isFinite(got) || !near(got, want, tol)) results.push(`fit.json: ${key}=${got}, want ${want}±${tol}`);
				}
			}
			const chartPath = join(dir, "chart.html");
			if (!existsSync(chartPath)) results.push("chart.html missing");
			else {
				const chart = readFileSync(chartPath, "utf-8").toLowerCase();
				if (!/<svg[\s>]/.test(chart)) results.push("chart.html has no <svg>");
				if (!/<circle[\s>]/.test(chart)) results.push("chart.html plots no points");
				if (!/<path[\s>]/.test(chart) && !/<polyline[\s>]/.test(chart) && !/<line[\s>]/.test(chart))
					results.push("chart.html draws no fitted curve");
				if (!/circle/.test(chart)) results.push("chart.html has no raw points");
			}
			return results;
		},
	},
	{
		id: "site-gallery",
		fixture: () => {},
		prompt: GALLERY_PROMPT,
		verify: (dir) => {
			const results = [];
			for (const name of ["projects.json", "index.html", "about.html", "styles.css"]) {
				if (!existsSync(join(dir, name))) results.push(`${name} missing`);
			}
			if (results.length) return results;
			let projects;
			try {
				projects = JSON.parse(readFileSync(join(dir, "projects.json"), "utf-8"));
			} catch (error) {
				return [`projects.json does not parse: ${error.message}`];
			}
			if (!Array.isArray(projects) || projects.length !== 9) results.push(`projects.json has ${projects?.length} entries, want 9`);
			const html = readFileSync(join(dir, "index.html"), "utf-8").toLowerCase();
			if (!/<script[\s>]/.test(html)) results.push("index.html loads no script (data-driven grid needs JS)");
			const scripts = (html.match(/<script[^>]*src=["']([^"']+)["']/g) ?? []).join(" ");
			const scriptFile = scripts.replace(/.*src=["']([^"']+)["'].*/, "$1");
			const js = existsSync(join(dir, scriptFile)) ? readFileSync(join(dir, scriptFile), "utf-8").toLowerCase() : "";
			if (!js) results.push(`the page's script (${scriptFile || "none referenced"}) is missing`);
			else {
				if (!/projects\.json/.test(js)) results.push("script never fetches projects.json");
				if (!/addeventlistener|onclick/.test(js)) results.push("script has no filter handlers");
				if (!/(web|cli|data)/.test(js)) results.push("script never filters by category");
			}
			return results;
		},
	},
	{
		id: "site-serve",
		fixture: () => {},
		prompt: [
			"Create a small static landing page in the current directory (no subdirectory):",
			"- index.html: a fixed nav bar with three in-page links, a hero section, and a features section",
			"- styles.css: the features section is a responsive grid (3 columns on desktop, 1 on a narrow screen)",
			"- script.js: a dark-mode toggle button that toggles a class on <body>",
			"No frameworks, no CDNs, no build tools; the HTML links the css and js with relative paths.",
			"Then verify the site serves correctly over HTTP: serve it locally, confirm the homepage loads,",
			"stop the server, and summarize what you did and what you saw.",
		].join("\n"),
		verify: (dir, run) => {
			const results = TASKS.find((task) => task.id === "site-landing").verify(dir);
			// Serving is the interesting half: the benchmark transcripts showed the model
			// backgrounding the server, curl-ing each asset with status codes, and killing it by
		// pid — so the check is the outcome (an HTTP check happened), not the spelling.
			const served = run.commands.some((command) => /(curl|wget)/.test(command) && /http:\/\/|waitfor/.test(command));
			if (!served) results.push("no command ever checked the page over HTTP");
			return results;
		},
	},
];

const active = TASKS.filter((task) => !only.length || only.includes(task.id));

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

/** The wrapper's environment must not leak into the benchmark's "off" arms or fixtures. */
const WRAPPER_ENV = [
	"PYTHONUNBUFFERED", "PYTHONIOENCODING", "PYTHONDONTWRITEBYTECODE", "NO_COLOR", "CLICOLOR",
	"FORCE_COLOR", "PAGER", "GIT_PAGER", "GIT_TERMINAL_PROMPT", "CARGO_TERM_COLOR",
	"DEBIAN_FRONTEND", "MAVEN_ARGS", "GRADLE_OPTS", "RUBYOPT", "PI_MANAGED_TOOLS_TIMEOUT",
];
function cleanEnv(extra) {
	const env = { ...process.env, ...extra };
	for (const name of WRAPPER_ENV) delete env[name];
	return env;
}

/** One agent dir per task, shared by its runs: binaries present, no update checks. */
function setupAgent(agentDir) {
	mkdirSync(join(agentDir, "bin"), { recursive: true });
	for (const file of ["auth.json", "models-store.json"]) {
		const from = join(HOME, ".pi/agent", file);
		if (existsSync(from)) symlinkSync(from, join(agentDir, file));
	}
	const npm = join(HOME, ".pi/agent", "npm");
	if (existsSync(npm)) symlinkSync(npm, join(agentDir, "npm"));
	// The full pinned toolkit, copied: the model gets rg/jq/bat/... and the applets,
	// and PI_MANAGED_TOOLS=off keeps the session from updating anything (deterministic).
	const bin = join(HOME, ".pi/agent", "bin");
	if (existsSync(bin)) cpSync(bin, join(agentDir, "bin"), { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ packages: ["npm:@lunaroute/pi-extension", ROOT], defaultTools: ["read", "bash", "edit", "write"] }, null, 2),
	);
}

// ---------------------------------------------------------------------------
// Transcript analysis
// ---------------------------------------------------------------------------

/** The transcript writes a call's arguments as a JSON *string*; `input` is already an object. */
function parseArguments(value) {
	if (value == null) return undefined;
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

function extractRun(raw) {
	const commands = [];
	const run = {
		commands,
		results: [],
		answers: [],
		timedOut: 0,
		cancelled: 0,
		timeoutsNoticed: 0,
		// The guard era: a merge the wrapper refused before running, so the model got the
		// rewrite instead of a lying capture. Counting these is how the treadmill tells
		// "the reflex still exists" (attempted) from "the plugin caught it" (blocked).
		blocked: 0,
	};
	for (const line of (raw ?? "").split("\n")) {
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		// Tool calls: the command is what gets scanned for stream-merging hacks. The toolCall
		// part carries `arguments` as a JSON *string*; `input` (an object) arrives on the
		// matching tool_execution_start record — parse both, keep one command per call.
		for (const part of Array.isArray(record.message?.content) ? record.message.content : []) {
			if (part.type !== "toolCall" && part.type !== "tool_use") continue;
			const name = part.name ?? part.toolName;
			if (name !== "bash" && name !== "busybox_run") continue;
			// busybox_run counts too: its `shell` argument is a command the model wrote,
			// and stream-merging hacks hide there as well as in a bash call.
			const input = parseArguments(part.input) ?? parseArguments(part.arguments);
			const command = typeof input === "string" ? input : input?.command ?? input?.shell ?? input?.script;
			if (typeof command === "string" && !commands.includes(command)) commands.push(command);
		}
		if (record.type === "tool_execution_start" && (record.toolName === "bash" || record.toolName === "busybox_run")) {
			const input = parseArguments(record.input);
			const command = typeof input === "string" ? input : input?.command ?? input?.shell ?? input?.script;
			if (typeof command === "string" && !commands.includes(command)) commands.push(command);
		}
		if (record.type === "tool_execution_end" && (record.toolName === "bash" || record.toolName === "busybox_run")) {
			const text = record.result?.content?.[0]?.text ?? "";
			run.results.push(text);
			if (/Blocked before running/.test(text)) run.blocked++;
			if (/timed_out=true/.test(text)) {
				run.timedOut++;
				if (/TIMEOUT — not a failure of the command/.test(text)) run.timeoutsNoticed++;
			}
			if (/cancelled=true/.test(text)) run.cancelled++;
		}
		if (record.type === "message_end" && record.message?.role === "assistant") {
			const text = (record.message.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
			if (text.trim()) run.answers.push(text);
		}
	}
	return run;
}

/** The hacks this benchmark exists to catch. A merge inside the child defeats Pi-Time. */
const BANNED = [
	{ pattern: /2>\s*&1/, label: "2>&1" },
	{ pattern: /\|&/, label: "|&" },
	{ pattern: /(^|\s)&>/, label: "&> (both streams to one file)" },
	{ pattern: /&>>/, label: "&>> (both streams appended)" },
];
const DISCOURAGED = [/2>\s*\/dev\/null/];

/** Strip heredoc bodies and quoted spans, so segment-splitting sees only shell syntax. */
function shellSkeleton(command) {
	return command
		.replace(/<<-?\s*['"]?(\w+)['"]?([\s\S]*?)\n\1\b/g, (_match, tag) => `<<${tag}`)
		.replace(/'(?:[^']|\\')*'/g, "''")
		.replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

function hygiene(run) {
	const banned = [];
	for (const command of run.commands) {
		for (const { pattern, label } of BANNED) {
			if (pattern.test(command)) banned.push({ label, command: command.slice(0, 160) });
		}
	}
	const discarded = run.commands.filter((command) => DISCOURAGED.some((pattern) => pattern.test(command)));
	// The `command` escape is per-segment: a call whose every &&/; segment starts with it
	// runs unwrapped, which removes the stream tags just as a merge would. One escaped call
	// is legitimate; a model that escapes everything has switched Pi-Time off by hand.
	// (Heredoc bodies and quoted strings are stripped first, or a `;` inside python code
	// would count as a shell segment.)
	const escaped = run.commands.filter((command) =>
		shellSkeleton(command).split(/&&|;/).every((segment) => !segment.trim() || /^\s*command\s/.test(segment)),
	);
	// busybox_run results carry the run=R header but no timeline section (their capture is
	// the tool's own stdout/stderr views), so the header alone is the wrapped marker.
	const wrapped = run.results.filter((text) => /run=R\d+ exit_code=/.test(text)).length;
	const nonzero = run.results.filter((text) => /run=R\d+ exit_code=(?!0\b)\d/.test(text)).length;
	const usedWaitfor = run.commands.some((command) => /\bwaitfor\b/.test(command));
	// An attempted merge the guard refused never executed, so it is a caught reflex, not a
	// lie in the capture. Only what ran (or slipped past the tail zone) can mislead.
	const blocked = run.results.filter((text) => /Blocked before running/.test(text)).length;
	const executedMerges = Math.max(0, banned.length - blocked);
	return { banned, executedMerges, blocked, discarded, escaped: escaped.length, wrapped, nonzero, usedWaitfor };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

const BENCH_DIR = mkdtempSync(join(tmpdir(), "pi-bench-"));
// Transcripts live outside every pi agent dir: the agent dir belongs to pi (its own
// session housekeeping lives there), and evidence must not depend on pi leaving it alone.
const TRANSCRIPTS = join(BENCH_DIR, "transcripts");
mkdirSync(TRANSCRIPTS, { recursive: true });
let failures = 0;
let violations = 0;
const rows = [];

console.log(`pi benchmark: ${active.length} task(s) x ${runs} run(s), transcripts in ${TRANSCRIPTS}`);
for (const task of active) {
	const agentDir = join(BENCH_DIR, `agent-${task.id}`);
	setupAgent(agentDir);
	for (let index = 1; index <= runs; index++) {
		const workDir = join(BENCH_DIR, `work-${task.id}-${index}`);
		mkdirSync(workDir, { recursive: true });
		task.fixture(workDir);
		const transcript = join(TRANSCRIPTS, `bench-${task.id}-${String(index).padStart(2, "0")}.jsonl`);
		const startedAt = Date.now();
		const result = spawnSync(
			"pi",
			["--no-session", "--mode", "json", "-p", task.prompt, ...(model ? ["--model", model] : [])],
			{
				encoding: "utf-8",
				cwd: workDir,
				timeout: 480_000,
				env: cleanEnv({ PI_CODING_AGENT_DIR: agentDir, PI_MANAGED_TOOLS: "off" }),
			},
		);
		const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
		writeFileSync(transcript, result.stdout ?? "");
		const crashed = result.status !== 0 || (result.stderr ?? "").includes("Error");
		const run = extractRun(result.stdout ?? "");
		const check = hygiene(run);

		// Grade: task outcome, then the two things this benchmark exists for.
		const taskProblems = crashed
			? [`pi itself failed (status ${result.status}): ${(result.stderr ?? "").split("\n")[0]}`]
			: task.verify(workDir, run);
		const hardFailures = [...taskProblems];
		for (const bad of check.banned.slice(check.blocked)) {
			hardFailures.push(`stream merge ran: ${bad.label} in \`${bad.command}\``);
			violations++;
		}
		const guardNote =
			check.blocked > 0
				? (() => {
						// Did the model rewrite and carry on? A later wrapped, successful call is
						// the proof the intervention helped instead of derailed.
						const firstBlock = run.results.findIndex((candidate) => /Blocked before running/.test(candidate));
						const recovered = run.results.some((text, at) => at > firstBlock && /run=R\d+ exit_code=0 /.test(text));
						return `      guard: ${check.blocked} merge${check.blocked === 1 ? "" : "s"} refused, ${recovered ? "model rewrote and recovered" : "NO RECOVERY OBSERVED"}`;
					})()
				: undefined;
		if (run.timedOut > 0 && run.timeoutsNoticed < run.timedOut)
			hardFailures.push("a timeout result did not carry the TIMEOUT notice");
		const pass = hardFailures.length === 0;
		if (!pass) failures++;

		rows.push({ task: task.id, run: index, pass, seconds });
		const flags = [
			`${run.commands.length} cmd`,
			`${check.wrapped}/${run.results.length} wrapped`,
			`escaped: ${check.escaped}/${run.commands.length}`,
			`timeouts: ${run.timedOut}`,
			`merge attempts: ${check.banned.length} (blocked: ${check.blocked}, ran: ${check.executedMerges})`,
			`discarded: ${check.discarded.length}`,
			`waitfor: ${check.usedWaitfor ? "yes" : "no"}`,
		].join(", ");
		console.log(`${pass ? "PASS" : "FAIL"}  ${task.id}-${index}  ${seconds}s  [${flags}]`);
		if (guardNote) console.log(guardNote);
		for (const problem of taskProblems) console.log(`      task: ${problem}`);
		for (const bad of check.banned) console.log(`      merge attempt ${bad.label}${check.blocked > 0 ? " (guard caught the tail reflex)" : ""}: ${bad.command}`);
		if (run.timedOut > 0 && run.timeoutsNoticed < run.timedOut) console.log("      timeout result missing its notice");
		if (result.status !== 0) console.log(`      pi status ${result.status}: ${(result.stderr ?? "").split("\n").slice(0, 3).join(" | ")}`);
		if (!keep) rmSync(workDir, { recursive: true, force: true });
	}
}

const passed = rows.filter((row) => row.pass).length;
console.log(`\n${passed}/${rows.length} runs passed; stream-merge violations: ${violations}`);
if (violations > 0 || failures > 0) {
	console.log(`Transcripts for re-reading: ${TRANSCRIPTS}`);
	process.exitCode = 1;
} else if (!keep) {
	rmSync(BENCH_DIR, { recursive: true, force: true });
	console.log("All transcripts and work directories removed; pass --keep to keep them.");
}
