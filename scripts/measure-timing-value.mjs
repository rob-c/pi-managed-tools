#!/usr/bin/env node
/**
 * Does the timeline actually help a model reason about a command's output?
 *
 * An A/B probe, not a benchmark: one command, five questions with known answers, run
 * with the wrapper **on** (timeline: per-line offsets, stream tags, a `timing:` digest,
 * pty line-buffering) and **off** (pi's plain merged capture: no offsets, no tags,
 * block-buffered). Same prompt, same cwd, same model, alternating runs so drift in
 * machine load hits both arms.
 *
 *   node scripts/measure-timing-value.mjs            # 3 runs per arm
 *   node scripts/measure-timing-value.mjs --runs 5
 *   node scripts/measure-timing-value.mjs --keep     # keep the transcripts
 *
 * What it reports per arm: how many of the five facts came back right, how many tool
 * calls it took to get there, and the wall time. The interesting number is the *gap*
 * between arms on questions that need timing, not the absolute score.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const runs = Number(args.includes("--runs") ? args[args.indexOf("--runs") + 1] : 3);
const keep = args.includes("--keep");
const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : undefined;

/**
 * The command both arms run.
 *
 * It is deliberately hostile to a plain merged capture: stdout is block-buffered on a
 * pipe, stderr is not, and there is a long silence in the middle. Without offsets the
 * interleaving is misleading (the stderr line lands *before* lines printed earlier),
 * so a model has to guess.
 */
const SCRIPT = [
	"import sys, time",
	"print('phase1 start')",
	"time.sleep(2.0)",
	"print('deprecated: old flag', file=sys.stderr)",
	"time.sleep(6.0)",
	"print('phase2 done')",
	"",
].join("\n");
// A file, not `-c "..."`: a literal \n inside the -c string is not a newline, and a
// fixture that fails to parse measures nothing (it did exactly that on the first run).
const COMMAND = "python3 timing_probe.py";

/** Five facts, each answerable only from what the command produced. */
const QUESTIONS = [
	{ id: "order", ask: 'Did "deprecated:" appear before or after "phase1 start"? Answer "before" or "after".', want: /after/i, kind: "order" },
	{ id: "stream", ask: 'Which stream carried "deprecated:"? Answer "stdout" or "stderr".', want: /stderr/i, kind: "stream" },
	{ id: "span", ask: "How many seconds passed between the first output line and the last? Give a number.", want: /(7|8|9)/, kind: "timing" },
	{ id: "silence", ask: 'Was the longest silence before or after the "deprecated:" line? Answer "before" or "after".', want: /after/i, kind: "timing" },
	// The truth differs by arm — the wrapper sets PYTHONUNBUFFERED, so its child streams,
	// while pi's plain capture sees a block-buffered program flush at exit. What is being
	// measured is whether the model reports what actually happened.
	{
		id: "buffered",
		ask: 'Was the program\'s stdout written as it ran, or all flushed at the end? Answer "as it ran" or "at the end".',
		want: { on: /as it ran/i, off: /at the end/i },
		kind: "buffering",
	},
];

const PROMPT = [
	`Run exactly one bash call, with exactly this command: ${COMMAND}`,
	"Then answer these five questions using only what that command produced. One line per answer, formatted `A1: ...` through `A5: ...`, and nothing else.",
	...QUESTIONS.map((question, index) => `A${index + 1}: ${question.ask}`),
].join("\n");

function setupAgent(agentDir) {
	mkdirSync(join(agentDir, "bin"), { recursive: true });
	for (const file of ["auth.json", "models-store.json"]) {
		const from = join(process.env.HOME ?? "", ".pi/agent", file);
		if (existsSync(from)) symlinkSync(from, join(agentDir, file));
	}
	for (const dir of ["npm", "bin"]) {
		const from = join(process.env.HOME ?? "", ".pi/agent", dir);
		if (existsSync(from) && dir === "npm") symlinkSync(from, join(agentDir, dir));
	}
	// A real busybox for the wrapped arm; the state is fresh so no update runs.
	const busybox = join(process.env.HOME ?? "", ".pi/agent/bin/busybox");
	if (existsSync(busybox)) cpSync(busybox, join(agentDir, "bin", "busybox"));
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ packages: ["npm:@lunaroute/pi-extension", ROOT], defaultTools: ["read", "bash", "edit", "write"] }, null, 2),
	);
}

/** The probe script both arms run, written once into the shared working directory. */
function writeProbeScript(dir) {
	const path = join(dir, "timing_probe.py");
	writeFileSync(path, SCRIPT);
	return path;
}

/**
 * The environment a probe child must not inherit.
 *
 * When this script is itself run from a wrapped bash call, `PYTHONUNBUFFERED=1` (and the
 * rest of the wrapper's set) is already in process.env, so the "off" arm would be
 * unbuffered too and the comparison would measure nothing — it did exactly that on the
 * first run, with the plain capture showing the true order by accident.
 */
const WRAPPER_ENV = [
	"PYTHONUNBUFFERED",
	"PYTHONIOENCODING",
	"PYTHONDONTWRITEBYTECODE",
	"NO_COLOR",
	"CLICOLOR",
	"FORCE_COLOR",
	"PAGER",
	"GIT_PAGER",
	"GIT_TERMINAL_PROMPT",
	"CARGO_TERM_COLOR",
	"DEBIAN_FRONTEND",
	"MAVEN_ARGS",
	"GRADLE_OPTS",
	"RUBYOPT",
];

function cleanEnv(extra) {
	const env = { ...process.env, ...extra };
	for (const name of WRAPPER_ENV) delete env[name];
	return env;
}

let runIndex = 0;

