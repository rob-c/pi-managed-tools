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

type Task = { id: string; culprits: RegExp[]; herrings: RegExp[]; culpritFile: string; prompt: string };
type Metrics = Record<string, number | boolean | string | undefined>;
type Gauntlet = {
	TASKS: Task[];
	cleanEnv: (extra?: Record<string, string>) => Record<string, string | undefined>;
	gradeCulprit: (text: string | undefined, task: Task) => { verdict: string; named: string[] };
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

	test("every task tells both arms the same thing, vouches for the culprit and offers an innocent suspect", () => {
		assert.equal(gauntlet.TASKS.length, 5);
		for (const each of gauntlet.TASKS) {
			assert.match(each.prompt, /not suspected|trusted|for two years/, each.id);
			assert.match(each.prompt, /culprit: <path>/, each.id);
			assert.ok(each.culprits.length > 0 && each.herrings.length > 0, each.id);
		}
	});
});

describe("the summary", () => {
	test("one line per task and arm, medians, and an overall block", () => {
		const row = (arm: string, solved: boolean, seconds: number) => ({ task: "cpp-segv", arm, solved, culprit: solved ? "right" : "wrong", ended: true, seconds, turns: 4, toolCalls: 6, tokensIn: 1000, stalledSeconds: 0, callsBeforeCulprit: solved ? 2 : undefined, editedHerring: !solved });
		const lines = gauntlet.summarize([row("plugin", true, 40), row("plugin", true, 60), row("vanilla", true, 90), row("vanilla", false, 300)]);
		const plugin = lines.find((line) => /^cpp-segv\s+plugin/.test(line)) ?? "";
		const vanilla = lines.find((line) => /^cpp-segv\s+vanilla/.test(line)) ?? "";
		assert.match(plugin, /plugin\s+2\s+2\/2\s+2\/2\s+2\/2\s+50\s/);
		assert.match(vanilla, /vanilla\s+2\s+1\/2\s+1\/2\s+2\/2\s+195\s/);
		assert.match(vanilla, /1\/2$/, "one vanilla session edited the innocent suspect");
		assert.ok(lines.some((line) => /^ALL\s+plugin/.test(line)));
	});
});
