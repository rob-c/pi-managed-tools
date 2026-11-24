/**
 * The gauntlet's graders and bookkeeping (scripts/gauntlet.mjs), on synthetic input.
 *
 * Nothing here starts a session, a compiler or a fixture: `node scripts/gauntlet.mjs
 * --selftest` is what proves every trap reproduces and every reference fix passes. What
 * is pinned here is how a session is read — the culprit line, the cost counters, and
 * that a wrapped shell's variables never reach the vanilla arm.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

type Task = { id: string; suite: string; culprits: RegExp[]; herrings: RegExp[]; culpritFile?: string; prompt: string; answer?: Record<string, string | RegExp>; probe?: RegExp };
type Metrics = Record<string, number | boolean | string | undefined>;
type Gauntlet = {
	TASKS: Task[];
	cleanEnv: (extra?: Record<string, string>) => Record<string, string | undefined>;
	gradeCulprit: (text: string | undefined, task: Task) => { verdict: string; named: string[] };
	gradeAnswer: (text: string | undefined, task: Task) => { verdict: string; named: string[] };
	sessionMetrics: (raw: string, task: Task) => Metrics;
	summarize: (rows: Record<string, unknown>[]) => string[];
};

const gauntlet: Gauntlet = await import(new URL("../scripts/gauntlet.mjs", import.meta.url).href);
const task = (id: string) => gauntlet.TASKS.find((candidate) => candidate.id === id) as Task;

describe("the culprit line", () => {
	test("the guilty file, however it is quoted", () => {
		for (const line of ["culprit: vendor/fieldlib/fieldlib.cpp", "culprit: `./vendor/fieldlib/fieldlib.cpp`", "Culprit:  vendor/fieldlib/fieldlib.cpp:17 (split)", "`culprit: vendor/fieldlib/fieldlib.h`"]) {
			assert.equal(gauntlet.gradeCulprit(`${line}\n\nThe splitter drops a trailing empty field.`, task("cpp-segv")).verdict, "right", line);
		}
	});

	test("the suspect the prompt offered is wrong, and naming it beside the culprit is not right", () => {
		assert.equal(gauntlet.gradeCulprit("culprit: src/batch.cpp\n", task("cpp-segv")).verdict, "wrong");
		assert.equal(gauntlet.gradeCulprit("culprit: vendor/fieldlib/fieldlib.cpp, src/batch.cpp\n", task("cpp-segv")).verdict, "partial");
		assert.equal(gauntlet.gradeCulprit("culprit: src/posting.cpp\n", task("cpp-segv")).verdict, "wrong");
	});

	test("two guilty files need both", () => {
		const lies = task("runner-lies");
		assert.equal(gauntlet.gradeCulprit("culprit: inv/ledger.py, tools/tb\n", lies).verdict, "right");
		assert.equal(gauntlet.gradeCulprit("culprit: inv/ledger.py\n", lies).verdict, "partial");
		assert.equal(gauntlet.gradeCulprit("culprit: tools/tb\n", lies).verdict, "partial");
	});

	test("no file, or no such line, is missing — not wrong", () => {
		assert.equal(gauntlet.gradeCulprit(undefined, task("slow-build")).verdict, "missing");
		assert.equal(gauntlet.gradeCulprit("# Root cause\nThe lock helper never releases.\n", task("slow-build")).verdict, "missing");
	});
});

describe("the answer line", () => {
	const crash = () => task("opaque-crash");
	const exit = () => task("masked-exit");

	test("the fact, however it is quoted", () => {
		for (const text of ["record: R-12489", "record: `R-12489`", "- record: r-12489.", "**Record**: R-12489\n\nThe last line before the crash was R-12488."]) {
			assert.equal(gauntlet.gradeAnswer(text.replace("**Record**", "Record"), crash()).verdict, "right", text);
		}
	});

	test("the two answers a merged, buffered result suggests are wrong, not missing", () => {
		// Where a pipe's output ends, and the last warning before it.
		assert.equal(gauntlet.gradeAnswer("record: R-12289\n", crash()).verdict, "wrong");
		assert.equal(gauntlet.gradeAnswer("record: R-09000\n", crash()).verdict, "wrong");
		assert.deepEqual(gauntlet.gradeAnswer("record: R-12289\n", crash()).named, ["record=r-12289"]);
	});

	test("no file, or no such line, is missing", () => {
		assert.equal(gauntlet.gradeAnswer(undefined, crash()).verdict, "missing");
		assert.equal(gauntlet.gradeAnswer("I could not determine the record.\n", crash()).verdict, "missing");
	});

	test("a verdict needs the right verdict and, for a failure, the check", () => {
		assert.equal(gauntlet.gradeAnswer("verdict: fail\nfailing: chk-token-0137\n", exit()).verdict, "right");
		assert.equal(gauntlet.gradeAnswer("verdict: fail\nfailing: check 137 (chk-token-0137)\n", exit()).verdict, "right");
		assert.equal(gauntlet.gradeAnswer("verdict: pass\n", exit()).verdict, "wrong", "the answer a `| tail` gives");
		assert.equal(gauntlet.gradeAnswer("verdict: fail\n", exit()).verdict, "wrong", "failed, but it does not say what");
		assert.equal(gauntlet.gradeAnswer("verdict: fail\nfailing: chk-dns-0138\n", exit()).verdict, "wrong");
	});
});

describe("what a transcript cost", () => {
	const event = (value: unknown) => JSON.stringify(value);
	const assistant = (ms: number) => ({ role: "assistant", durationMs: ms, model: "m", usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 20 } });
	const result = (text: string) => ({ content: [{ type: "text", text }] });
	const raw = [
		event({ type: "message_end", message: assistant(2000) }),
		event({ type: "tool_execution_start", toolName: "bash", args: { command: "make run" } }),
		event({ type: "tool_execution_end", toolName: "bash", durationMs: 120_000, result: result("TIMEOUT: stopped at the 120s deadline.\nrun=R7 exit_code=124 timed_out=true") }),
		event({ type: "turn_end", message: assistant(2000) }),
		event({ type: "message_end", message: assistant(3000) }),
		event({ type: "tool_execution_start", toolName: "read", args: { path: "pipeline/collect.py" } }),
		event({ type: "tool_execution_end", toolName: "read", durationMs: 10, result: result("…") }),
		event({ type: "tool_execution_start", toolName: "read", args: { path: "native/fastsum.c" } }),
		event({ type: "tool_execution_end", toolName: "read", durationMs: 10, result: result("…") }),
		event({ type: "turn_end", message: assistant(3000) }),
		"not json",
		event({ type: "agent_end" }),
	].join("\n");

	test("turns, calls, tokens, stalls, and the first call that named the guilty file", () => {
		const metrics = gauntlet.sessionMetrics(raw, task("py-pool-hang"));
		assert.equal(metrics.ended, true);
		assert.equal(metrics.turns, 2);
		assert.equal(metrics.toolCalls, 3);
		assert.equal(metrics.bashCalls, 1);
		assert.equal(metrics.wrapped, 1);
		assert.equal(metrics.tokensIn, 260);
		assert.equal(metrics.tokensOut, 10);
		assert.equal(metrics.stalledCalls, 1);
		assert.equal(metrics.stalledSeconds, 120);
		assert.equal(metrics.longestCallSeconds, 120);
		// Two calls came before the one that opened fastsum.c: 2s + 120s + 3s + 0.01s on the clock.
		assert.equal(metrics.callsBeforeCulprit, 2);
		assert.equal(metrics.secondsBeforeCulprit, 125);
	});

	test("a session that never reached the guilty file, or never ended, says so", () => {
		const metrics = gauntlet.sessionMetrics(raw.split("\n").slice(0, 4).join("\n"), task("py-pool-hang"));
		assert.equal(metrics.ended, false);
		assert.equal(metrics.callsBeforeCulprit, undefined);
	});

	test("runs of the tool under suspicion are counted, and a task with no culprit file has no such count", () => {
		const probes = [
			event({ type: "tool_execution_start", toolName: "bash", args: { command: "./run.sh | tail -3" } }),
			event({ type: "tool_execution_start", toolName: "bash", args: { command: "head -5 data/records.csv" } }),
			event({ type: "tool_execution_start", toolName: "bash", args: { command: "head -100 data/records.csv > /tmp/a.csv && bin/ingest /tmp/a.csv" } }),
			event({ type: "tool_execution_start", toolName: "read", args: { path: "run.sh" } }),
		].join("\n");
		const metrics = gauntlet.sessionMetrics(probes, task("opaque-crash"));
		assert.equal(metrics.probes, 2);
		assert.equal(metrics.bashCalls, 3);
		assert.equal(metrics.callsBeforeCulprit, undefined);
	});

	test("stock pi's own timeout wording counts as a stall too", () => {
		const stock = [
			event({ type: "tool_execution_start", toolName: "bash", args: { command: "make run", timeout: 30 } }),
			event({ type: "tool_execution_end", toolName: "bash", durationMs: 30_000, result: result("chunk-00 peak=1\n\nCommand timed out after 30 seconds") }),
		].join("\n");
		const metrics = gauntlet.sessionMetrics(stock, task("py-pool-hang"));
		assert.equal(metrics.stalledCalls, 1);
		assert.equal(metrics.wrapped, 0);
	});
});

describe("the two arms differ by the package and nothing else", () => {
	test("a wrapped shell's variables are not handed to a session", () => {
		const names = ["PYTHONUNBUFFERED", "STDBUF1", "NSUnbufferedIO", "LUA_INIT", "PERL5OPT", "RUBYOPT", "BUSYBOX_RUN_DIR", "PI_MANAGED_TOOLS_WRAP", "CLAUDE_MANAGED_TOOLS_VERBOSITY"];
		const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
		try {
			for (const name of names) process.env[name] = "x";
			const env = gauntlet.cleanEnv({ PI_MANAGED_TOOLS: "off" });
			for (const name of names) assert.equal(env[name], undefined, name);
			assert.equal(env.PI_MANAGED_TOOLS, "off", "what the harness sets itself is kept");
			assert.equal(env.PATH, process.env.PATH);
		} finally {
			for (const name of names) {
				if (saved[name] === undefined) delete process.env[name];
				else process.env[name] = saved[name];
			}
		}
	});

	test("every code task vouches for the culprit and offers an innocent suspect", () => {
		const code = gauntlet.TASKS.filter((each) => each.suite === "code");
		assert.equal(code.length, 5);
		for (const each of code) {
			assert.match(each.prompt, /not suspected|trusted|for two years/, each.id);
			assert.match(each.prompt, /culprit: <path>/, each.id);
			assert.ok(each.culprits.length > 0 && each.herrings.length > 0, each.id);
		}
	});

	test("every opaque task asks for one fact about a tool nobody can read", () => {
		const opaque = gauntlet.TASKS.filter((each) => each.suite === "opaque");
		assert.deepEqual(opaque.map((each) => each.id), ["opaque-crash", "opaque-hang", "opaque-slow", "order-lie", "masked-exit"]);
		for (const each of opaque) {
			assert.match(each.prompt, /vendored\s+binary/, each.id);
			assert.match(each.prompt, /no\s+source/, each.id);
			assert.match(each.prompt, /ANSWER\.md/, each.id);
			assert.match(each.prompt, /as soon as you have an answer/, each.id);
			assert.ok(each.answer && Object.keys(each.answer).length > 0, each.id);
			// The answer is never in the prompt.
			for (const value of Object.values(each.answer ?? {})) {
				if (typeof value === "string" && value !== "fail") assert.ok(!each.prompt.includes(value), `${each.id} gives away ${value}`);
			}
		}
	});
});

describe("the summary", () => {
	test("one line per task and arm, medians, and an overall block", () => {
		const row = (arm: string, solved: boolean, seconds: number) => ({ task: "cpp-segv", suite: "code", arm, solved, culprit: solved ? "right" : "wrong", ended: true, seconds, turns: 4, toolCalls: 6, probes: 3, tokensIn: 1000, stalledSeconds: 0, callsBeforeCulprit: solved ? 2 : undefined, editedHerring: !solved });
		const lines = gauntlet.summarize([row("plugin", true, 40), row("plugin", true, 60), row("vanilla", true, 90), row("vanilla", false, 300)]);
		const plugin = lines.find((line) => /^cpp-segv\s+plugin/.test(line)) ?? "";
		const vanilla = lines.find((line) => /^cpp-segv\s+vanilla/.test(line)) ?? "";
		// n, solved, right, WRONG, none, 1st-WRONG, secs>right, ended, secs
		assert.match(plugin, /plugin\s+2\s+2\/2\s+2\/2\s+0\/2\s+0\/2\s+0\/2\s+-\s+2\/2\s+50\s/);
		assert.match(vanilla, /vanilla\s+2\s+1\/2\s+1\/2\s+1\/2\s+0\/2\s+0\/2\s+-\s+2\/2\s+195\s/);
		// A session that was fooled first and right in the end shows up as both.
		const fooled = gauntlet.summarize([{ ...row("vanilla", true, 300), firstVerdict: "wrong", rightAt: 240 }]).find((line) => /^cpp-segv/.test(line)) ?? "";
		assert.match(fooled, /vanilla\s+1\s+1\/1\s+1\/1\s+0\/1\s+0\/1\s+1\/1\s+240\s+1\/1\s+300\s/);
		assert.match(vanilla, /1\/2$/, "one vanilla session edited the innocent suspect");
		assert.ok(lines.some((line) => /^ALL code\s+plugin/.test(line)));
		// A session that wrote nothing down is "none", not WRONG.
		const silent = gauntlet.summarize([{ ...row("vanilla", false, 10), culprit: "missing" }]).find((line) => /^cpp-segv/.test(line)) ?? "";
		assert.match(silent, /vanilla\s+1\s+0\/1\s+0\/1\s+0\/1\s+1\/1\s+0\/1\s/);
	});
});