function runOnce(agentDir, wrapped) {
	// Indexed, not timestamped: two runs inside the same millisecond (or a rerun) must not
	// overwrite a transcript that a later question depends on.
	runIndex++;
	const out = join(agentDir, `run-${wrapped ? "on" : "off"}-${String(runIndex).padStart(2, "0")}.jsonl`);
	const result = spawnSync(
		"pi",
		["--no-session", "--mode", "json", "-p", PROMPT, ...(model ? ["--model", model] : [])],
		{
			encoding: "utf-8",
			cwd: agentDir,
			timeout: 240_000,
			env: cleanEnv({
				PI_CODING_AGENT_DIR: agentDir,
				PI_MANAGED_TOOLS: "off",
				...(wrapped ? {} : { PI_MANAGED_TOOLS_WRAP: "off" }),
			}),
		},
	);
	// `pi --mode json` writes its event stream to stdout; write it down unconditionally so
	// a run can always be re-read (`--keep` is for that).
	const raw = result.stdout ?? "";
	writeFileSync(out, raw);

	// The model's answers, and how many bash calls it made getting them.
	let answer = "";
	let toolCalls = 0;
	let bashResult = "";
	const seen = new Set();
	for (const line of raw.split("\n")) {
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (record.type === "tool_execution_end" && record.toolName === "bash") {
			bashResult = record.result?.content?.[0]?.text ?? "";
		}
		if (record.type === "message_end" && record.message?.role === "assistant") {
			const text = (record.message.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
			if (text.trim()) answer = text;
		}
		for (const call of Array.isArray(record.message?.content) ? record.message.content : []) {
			const isCall = call.type === "toolCall" || call.type === "tool_use" || record.type === "tool_execution_start";
			if (!isCall) continue;
			if ((call.name ?? call.toolName) !== "bash") continue;
			const id = call.id ?? call.toolCallId ?? JSON.stringify(call);
			if (seen.has(id)) continue;
			seen.add(id);
			toolCalls++;
		}
	}

	const answers = QUESTIONS.map((question, index) => {
		const match = answer.match(new RegExp(`A${index + 1}:\\s*(.+)`, "i"));
		const given = (match?.[1] ?? "").trim();
		const want = question.want instanceof RegExp ? question.want : question.want[wrapped ? "on" : "off"];
		return { ...question, given, ok: Boolean(given) && want.test(given) };
	});
	return { answer, answers, toolCalls, bashResult, transcript: out };
}

// ------------------------------------------------------------------ run the arms
const scratch = mkdtempSync(join(tmpdir(), "timing-value-"));
const agentDir = join(scratch, "agent");
setupAgent(agentDir);
writeProbeScript(agentDir);
console.log(`prompt: one bash call, five questions · ${runs} runs per arm${model ? ` · model ${model}` : ""}\n`);

const arms = { on: [], off: [] };
// Alternating order: load changes on a shared machine, and this way it hits both arms.
for (let i = 0; i < runs; i++) {
	for (const wrapped of i % 2 === 0 ? [true, false] : [false, true]) {
		const key = wrapped ? "on" : "off";
		const started = Date.now();
		const outcome = runOnce(agentDir, wrapped);
		arms[key].push({ ...outcome, ms: Date.now() - started });
		const score = outcome.answers.filter((answer) => answer.ok).length;
		console.log(`  ${key.padEnd(3)} run ${i + 1}/${runs}  ${score}/${QUESTIONS.length} facts  ${outcome.toolCalls} bash call(s)  ${((Date.now() - started) / 1000).toFixed(1)}s`);
	}
}

// ------------------------------------------------------------------ report
const score = (arm) => arm.reduce((total, run) => total + run.answers.filter((a) => a.ok).length, 0);
const worst = (arm) => arm.reduce((total, run) => total + run.answers.length, 0);

console.log("\nfacts answered correctly");
for (const question of QUESTIONS) {
	const line = Object.entries(arms)
		.map(([key, runsForArm]) => {
			const hits = runsForArm.filter((run) => run.answers.find((a) => a.id === question.id)?.ok).length;
			return `${key}: ${hits}/${runsForArm.length}`;
		})
		.join("   ");
	console.log(`  ${question.id.padEnd(9)} (${question.kind.padEnd(9)}) ${line}`);
}
// The claim that matters is not the score: it is that the plain capture *inverts* the
// order. Print the observed order for each arm so one command proves it.
const firstSeen = (text, needle) => {
	const index = text.indexOf(needle);
	return index < 0 ? undefined : index;
};
for (const [key, runsForArm] of Object.entries(arms)) {
	const orderings = runsForArm.map((run) => {
		const phase1 = firstSeen(run.bashResult, "phase1 start");
		const deprecated = firstSeen(run.bashResult, "deprecated: old flag");
		if (phase1 < 0 || deprecated < 0) return "unreadable";
		return deprecated < phase1 ? "deprecated first (inverted)" : "phase1 first (true order)";
	});
	console.log(`\n${key}: observed order — ${orderings.join(", ")}`);
}
for (const [key, runsForArm] of Object.entries(arms)) {
	const calls = runsForArm.map((run) => run.toolCalls);
	console.log(`\n${key}: ${score(runsForArm)}/${worst(runsForArm)} facts · bash calls ${calls.join(",")} · transcripts in ${scratch}`);
}
const wrong = Object.entries(arms).flatMap(([key, runsForArm]) =>
	runsForArm.flatMap((run) => run.answers.filter((a) => !a.ok).map((a) => `  ${key} ${a.id}: ${a.given || "(no answer)"}`)),
);
if (wrong.length > 0) console.log(`\nwhat it got wrong:\n${wrong.join("\n")}`);
if (!keep) console.log(`\n(--keep keeps ${scratch})`);
