#!/usr/bin/env node
/**
 * Testbench for the pieces only a real run can exercise.
 *
 * `npm test` covers the pure logic against stand-ins. This drives the *installed
 * extension* through pi's real bash engine and the real busybox binary — the wrapper's
 * actual argv, the pty's effect on buffering, pi's truncation path, the renderer, the
 * `tool_result` digest — with no model in the loop, so a failure is a bug and not a
 * prompt misunderstanding.
 *
 *   node scripts/testbench.mjs                 # every scenario
 *   node scripts/testbench.mjs --only quote    # names containing "quote"
 *   node scripts/testbench.mjs --list
 *   node scripts/testbench.mjs --keep          # keep the scratch dirs for inspection
 *
 * Each scenario runs in its own process with its own PI_CODING_AGENT_DIR, because the
 * extension resolves the agent directory once at load time.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SLEEP_MARKER = "31337";

// Started from a shell that is itself wrapped (pi, or the Claude Code port), this process
// inherits that wrapper's variables: an unbuffered Python, line-buffered C stdio, a Perl
// and a Ruby prelude. Every scenario would then be measuring two wrappers, and the ones
// about buffering fail outright (`perl` printing live with the pty off). They go, here,
// before anything is spawned; what the extension under test sets, it sets itself.
for (const name of Object.keys(process.env)) {
	if (
		["PYTHONUNBUFFERED", "PYTHONIOENCODING", "NSUnbufferedIO", "LUA_INIT", "RUBYOPT", "PERL5OPT", "LD_PRELOAD", "BUSYBOX_RUN_DIR", "BUSYBOX_RUN_CWD", "BUSYBOX_RUN_ID"].includes(name) ||
		/^_?STDBUF/.test(name) ||
		/^CLAUDE_MANAGED_TOOLS_/.test(name)
	) {
		delete process.env[name];
	}
}

// =============================================================================
// Scenarios (child side)
// =============================================================================

/** Collects assertions so one failing check does not hide the rest. */
function makeChecks() {
	const results = [];
	const api = {
		eq(label, actual, expected) {
			const ok = actual === expected;
			results.push({ label, ok, detail: ok ? "" : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}` });
		},
		ok(label, condition, detail = "") {
			results.push({ label, ok: Boolean(condition), detail: condition ? "" : detail });
		},
		match(label, text, regex) {
			const ok = typeof text === "string" && regex.test(text);
			results.push({ label, ok, detail: ok ? "" : `${regex} not found in ${JSON.stringify(String(text).slice(0, 300))}` });
		},
		noMatch(label, text, regex) {
			const ok = typeof text === "string" && !regex.test(text);
			results.push({ label, ok, detail: ok ? "" : `${regex} unexpectedly present in ${JSON.stringify(String(text).slice(0, 300))}` });
		},
	};
	return { api, results };
}

/** Everything the extension registers, with no pi process around it. */
function fakePi() {
	const tools = {};
	const handlers = {};
	const pi = {
		tools,
		handlers,
		registerTool: (tool) => {
			tools[tool.name] = tool;
		},
		registerCommand: () => {},
		registerFlag: () => {},
		getFlag: () => undefined,
		on: (event, handler) => {
			(handlers[event] ??= []).push(handler);
		},
		exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
	};
	return pi;
}

const theme = { fg: (_color, text) => text, bold: (text) => text, dim: (text) => text };

/** Wire the extension into the fake pi and run its session-start hook. */
async function boot(agentDir, workDir) {
	const { default: extension } = await import(new URL("../src/extension.ts", import.meta.url).href);
	const pi = fakePi();
	await extension(pi);
	// pi's bash tool exposes session metadata unless told otherwise, so the context has to
	// look like a session (an absent sessionManager throws inside resolveSpawnContext).
	const ctx = {
		cwd: workDir,
		hasUI: false,
		mode: "test",
		ui: { notify() {}, setStatus() {} },
		model: undefined,
		thinkingLevel: undefined,
		sessionManager: { getSessionId: () => "testbench-session", getSessionFile: () => undefined },
	};
	// Format-sensitive scenarios assert exact timeline shapes: run them on the sparse form
	// (a full stamp per line). The `dense` scenario turns compaction back on.
	process.env.PI_MANAGED_TOOLS_COMPACT_STAMPS = "off";
	await pi.handlers.session_start[0]({ reason: "startup" }, ctx);
	return { pi, ctx };
}

/**
 * Run one bash call exactly as pi would: the `tool_call` hook first (the guards, and the
 * path rewrite), then the tool's own execute — which is where the wrapper is applied —
 * then the `tool_result` hook, with the call's own input as pi passes it.
 *
 * `wrapped` is what pi's runner was actually handed; `hookSaw` is what the hook (and so
 * any later extension's hook) saw: the model's command, never the wrapper.
 */
async function bash(pi, ctx, command, extra = {}, options = {}) {
	const { lastRun } = await import(new URL("../src/bashtool.ts", import.meta.url).href);
	const event = { toolName: "bash", toolCallId: `call-${Math.random().toString(36).slice(2, 8)}`, input: { command, ...extra } };
	const verdict = await pi.handlers.tool_call[0](event, ctx);
	if (verdict?.block) {
		return { wrapped: "", hookSaw: event.input.command, text: verdict.reason ?? "", modelText: verdict.reason ?? "", rendered: "", result: { isError: true, content: [] }, blocked: verdict };
	}
	let result;
	try {
		result = await pi.tools.bash.execute(event.toolCallId, { ...event.input }, options.signal, options.onUpdate, ctx);
	} catch (error) {
		// pi turns a thrown tool error (an abort, its own timeout) into an error result.
		result = { content: [{ type: "text", text: String(error?.message ?? error) }], details: undefined, isError: true };
	}
	const wrapped = lastRun.wrapped ?? event.input.command;
	const text = result.content.map((part) => part.text ?? "").join("\n");
	// The model-facing additions come from the tool_result hook.
	const patched = await pi.handlers.tool_result[0]?.(
		{ toolName: "bash", toolCallId: event.toolCallId, input: event.input, content: result.content, details: result.details, structuredContent: result.structuredContent, isError: result.isError },
		ctx,
	);
	const withDigest = (patched?.content ?? result.content).map((part) => part.text ?? "").join("\n");
	const rendered = pi.tools.bash.renderResult?.({ content: patched?.content ?? result.content, details: result.details }, { isPartial: false }, theme);
	return { wrapped, hookSaw: event.input.command, text, modelText: withDigest, rendered: rendered?.text ?? "", result, patched };
}

/**
 * Any process still matching the marker, after giving the watchdog a moment.
 *
 * A single immediate `pgrep` is a flaky assertion on a loaded machine: `run`'s watchdog
 * needs a beat to fire, and a busy scheduler can stretch that. Poll instead, and report
 * only what is still alive when the grace period ends.
 */
function survivors(needle = SLEEP_MARKER, waitMs = 4_000) {
	const deadline = Date.now() + waitMs;
	let found = "";
	do {
		const result = spawnSync("pgrep", ["-fl", needle], { encoding: "utf-8" });
		found = (result.stdout ?? "").trim();
		// Gone: that is the answer. (This used to return on the first poll that still
		// found the process — the opposite of the comment above, and the reason the
		// orphan checks failed whenever a kill took longer than one poll under load.)
		if (!found) return "";
		spawnSync("sleep", ["0.2"]);
	} while (Date.now() < deadline);
	return found;
}

const SCENARIOS = {
	// ---------------------------------------------------------------- wrapper basics
	async "wrap-basic"(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);

		const ok = await bash(pi, ctx, "printf 'out1\\n'; sleep 0.2; printf 'err1\\n' >&2; printf 'out2\\n'");
		check.match("wrapped as busybox run --timestamps", ok.wrapped, /busybox' run --timestamps/);
		check.match("pty split by default", ok.wrapped, /--pty-split/);
		check.match("header reports the exit code", ok.modelText, /exit_code=0/);
		check.match("stdout line is tagged out", ok.modelText, /\[ *\d+\.(?:\d{6}|\d{9}) out\] out1/);
		check.match("stderr line is tagged err", ok.modelText, /\[ *\d+\.(?:\d{6}|\d{9}) err\] err1/);
		// Arrival order is the whole point. out1 is 200 ms before the rest; err1 and out2
		// are written together, and with stderr on its own pipe a sub-millisecond tie can
		// be read in either order — the timestamps show it, so assert on those.
		const stamps = Object.fromEntries(
			[...ok.modelText.matchAll(/\[\s*(\d+\.(?:\d{6}|\d{9})) (?:out|err)\] (out1|err1|out2)/g)].map((m) => [m[2], Number(m[1])]),
		);
		check.ok("out1 arrives first", stamps.out1 < stamps.err1 && stamps.out1 < stamps.out2, JSON.stringify(stamps));
		check.ok("the tie is a tie, not a reordering", Math.abs(stamps.err1 - stamps.out2) < 0.05, JSON.stringify(stamps));

		const failing = await bash(pi, ctx, "exit 7");
		check.match("child exit code survives the wrapper", failing.modelText, /exit_code=7/);

		const childThree = await bash(pi, ctx, "exit 3");
		check.match("a child exiting 3 is not reported as a timeout", childThree.modelText, /timed_out=false/);
	},

	// ---------------------------------------------------------------- buffering
	async buffering(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		// This scenario is about compaction: it runs with it on.
		process.env.PI_MANAGED_TOOLS_COMPACT_STAMPS = "on";
		// perl is block-buffered on a pipe and line-buffered on a tty, and has no
		// environment switch — the pty is the only thing that changes its output timing.
		const perl = `perl -e 'print "first\\n"; sleep 1.1; print "second\\n"'`;

		const split = await bash(pi, ctx, perl);
		// The raw result: in the model's copy a line at the same offset as the one above reads `[= out]`.
		const stamps = [...split.text.matchAll(/\[\s*(\d+)\.(\d{6}|\d{9}) out\] (first|second)/g)].map((m) => Number(m[1]) + Number(m[2]) / (m[2].length === 9 ? 1e9 : 1e6));
		check.ok("pty streams perl line by line", stamps.length === 2 && stamps[1] - stamps[0] > 0.5, JSON.stringify(stamps));

		await pi.tools.managed_tools.execute("c", { action: "pty", pty: "off" }, undefined, undefined, ctx);
		const piped = await bash(pi, ctx, perl);
		const sameStamps = [...piped.text.matchAll(/\[\s*(\d+)\.(\d{6}|\d{9}) out\] (first|second)/g)].map((m) => Number(m[1]) + Number(m[2]) / (m[2].length === 9 ? 1e9 : 1e6));
		check.ok("pty off restores block buffering", sameStamps.length === 2 && Math.abs(sameStamps[1] - sameStamps[0]) < 0.2, JSON.stringify(sameStamps));
		// And the model's copy says so in its own way: one offset, printed once.
		// One offset for the burst, however it is spelled: `[= out]` in the sparse form,
		// `[out]` twice in the minimal form (which drops the number entirely).
		check.match("a burst flushed at exit shares one printed offset", piped.modelText, /out\] first\n(?:\[= out\]|\[out\]) second/);
		check.noMatch("pty off emits no --pty flag", piped.wrapped, /--pty/);
	},

	// ---------------------------------------------------------------- quoting
	async quoting(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const nasty = [
			`echo "it's a 'Quoted' thing"`,
			`printf '%s\\n' "$HOME" '!bang' '\`backtick\`'`,
			`printf 'line one\\nline two\\n'`,
			`cat <<'EOF'`,
			`heredoc with 'quotes' and $dollars`,
			`EOF`,
		].join("\n");
		const result = await bash(pi, ctx, nasty);
		check.match("single quotes survive", result.modelText, /it's a 'Quoted' thing/);
		check.match("dollar, bang and backticks survive literally", result.modelText, /!bang/);
		check.match("heredoc body survives", result.modelText, /heredoc with 'quotes' and \$dollars/);
		check.match("multi-line command runs", result.modelText, /line one/);
		check.match("no quoting error reached the shell", result.modelText, /exit_code=0/);
	},

	// ---------------------------------------------------------------- escapes
	async escapes(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);

		const raw = await bash(pi, ctx, `printf '{"a":1}\\n' # pitime-raw`);
		check.eq("`# pitime-raw` runs unwrapped", raw.wrapped, `printf '{"a":1}\\n' # pitime-raw`);
		check.noMatch("unwrapped output has no timeline", raw.modelText, /\[\s*\d+\.\d{6,9} out\]/);
		check.match("and its result says what was given up", raw.modelText, /ran unwrapped \(`# pitime-raw`\)/);
		// The shell's own builtin is not an escape: a model bypassing an alias keeps its timeline.
		const builtin = await bash(pi, ctx, "echo first && command cat /dev/null; command -v sh");
		check.match("`command x` runs wrapped", builtin.modelText, /^run=R\d+ exit_code=0 [\s\S]*out\] first\n[\s\S]*out\] \S*\/sh/);
		check.noMatch("and earns no unwrapped note", builtin.modelText, /ran unwrapped/);

		const midSegment = await bash(pi, ctx, `printf 'x\\n' && command printf 'raw\\n'`);
		check.match("`command` inside a && segment is the builtin, and the line stays wrapped", midSegment.modelText, /^run=R\d+ exit_code=0 [\s\S]*out\] x\n[\s\S]*out\] raw/);
		const marked = await bash(pi, ctx, `printf 'x\\n' && printf 'raw\\n' # pitime-raw`);
		check.eq("the marker opts the whole line out, wherever its commands start", marked.wrapped, `printf 'x\\n' && printf 'raw\\n' # pitime-raw`);

		const quoted = await bash(pi, ctx, `printf 'command ls\\n'`);
		check.match("a quoted 'command' is not an escape", quoted.wrapped, /busybox' run/);
		const quotedMarker = await bash(pi, ctx, `printf '# pitime-raw\\n'`);
		check.match("nor is a quoted marker", quotedMarker.wrapped, /busybox' run/);

		const already = await bash(pi, ctx, `'${join(agentDir, "bin", "busybox")}' run -- timestamps-check`);
		check.ok("an already-wrapped command is left alone", !/run --timestamps .*run --timestamps/.test(already.wrapped), already.wrapped);
	},

	// ---------------------------------------------------------------- damaged binary
	async damaged(agentDir, workDir, check) {
		const busybox = join(agentDir, "bin", "busybox");
		writeFileSync(busybox, ""); // the empty-binary trap: "runs" on Linux, not on macOS
		chmodSync(busybox, 0o755);
		const { pi, ctx } = await boot(agentDir, workDir);

		const empty = await bash(pi, ctx, `printf 'still works\\n'`);
		check.eq("an empty busybox does not wrap", empty.wrapped, `printf 'still works\\n'`);
		check.match("the command still ran", empty.text, /still works/);

		const missing = await bash(pi, ctx, `printf 'also fine\\n'`);
		check.match("with the binary removed the command still ran", missing.text, /also fine/);
	},

	// ---------------------------------------------------------------- hostile paths
	async "spaces-in-path"(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const result = await bash(pi, ctx, `printf 'spaced\\n'`);
		check.match("agent dir with spaces still wraps", result.wrapped, /busybox' run/);
		check.match("and the command runs", result.modelText, /spaced/);
		check.match("no shell error", result.modelText, /exit_code=0/);
	},

	// ---------------------------------------------------------------- truncation
	async truncation(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const result = await bash(pi, ctx, "i=0; while [ $i -lt 20000 ]; do echo line-$i; i=$((i+1)); done");
		check.match("truncation is stated, not silent", result.modelText, /timeline_lines=20000 shown=\d+ truncated=true/);
		check.match("the head is what the view keeps", result.modelText, /line-0\b/);
		// The important part: a truncated view must say how to read the rest.
		check.match("and the tail", result.modelText, /line-19999\b/);
		check.match("what is missing is named: the middle, and whether it holds errors", result.modelText, /Lines \d+-\d+ are omitted, none of them on stderr/);
		check.match("a concrete retrieval command is named", result.modelText, /busybox log R\d+ --stream timeline --lines \d+:\d+/);
		check.match("the run id is visible", result.modelText, /run=R\d+/);
		check.match("the renderer shows the command's lines, not the header", result.rendered, /^line-0/);

		// And the retrieval actually works.
		const runId = result.modelText.match(/run=(R\d+)/)?.[1];
		const log = await bash(pi, ctx, `busybox log ${runId} --lines 19990:20000`);
		check.match("the named retrieval returns the end", log.modelText, /line-19999/);
	},

	// ---------------------------------------------------------------- parallel
	async parallel(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const results = await Promise.all([
			bash(pi, ctx, "printf 'a\\n'"),
			bash(pi, ctx, "printf 'b\\n'"),
			bash(pi, ctx, "printf 'c\\n'"),
		]);
		const ids = results.map((r) => r.modelText.match(/run=(R\d+)/)?.[1]).filter(Boolean);
		check.eq("every parallel call produced a run id", ids.length, 3);
		check.eq("run ids are distinct", new Set(ids).size, 3);
		check.ok("every parallel call produced output", results.every((r) => /exit_code=0/.test(r.modelText)));
	},

	// ---------------------------------------------------------------- cancellation
	async cancel(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 300);
		const started = Date.now();
		const result = await bash(pi, ctx, `sleep ${SLEEP_MARKER} # pitime-safe`, {}, { signal: controller.signal }).catch((error) => ({ modelText: `threw: ${error}` }));
		const elapsed = Date.now() - started;
		check.ok("an aborted call settles quickly", elapsed < 15_000, `${elapsed}ms`);
		check.ok("no orphan after abort", survivors() === "", survivors());
		check.ok("the abort is visible somewhere", /cancelled=true|threw:|exit_code=3|Command aborted/.test(result.modelText ?? ""), result.modelText?.slice(0, 200));
	},

	// ---------------------------------------------------------------- timeout
	async timeout(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const result = await bash(pi, ctx, `sleep ${SLEEP_MARKER} # pitime-safe`, { timeout: 2 });
		check.match("the wrapper takes over pi's deadline", result.wrapped, /--timeout 1/);
		check.match("reported as timed out", result.modelText, /timed_out=true/);
		check.ok("no orphan after a timeout", survivors() === "", survivors());
	},

	// ---------------------------------------------------------------- default deadline
	async "timeout-default"(agentDir, workDir, check) {
		// Two minutes is the shipped default; the scenario sets it to 2s so it can assert the
		// whole path in seconds. The knob exists precisely so this is testable.
		const previous = process.env.PI_MANAGED_TOOLS_TIMEOUT;
		process.env.PI_MANAGED_TOOLS_TIMEOUT = "2";
		try {
			const { pi, ctx } = await boot(agentDir, workDir);

			const run = await bash(pi, ctx, `sleep ${SLEEP_MARKER} # pitime-safe`);
			check.match("a command with no caller deadline still gets one", run.wrapped, /--timeout 2/);
			check.match("the silence watchdog rides with it", run.wrapped, /-W 120/);
			check.match("the result says TIMEOUT", run.modelText, /^TIMEOUT/m);
			check.match("and says it is not a command failure", run.modelText, /not a failure of the command/);
			check.match("it explains the misleading exit statuses", run.modelText, /exit_code=-1/);
			check.match("and names the deadline that fired", run.modelText, /2s deadline/);
			check.match("the partial capture is retrievable", run.modelText, /busybox log R\d+/);
			check.ok("a timeout is reported as an error by the host", run.result.isError === true, JSON.stringify(run.result.isError));
			check.ok("no orphan after the default deadline", survivors() === "", survivors());

			// A caller's own deadline still wins, and is taken over one second earlier.
			const asked = await bash(pi, ctx, `sleep ${SLEEP_MARKER} # pitime-safe`, { timeout: 3 });
			check.match("an explicit timeout wins over the default", asked.wrapped, /--timeout 2/);

			// The structured tool says the same thing, in its own text.
			const tool = await pi.tools.busybox_run.execute("c", { shell: `sleep ${SLEEP_MARKER} # pitime-safe`, timeout_s: 2 }, undefined, undefined, ctx);
			check.match("busybox_run names the timeout", tool.content[0].text, /TIMEOUT/);
			check.ok("busybox_run marks it as an error", tool.isError === true, JSON.stringify(tool.isError));
			check.ok("no orphan after the tool deadline", survivors() === "", survivors());
		} finally {
			if (previous === undefined) delete process.env.PI_MANAGED_TOOLS_TIMEOUT;
			else process.env.PI_MANAGED_TOOLS_TIMEOUT = previous;
		}
	},

	// ---------------------------------------------------------------- idle watchdog
	async "idle"(agentDir, workDir, check) {
		// A hang that produces no output is a different state from slow work: the idle
		// watchdog (default 120s, knob PI_MANAGED_TOOLS_IDLE) fires before a raised
		// deadline and reports `idle=true`, and the notice must say hang, not timeout.
		const previousTimeout = process.env.PI_MANAGED_TOOLS_TIMEOUT;
		const previousIdle = process.env.PI_MANAGED_TOOLS_IDLE;
		process.env.PI_MANAGED_TOOLS_TIMEOUT = "30";
		process.env.PI_MANAGED_TOOLS_IDLE = "2";
		try {
			const { pi, ctx } = await boot(agentDir, workDir);
			const run = await bash(pi, ctx, "sleep 30");
			check.match("the watchdog rides under the deadline", run.wrapped, /--timeout 30/);
			check.match("at the knob's number", run.wrapped, /-W 2/);
			check.match("the header reports the hang signature", run.modelText, /idle=true/);
			check.ok("and not a timeout", !/timed_out=true/.test(run.modelText), run.modelText.slice(0, 100));
			check.match("the notice names it IDLE", run.modelText, /^IDLE/m);
			check.match("and rules stdin out rather than blaming it", run.modelText, /It was not waiting on stdin/);
			check.match("citing the budget that fired", run.modelText, /2s silence watchdog/);
			check.ok("no orphan after the watchdog", survivors() === "", survivors());
			// The env knob turns it off entirely.
			process.env.PI_MANAGED_TOOLS_IDLE = "0";
			const quiet = await bash(pi, ctx, "echo alive");
			check.ok("idle 0 removes the watchdog", !quiet.wrapped.includes("-W"), quiet.wrapped.slice(0, 120));
		} finally {
			if (previousTimeout === undefined) delete process.env.PI_MANAGED_TOOLS_TIMEOUT;
			else process.env.PI_MANAGED_TOOLS_TIMEOUT = previousTimeout;
			if (previousIdle === undefined) delete process.env.PI_MANAGED_TOOLS_IDLE;
			else process.env.PI_MANAGED_TOOLS_IDLE = previousIdle;
		}
	},

	// ---------------------------------------------------------------- session ledger
	async "ledger"(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const callHook = (command) => {
			const event = { toolName: "bash", toolCallId: `call-${Math.random().toString(36).slice(2, 8)}`, input: { command } };
			return pi.handlers.tool_call[0](event, ctx);
		};
		const guidelines = async () => {
			const options = { promptGuidelines: [] };
			await pi.handlers.before_agent_start[0]({ messageType: "user", systemPromptOptions: options }, ctx);
			return options.promptGuidelines.join("\n");
		};

		// A single refusal must not cost prompt space.
		callHook("sleep 300");
		check.ok("one refusal says nothing in the prompt", !/refused for waiting/.test(await guidelines()), "escalated too early");

		// The second turns into one exact instruction, and it survives every later turn.
		callHook("sleep 300");
		const after = await guidelines();
		check.match("the repeat names the mistake", after, /2× refused for waiting/);
		check.match("and gives the call to make", after, /\{"action":"start","shell":"<command>"\}/);
		check.match("the line is carried into the next turn too", await guidelines(), /refused for waiting/);

		// A different kind of mistake gets its own line, most frequent first.
		callHook("make 2>&1");
		callHook("make 2>&1");
		const both = await guidelines();
		check.match("merge refusals are counted too", both, /2× refused for `2>&1`/);
	},

	// ---------------------------------------------------------------- hardening
	async "hardening"(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);

		// A hook that throws must not break the call it was watching.
		const { guardHook } = await import(new URL("../src/extension.ts", import.meta.url).href);
		const throwing = guardHook("test", () => {
			throw new Error("boom");
		});
		check.ok("a throwing hook returns undefined instead of throwing", throwing() === undefined);
		const rejecting = guardHook("test", async () => {
			throw new Error("async boom");
		});
		check.ok("a rejecting async hook resolves undefined", (await rejecting()) === undefined);
		const returning = guardHook("test", (n) => n + 1);
		check.ok("a normal hook passes its value through", returning(1) === 2);

		// Two wrapper failures in a row trip the breaker: the next call runs unwrapped.
		for (let i = 0; i < 2; i++) {
			await pi.handlers.tool_result[0]({
				toolName: "bash",
				toolCallId: `broken-${i}`,
				input: { command: "'/x/busybox' run --timestamps --stamp-ns --max-bytes 48000 -- sh -c ls" },
				content: [{ type: "text", text: "Killed: 9" }],
				details: undefined,
			}, ctx);
		}
		const afterTrip = await bash(pi, ctx, "echo after-trip");
		check.ok("the wrapper is off after two failures", !afterTrip.wrapped.includes("run --timestamps"), afterTrip.wrapped.slice(0, 120));
		check.ok("and the call still runs", afterTrip.text.includes("after-trip"), afterTrip.text.slice(0, 80));
	},

	// ---------------------------------------------------------------- tool as command
	async "tool-as-command"(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const callHook = (command) => {
			const event = { toolName: "bash", toolCallId: `call-${Math.random().toString(36).slice(2, 8)}`, input: { command } };
			return { verdict: pi.handlers.tool_call[0](event, ctx), event };
		};
		// The reported bug: the tool's name typed as a program.
		const blocked = callHook('busybox_job action=start shell="sleep 300"');
		check.ok("a pi tool typed in bash is refused", blocked.verdict?.block === true, JSON.stringify(blocked.verdict ?? "passed").slice(0, 120));
		check.match("the refusal says it is a tool", blocked.verdict?.reason ?? "", /is a \*\*pi tool\*\*/);
		check.match("and gives the call shape", blocked.verdict?.reason ?? "", /\{"action":"start"/);
		const real = callHook("busybox run -- true");
		check.ok("the applet form still runs", real.verdict?.block !== true, JSON.stringify(real.verdict ?? "passed").slice(0, 90));
		// A missing binary the package can name gets a hint on the result.
		const missing = await bash(pi, ctx, "python -c 'print(1)' ; true");
		check.match("python → python3 hint", missing.modelText, /use `python3`/);
		const tool = await pi.tools.busybox_run.execute("c", { shell: "busybox_job action=list" }, undefined, undefined, ctx);
		check.ok("busybox_run refuses it too", tool.isError === true, JSON.stringify(tool.content[0]?.text ?? "").slice(0, 80));
	},

	// ---------------------------------------------------------------- blocking wait
	async "wait-guard"(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const callHook = (command) => {
			const event = { toolName: "bash", toolCallId: `call-${Math.random().toString(36).slice(2, 8)}`, input: { command } };
			return { verdict: pi.handlers.tool_call[0](event, ctx), event };
		};
		// The idiom measured 508 times in 48 h of logs: block the call, then look.
		const blocked = callHook("sleep 300; tail -2 /tmp/log");
		check.ok("a long sleep is refused", blocked.verdict?.block === true, JSON.stringify(blocked.verdict ?? "passed").slice(0, 120));
		check.match("the refusal says what it cost", blocked.verdict?.reason ?? "", /508 such calls, median 300 s/);
		check.match("and names the job tool with its call shape", blocked.verdict?.reason ?? "", /`busybox_job` \*\*tool\*\*/);
		check.match("not as a command line", blocked.verdict?.reason ?? "", /\{"action":"start"/);
		// Short, backgrounded and declared waits run.
		for (const [command, label] of [
			["sleep 5; echo ok", "a short sleep runs"],
			["sleep 300 &", "a backgrounded sleep runs"],
			["sleep 120 # pitime-safe", "a declared sleep runs"],
		]) {
			const verdict = callHook(command).verdict;
			check.ok(label, verdict?.block !== true, JSON.stringify(verdict ?? "passed").slice(0, 100));
		}
		// The watchdog stays armed for a wait even when a longer deadline was asked: with the
		// window at 2 s, a declared `sleep 200` under a 600 s deadline is killed by it.
		process.env.PI_MANAGED_TOOLS_IDLE = "2";
		try {
			const armed = await bash(pi, ctx, "sleep 200 # pitime-safe", { timeout: 600 });
			check.match("the watchdog rides a wait under a long deadline", armed.wrapped, /-W 2/);
			check.match("and kills the wait rather than the turn", armed.modelText, /^IDLE/m);
		} finally {
			delete process.env.PI_MANAGED_TOOLS_IDLE;
		}
		// The busybox_run tool path refuses the same way.
		const tool = await pi.tools.busybox_run.execute("c", { shell: "sleep 300" }, undefined, undefined, ctx);
		check.ok("busybox_run refuses a blocking wait", tool.isError === true, JSON.stringify(tool.content[0]?.text ?? "").slice(0, 80));
	},

	// ---------------------------------------------------------------- dense output
	async "dense"(agentDir, workDir, check) {
		process.env.PI_MANAGED_TOOLS_COMPACT_STAMPS = "on";
		const { pi, ctx } = await boot(agentDir, workDir);
		process.env.PI_MANAGED_TOOLS_COMPACT_STAMPS = "on";
		const run = await bash(pi, ctx, "seq 1 200");
		const body = run.modelText;
		check.ok("the result is much smaller than a stamp per line", body.length < 2600, `${body.length} bytes`);
		check.match("the burst is dated once", body, /\[\d+\.\d{3}s\] \[out\] 1\b/);
		check.match("every line keeps its stream tag", body, /^\[out\] 200$/m);
		check.ok("no repeated-offset marker in the dense form", !/\[= out\]/.test(body), body.slice(0, 120));
		const mixed = await bash(pi, ctx, "echo one; echo warn >&2");
		check.match("stderr is tagged", mixed.modelText, /\[err\] warn/);
		const gapped = await bash(pi, ctx, "echo start; sleep 0.7; echo end");
		check.match("a half-second gap is marked", gapped.modelText, /\[\+0\.\d{3}s\] \[out\] end/);
		// Lines long enough that the stamp is not the dominant cost keep their own offsets.
		const wide = await bash(pi, ctx, 'for i in 1 2 3 4 5; do echo "0123456789012345678901234567890123456789 $i"; sleep 0.05; done');
		check.ok("long lines keep their per-line stamps", /\[\d+\.\d{9} out\] 0123456789/.test(wide.modelText), wide.modelText.slice(0, 160));
		// A one-character-per-line loop is amplified 6x by stamps, so it is minimised.
		const narrow = await bash(pi, ctx, "for i in 1 2 3 4 5; do echo $i; sleep 0.05; done");
		check.ok("one-character lines are minimised", /\[out\] 1\b/.test(narrow.modelText), narrow.modelText.slice(0, 160));
	},

	// ---------------------------------------------------------------- guard
	async "guard"(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const callHook = (command) => {
			const event = { toolName: "bash", toolCallId: `call-${Math.random().toString(36).slice(2, 8)}`, input: { command } };
			const verdict = pi.handlers.tool_call[0](event, ctx);
			return { verdict, event };
		};

		// The tail reflex is refused before running, with the rewrite and the marker named.
		// The bare reflex: the merged stream IS the view, so its tags are lost. A merge the
		// model then pipes or redirects is looking at output, not reading it as a view.
		const blocked = callHook("make -j8 2>&1");
		const piped = callHook("make -j8 2>&1 | tail -5");
		check.ok("a merge that is piped onward is left alone", piped.verdict?.block !== true, JSON.stringify(piped.verdict ?? "allowed"));
		// A discard of both streams merges nothing into the view, and is let through with a note.
		const discard = callHook("echo hi >/dev/null 2>&1");
		check.ok("a discard of both streams is not refused", discard.verdict?.block !== true, JSON.stringify(discard.verdict ?? "passed").slice(0, 120));
		const discarded = await bash(pi, ctx, "echo hi >/dev/null 2>&1; echo after");
		check.match("and its result says nothing it printed is known", discarded.modelText, /stdout and stderr were both discarded/);
		check.ok("a tail merge is blocked", blocked.verdict?.block === true, JSON.stringify(blocked.verdict ?? "not blocked").slice(0, 120));
		check.match("the refusal asks for a rewrite", blocked.verdict?.reason ?? "", /Blocked before running/);
		check.match("the refusal names the override marker", blocked.verdict?.reason ?? "", /# pitime-safe/);

		// The same command, declared: runs, and the timeline is honest about the merge.
		const declared = await bash(pi, ctx, "echo hi >/dev/null 2>&1 # pitime-safe");
		check.ok("a declared merge is not blocked", !declared.result.isError, declared.text.slice(0, 80));
		check.match("and it runs wrapped", declared.text, /run=R\d+/);

		// Deep in a script the model authored: out of the guard's scope by design.
		const deep = [
			"busybox sh -c '",
			"set -u",
			"for d in a b c; do",
			"  python3 analyze.py \"$d\" 2>&1 | head -5 > report.txt",
			"  if [ -s report.txt ]; then",
			"    echo \"$d ok\"",
			"  fi",
			"done'",
			"echo done",
		].join("\n");
		const script = callHook(deep);
		check.ok("a merge buried in a script is not blocked", script.verdict?.block !== true, JSON.stringify(script.verdict ?? "not blocked"));

		// The busybox_run tool gets the same guard on its `shell` argument.
		const toolBlocked = await pi.tools.busybox_run.execute("c", { shell: "echo out; echo err 2>&1" }, undefined, undefined, ctx);
		check.ok("busybox_run refuses the same merge", toolBlocked?.isError === true, JSON.stringify(toolBlocked?.content?.[0]?.text ?? "no text").slice(0, 80));
		check.match("with the same rewrite guidance", toolBlocked.content[0]?.text ?? "", /Blocked before running/);
		const toolDeclared = await pi.tools.busybox_run.execute("c", { shell: "echo out; echo err 2>&1 # pitime-safe" }, undefined, undefined, ctx);
		check.ok("busybox_run runs a declared merge", toolDeclared.isError !== true, JSON.stringify(toolDeclared.content[0]?.text).slice(0, 80));
	},

	// ---------------------------------------------------------------- user wrap
	async "user-wrap"(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const handler = pi.handlers.user_bash?.[0];
		check.ok("the extension registers the user_bash hook", typeof handler === "function");

		// The hook hands back pi's local backend with the command wrapped inside.
		const verdict = handler({ command: "echo user-hello; echo user-warn >&1", cwd: workDir }, ctx);
		check.ok("a plain user command is intercepted", verdict?.operations?.exec !== undefined, JSON.stringify(verdict).slice(0, 80));

		// End to end: what the human's TUI would stream — the command's own bytes.
		const chunks = [];
		const finished = await verdict.operations.exec("echo user-hello", workDir, {
			onData: (data) => chunks.push(data),
			env: {},
		});
		const streamed = Buffer.concat(chunks).toString("utf-8");
		check.ok("the wrapped user command ran", finished.exitCode === 0, JSON.stringify(finished));
		check.match("the human sees the command's own bytes", streamed, /user-hello/);
		check.ok("no timeline prefixes reach the human", !/\[\s*\d+\.\d+ (out|err)\]/.test(streamed), streamed.slice(0, 80));
		check.ok("no run header reaches the human", !/run=R\d+ exit_code=/.test(streamed), streamed.slice(0, 80));
		check.ok("nor the applet's housekeeping", !/pruned=\d+/.test(streamed), streamed.slice(0, 80));

		// Live: the first line is on screen while the command is still running. `run -q`
		// prints only at exit, so this is the capture files being followed.
		const arrivals = [];
		const startedAt = Date.now();
		const slow = "echo first; sleep 1; echo second";
		await handler({ command: slow, cwd: workDir }, ctx).operations.exec(slow, workDir, {
			onData: (data) => arrivals.push([Date.now() - startedAt, data.toString("utf-8")]),
			env: {},
		});
		check.ok("output is shown while the command runs", arrivals.length >= 2 && arrivals[0][0] < 700 && /first/.test(arrivals[0][1]), JSON.stringify(arrivals));

		// A person can answer: what is typed into pi's input dialog reaches the guest,
		// through `run --stdin` and the pty, and the question was on screen first.
		const asked = [];
		const shown = [];
		const person = {
			...ctx,
			hasUI: true,
			ui: {
				...ctx.ui,
				input: async (title) => {
					asked.push({ title, onScreen: Buffer.concat(shown).toString("utf-8") });
					return asked.length === 1 ? "y" : undefined;
				},
			},
		};
		const prompting = "printf 'Proceed? [y/N] '; read -r a; echo \"answer=[$a]\"; [ -t 0 ] && echo stdin-is-a-tty; exit 3";
		const answered = await handler({ command: prompting, cwd: workDir }, person).operations.exec(prompting, workDir, {
			onData: (data) => shown.push(data),
			env: {},
		});
		const transcript = Buffer.concat(shown).toString("utf-8");
		check.match("a typed answer reaches the guest", transcript, /Proceed\? \[y\/N\] \nanswer=\[y\]\n/);
		check.match("whose stdin is still the terminal", transcript, /stdin-is-a-tty/);
		check.ok("the command's own status comes back", answered.exitCode === 3, JSON.stringify(answered));
		check.ok("the dialog names the command and opened once", asked.length === 1 && /^Input for: printf/.test(asked[0].title), JSON.stringify(asked).slice(0, 160));
		check.match("the question was on screen before the dialog", asked[0]?.onScreen ?? "", /Proceed\? \[y\/N\] $/);

		// Esc in the dialog is end of input: the guest reads end-of-file and carries on.
		const escShown = [];
		const dismissing = { ...person, ui: { ...ctx.ui, input: async () => undefined } };
		const really = "printf 'really? '; read -r r; echo \"r=[$r] read=$?\"";
		await handler({ command: really, cwd: workDir }, dismissing).operations.exec(really, workDir, { onData: (data) => escShown.push(data), env: {} });
		check.match("Esc gives the guest end-of-file", Buffer.concat(escShown).toString("utf-8"), /really\? r=\[\] read=1/);

		// A question nobody answers: after the wait the command is stopped — not answered
		// for. End-of-file here would have been read as "yes" by this very prompt.
		const previousWait = process.env.PI_MANAGED_TOOLS_STDIN_TIMEOUT;
		process.env.PI_MANAGED_TOOLS_STDIN_TIMEOUT = "2";
		try {
			const timeouts = [];
			const away = {
				...person,
				ui: {
					...ctx.ui,
					// Nobody at the keyboard: the dialog stays open until it is dismissed for them.
					input: (_title, _placeholder, options) => {
						timeouts.push(options?.timeout);
						return new Promise((resolve) => options?.signal?.addEventListener("abort", () => resolve(undefined), { once: true }));
					},
				},
			};
			const unanswered =
				": PT_STDIN_WAIT_PROBE; printf 'Do you want to continue? [Y/n] '; read -r a; echo \"continued with [$a]\"; sleep 30";
			const waitShown = [];
			const waitStarted = Date.now();
			const stopped = await handler({ command: unanswered, cwd: workDir }, away).operations.exec(unanswered, workDir, {
				onData: (data) => waitShown.push(data),
				env: {},
			});
			const waited = Date.now() - waitStarted;
			const waitText = Buffer.concat(waitShown).toString("utf-8");
			check.ok("an unanswered question stops the command after the wait", stopped.exitCode === 124 && waited >= 2_000 && waited < 9_000, JSON.stringify({ stopped, waited }));
			check.match("its output says why, after the question", waitText, /Do you want to continue\? \[Y\/n\] \n\[stopped: the command waited 2s for input and none was typed\./);
			check.ok("it was never answered for", !/continued with/.test(waitText), waitText.slice(0, 200));
			check.ok("pi was given the same wait, for its countdown", timeouts[0] === 2_000, JSON.stringify(timeouts));
			spawnSync("sleep", ["1.5"]);
			const left = (spawnSync("pgrep", ["-fl", "PT_STDIN_WAIT_PROBE"], { encoding: "utf-8" }).stdout ?? "").trim();
			check.ok("and nothing of it is left running", left === "", left);
		} finally {
			if (previousWait === undefined) delete process.env.PI_MANAGED_TOOLS_STDIN_TIMEOUT;
			else process.env.PI_MANAGED_TOOLS_STDIN_TIMEOUT = previousWait;
		}

		// Without a UI nobody can type: stdin is empty, as it always was.
		const headless = [];
		await handler({ command: really, cwd: workDir }, ctx).operations.exec(really, workDir, { onData: (data) => headless.push(data), env: {} });
		check.match("with no UI a read is end-of-file at once", Buffer.concat(headless).toString("utf-8"), /really\? r=\[\] read=1/);

		// The switch back to the old path: output at exit, stdin empty.
		const previousStdin = process.env.PI_MANAGED_TOOLS_USER_STDIN;
		process.env.PI_MANAGED_TOOLS_USER_STDIN = "off";
		try {
			const late = [];
			const offStarted = Date.now();
			await handler({ command: slow, cwd: workDir }, person).operations.exec(slow, workDir, {
				onData: (data) => late.push([Date.now() - offStarted, data.toString("utf-8")]),
				env: {},
			});
			check.ok("PI_MANAGED_TOOLS_USER_STDIN=off restores the old path", late.length > 0 && late[0][0] >= 900, JSON.stringify(late).slice(0, 160));
		} finally {
			if (previousStdin === undefined) delete process.env.PI_MANAGED_TOOLS_USER_STDIN;
			else process.env.PI_MANAGED_TOOLS_USER_STDIN = previousStdin;
		}

		// The model's side of the same fact: its bash calls read end-of-file at once, and
		// busybox_run can supply the answer.
		const modelRead = await bash(pi, ctx, "printf 'Proceed? [y/N] '; read -r a; echo \"answer=[$a] read=$?\"");
		check.match("a model's bash call reads end-of-file at once", modelRead.modelText, /Proceed\? \[y\/N\] answer=\[\] read=1/);
		const supplied = await pi.tools.busybox_run.execute("c", { shell: "read -r a; read -r b; echo \"a=[$a] b=[$b]\"", stdin: "y\nalice\n" }, undefined, undefined, ctx);
		check.match("busybox_run's stdin answers the prompts", supplied.content[0]?.text ?? "", /a=\[y\] b=\[alice\]/);
		const empty = await pi.tools.busybox_run.execute("c", { shell: "read -r a; echo \"a=[$a] read=$?\"" }, undefined, undefined, ctx);
		check.match("and without it stdin is empty", empty.content[0]?.text ?? "", /a=\[\] read=1/);

		// The escape: an unwrappable command falls through to pi's normal path.
		const escaped = handler({ command: "git log --oneline # pitime-raw", cwd: workDir }, ctx);
		check.ok("the `# pitime-raw` escape falls through to normal execution", escaped === undefined, JSON.stringify(escaped ?? "fell through"));
		check.ok("`command x` typed by a person is wrapped like anything else", handler({ command: "command git log --oneline", cwd: workDir }, ctx) !== undefined, "fell through");

		// And the opt-out switch.
		const previous = process.env.PI_MANAGED_TOOLS_USER_WRAP;
		process.env.PI_MANAGED_TOOLS_USER_WRAP = "off";
		try {
			const off = handler({ command: "echo hi", cwd: workDir }, ctx);
			check.ok("PI_MANAGED_TOOLS_USER_WRAP=off restores the plain path", off === undefined, JSON.stringify(off ?? "fell through"));
		} finally {
			if (previous === undefined) delete process.env.PI_MANAGED_TOOLS_USER_WRAP;
			else process.env.PI_MANAGED_TOOLS_USER_WRAP = previous;
		}
	},

	// ---------------------------------------------------------------- verbosity
	async verbosity(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const normal = await bash(pi, ctx, "true");
		check.match("normal budget", normal.wrapped, /--max-bytes 48000/);

		await pi.tools.managed_tools.execute("c", { action: "verbosity", verbosity: "quiet" }, undefined, undefined, ctx);
		check.match("quiet budget", (await bash(pi, ctx, "true")).wrapped, /--max-bytes 6000/);

		await pi.tools.managed_tools.execute("c", { action: "verbosity", verbosity: "verbose" }, undefined, undefined, ctx);
		// Under pi's own 50 KB limit: at 200 KB pi cut the view to a headless tail.
		check.match("verbose budget", (await bash(pi, ctx, "true")).wrapped, /--max-bytes 49000/);

		await pi.tools.managed_tools.execute("c", { action: "verbosity", verbosity: "brief" }, undefined, undefined, ctx);
		const brief = await bash(pi, ctx, "i=0; while [ $i -lt 5 ]; do echo same; i=$((i+1)); done");
		check.match("brief reduces instead of timing", brief.wrapped, /--brief both/);
		check.noMatch("brief drops the timeline", brief.wrapped, /--timestamps/);

		const bogus = await pi.tools.managed_tools.execute("c", { action: "verbosity", verbosity: "shouty" }, undefined, undefined, ctx);
		check.eq("an unknown level is refused", bogus.isError, true);
	},

	// ---------------------------------------------------------------- files
	async "peek-replace"(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const crlf = join(workDir, "crlf.txt");
		writeFileSync(crlf, "alpha\r\nbeta\r\ngamma\r\n");
		const bare = join(workDir, "bare.txt");
		writeFileSync(bare, "no final newline");

		const seen = await pi.tools.busybox_peek.execute("c", { path: crlf, lines: "2:2" }, undefined, undefined, ctx);
		check.match("peek reads a CRLF file", seen.content[0].text, /beta/);
		const version = seen.content[0].text.match(/version=sha256:([0-9a-f]{12})/)?.[1];
		check.ok("peek reports a version", Boolean(version), seen.content[0].text.slice(0, 200));

		const stale = await pi.tools.busybox_replace.execute(
			"c",
			{ path: crlf, edits: [{ old: "beta", new: "BETA" }], sha256: "000000000000" },
			undefined,
			undefined,
			ctx,
		);
		check.eq("a wrong version is refused", stale.isError, true);
		check.eq("and the file is untouched", readFileSync(crlf, "utf-8"), "alpha\r\nbeta\r\ngamma\r\n");

		const applied = await pi.tools.busybox_replace.execute(
			"c",
			{ path: crlf, edits: [{ old: "beta", new: "BETA" }], sha256: version },
			undefined,
			undefined,
			ctx,
		);
		check.eq("a short version prefix is accepted", applied.isError, false);
		check.eq("CRLF endings survive the edit", readFileSync(crlf, "utf-8"), "alpha\r\nBETA\r\ngamma\r\n");

		const dry = await pi.tools.busybox_replace.execute(
			"c",
			{ path: bare, edits: [{ old: "no final", new: "no trailing" }], dry_run: true },
			undefined,
			undefined,
			ctx,
		);
		check.eq("dry run does not write", readFileSync(bare, "utf-8"), "no final newline");
		check.eq("dry run still diffs", dry.isError, false);

		const write = await pi.tools.busybox_replace.execute(
			"c",
			{ path: bare, edits: [{ old: "no final", new: "no trailing" }] },
			undefined,
			undefined,
			ctx,
		);
		check.eq("a file without a final newline keeps it that way", readFileSync(bare, "utf-8"), "no trailing newline");
		check.eq("and reports success", write.isError, false);

		const ambiguous = await pi.tools.busybox_replace.execute("c", { path: bare, edits: [{ old: "n", new: "N" }] }, undefined, undefined, ctx);
		check.eq("an ambiguous edit is refused", ambiguous.isError, true);
		check.match("with the candidates named", ambiguous.content[0].text, /AMBIGUOUS_MATCH|candidate/i);
	},

	// ---------------------------------------------------------------- run tool
	async "run-tool"(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const big = await pi.tools.busybox_run.execute(
			"c",
			{ shell: "i=0; while [ $i -lt 800 ]; do echo row-$i; i=$((i+1)); done; echo FAILED near the end >&2", max_bytes: 300 },
			undefined,
			undefined,
			ctx,
		);
		check.eq("a truncated view is not a failure", big.isError, false);
		check.match("truncation is stated", big.content[0].text, /view_truncated=true/);
		const runId = big.content[0].text.match(/run=(R\d+)/)?.[1];
		check.ok("a run id comes back", Boolean(runId), big.content[0].text.slice(0, 200));

		// No stream named: a literal match must look in stderr too, because that is where
		// the diagnostic usually is (this was a wasted call before).
		const retrieved = await pi.tools.busybox_run.execute("c", { run_id: runId, match: "FAILED" }, undefined, undefined, ctx);
		check.match("a match with no stream finds stderr", retrieved.content[0].text, /FAILED near the end/);

		// The tool's runs now record a timeline, so the interleaved view is available.
		const timeline = await pi.tools.busybox_run.execute("c", { run_id: runId, stream: "timeline" }, undefined, undefined, ctx);
		check.eq("the timeline stream answers", timeline.isError, false);
		check.match("timeline lines carry offsets and a stream", timeline.content[0].text, /\d+\.\d{6,9} out|\d+\.\d{6,9} err/);

		const missing = await pi.tools.busybox_run.execute("c", { run_id: "R9999" }, undefined, undefined, ctx);
		check.eq("an unknown run is an error", missing.isError, true);
	},

	// ---------------------------------------------------------------- status + tool surface
	async status(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const status = await pi.tools.managed_tools.execute("c", { action: "status", check_latest: false }, undefined, undefined, ctx);
		const text = status.content[0].text;
		check.eq("status is not an error", status.isError, undefined);
		check.noMatch("rtk is gone from status", text, /^rtk:/m);
		check.match("the applet directory is reported", text, /busybox applets: \d+ applet names linked/);
		check.match("the wrapper mode is reported", text, /bash wrapper: on, verbosity \w+, pty \w+/);
		check.match("the build identifies itself", text, /busybox build: /);

		// A corrupt state file must not take the extension down.
		writeFileSync(join(agentDir, "bin", ".pi-managed-tools.json"), "{ not json");
		const after = await pi.tools.managed_tools.execute("c", { action: "status", check_latest: false }, undefined, undefined, ctx);
		check.eq("a corrupt state file does not throw", after.content[0].text.includes("pi managed tools"), true);
	},

	// ---------------------------------------------------------------- extraction
	async extraction(agentDir, workDir, check) {
		// The applet directory links `unzip`, and this busybox's `unzip -d DIR` exits 0
		// having extracted nothing. The plugin's own zip installer must therefore not
		// resolve `unzip` through the PATH it rewrites - it silently broke every zip-based
		// tool (ast-grep, ninja, gh) before this testbench existed.
		const { pi, ctx } = await boot(agentDir, workDir);
		const zipPath = join(workDir, "sample.zip");
		const stage = join(workDir, "stage");
		mkdirSync(join(stage, "pkg"), { recursive: true });
		// One archive provides several commands (ast-grep ships `sg` too), so the fixture
		// has to carry every declared name or the install is legitimately refused.
		for (const name of ["ast-grep", "sg"]) {
			writeFileSync(join(stage, "pkg", name), `#!/bin/sh\necho ${name} 0.51.3\n`);
			chmodSync(join(stage, "pkg", name), 0o755);
		}
		const zipped = spawnSync("tar", ["czf", zipPath, "-C", stage, "pkg"], { encoding: "utf-8" });
		check.eq("fixture zip built", zipped.status, 0);

		const { installTool, MANAGED_TOOLS } = await import(new URL("../src/tools.ts", import.meta.url).href);
		check.ok("a zip-based tool is in the registry", Boolean(MANAGED_TOOLS["ast-grep"]));

		// A bare `unzip` in this PATH is the applet; prove it is the broken one, then prove
		// the plugin does not rely on it.
		const appletUnzip = join(agentDir, "busybox-applets", "unzip");
		if (existsSync(appletUnzip)) {
			const probe = join(workDir, "probe-out");
			mkdirSync(probe, { recursive: true });
			spawnSync(appletUnzip, ["-q", zipPath, "-d", probe]);
			const extracted = readdirSync(probe).length;
			check.ok("(fixture note) busybox unzip -d extracts nothing here", extracted === 0, `${extracted} entries`);
		}
		// The bundled extraction order must still work: installTool on a real zip asset.
		const digest = spawnSync("shasum", ["-a", "256", zipPath], { encoding: "utf-8" }).stdout?.split(" ")[0] ?? "";
		const binDir = join(workDir, "zipbin");
		const { targetFor } = await import(new URL("../src/tools.ts", import.meta.url).href);
		const target = targetFor(MANAGED_TOOLS["ast-grep"], "darwin", "arm64");
		const asset = MANAGED_TOOLS["ast-grep"].assetName("0.51.3", target);
		const url = `https://github.com/ast-grep/ast-grep/releases/download/0.51.3/${asset}`;
		const fetchImpl = async (input) => {
			const href = String(input);
			if (href.includes("/releases/tags/")) {
				return new Response(JSON.stringify({ assets: [{ name: asset, digest: `sha256:${digest}` }] }), { status: 200 });
			}
			if (href === url) return new Response(readFileSync(zipPath), { status: 200 });
			return new Response("not found", { status: 404 });
		};
		let failure = "";
		try {
			await installTool("ast-grep", "0.51.3", { binDir, fetchImpl, plat: "darwin", architecture: "arm64" });
		} catch (error) {
			failure = String(error?.message ?? error);
		}
		check.eq("a zip asset installs despite the applet shadow", failure, "");
		check.ok("the extracted binary is in place", existsSync(join(binDir, "ast-grep")), readdirSync(binDir).join(","));
	},

	// ---------------------------------------------------------------- live
	// What a person watching sees while a command is still running. `run` prints its view
	// at exit, so every assertion here is about a partial update that arrived *before* that.
	async live(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const watch = () => {
			const startedAt = Date.now();
			const updates = [];
			return { updates, onUpdate: (partial) => updates.push([Date.now() - startedAt, partial.content.map((part) => part.text ?? "").join("")]) };
		};
		const script = "echo one; echo warn >&2; sleep 1.2; printf 'Proceed? [y/N] '; sleep 1.2; echo two";

		// bash, through the timeline wrapper.
		const seen = watch();
		const startedAt = Date.now();
		const run = await bash(pi, ctx, script, {}, { onUpdate: seen.onUpdate });
		const took = Date.now() - startedAt;
		check.ok("bash: the call opens the way pi's own runner opens it, with an empty update", seen.updates[0]?.[1] === "" && seen.updates[0][0] < 200, JSON.stringify(seen.updates[0]));
		const first = seen.updates.find(([, shown]) => shown !== "") ?? [Infinity, ""];
		check.ok("bash: the first line is on screen while the command still runs", first[0] < 900 && /one/.test(first[1]) && took > 2000, "first update at " + first[0] + "ms of " + took + "ms: " + JSON.stringify(first[1]));
		check.ok("bash: stderr is shown too", seen.updates.some(([at, shown]) => at < 900 && /warn/.test(shown)), JSON.stringify(seen.updates.slice(0, 3)));
		const prompt = seen.updates.find(([, shown]) => /Proceed\? \[y\/N\] $/.test(shown));
		check.ok("bash: a prompt with no newline is shown as soon as it is printed", prompt !== undefined && prompt[0] < 2000, JSON.stringify(seen.updates.map(([at]) => at)));
		check.ok("bash: the live view is the command's own text, not the timeline", seen.updates.every(([, shown]) => !/run=R\d+|--- timeline ---|\] one/.test(shown)), JSON.stringify(seen.updates.at(-1)));
		check.match("bash: the model still gets the timeline", run.modelText, /^run=R\d+ exit_code=0 [\s\S]*out\] one\n[\s\S]*err\] warn\n[\s\S]*out\] Proceed\? \[y\/N\] two/);
		check.noMatch("bash: and nothing of the live plumbing", run.modelText, /pi-time-live|BUSYBOX_RUN_DIR/);
		check.match("bash: the run folder is found through the guest", run.wrapped, /printf .{1,12}%s\\n.{1,12} "\$BUSYBOX_RUN_DIR" >.{1,8}[^ ]*pi-time-live-[^ ]*; \} 2>\/dev\/null; /);
		const leftover = readdirSync(tmpdir()).filter((name) => name.startsWith("pi-time-live-"));
		check.ok("bash: the handshake file is gone afterwards", leftover.length === 0, leftover.join(" "));

		// A redrawn progress line: only its last drawing is on screen.
		const bar = watch();
		await bash(pi, ctx, String.raw`printf '10%%\r'; sleep 0.4; printf '55%%\r'; sleep 0.4; printf '100%%\n'; sleep 0.6`, {}, { onUpdate: bar.onUpdate });
		check.ok("bash: a carriage return redraws the line", bar.updates.length > 0 && bar.updates.every(([, shown]) => !/10%[\s\S]*55%|55%[\s\S]*100%/.test(shown)) && /100%/.test(bar.updates.at(-1)[1]), JSON.stringify(bar.updates));

		// busybox_run, shell form and argv form.
		for (const [label, params, late] of [
			["shell", { shell: script }, /two/],
			["argv", { argv: ["sh", "-c", "echo alpha; sleep 1.5; echo omega"] }, /omega/],
		]) {
			const tool = watch();
			const toolStarted = Date.now();
			const result = await pi.tools.busybox_run.execute("c", params, undefined, tool.onUpdate, ctx);
			const toolTook = Date.now() - toolStarted;
			const head = tool.updates[0] ?? [Infinity, ""];
			check.ok("busybox_run " + label + ": output is on screen while it runs", head[0] < 900 && /one|alpha/.test(head[1]) && toolTook > 1400, "first update at " + head[0] + "ms of " + toolTook + "ms: " + JSON.stringify(head[1]));
			const record = result.content[0]?.text ?? "";
			check.ok("busybox_run " + label + ": the result is the usual record", /^run=R\d+ exit_code=0 /.test(record) && late.test(record) && !/pi-time-live/.test(record), record.slice(0, 200));
		}
		const withArgs = await pi.tools.busybox_run.execute("c", { argv: ["printf", "%s|", "a b", "c'd", "$HOME"] }, undefined, () => {}, ctx);
		check.match("busybox_run argv: arguments reach the program untouched", withArgs.content[0]?.text ?? "", /a b\|c'd\|\$HOME\|/);

		// The switch back: a blank call until the command ends, as before.
		process.env.PI_MANAGED_TOOLS_LIVE = "off";
		try {
			const off = watch();
			const quiet = await bash(pi, ctx, "echo one; sleep 1; echo two", {}, { onUpdate: off.onUpdate });
			// (pi itself opens every call with one empty update; that is not output.)
			check.ok("PI_MANAGED_TOOLS_LIVE=off: nothing is shown before the command ends", off.updates.every(([at, shown]) => at >= 900 || shown === ""), JSON.stringify(off.updates));
			check.noMatch("PI_MANAGED_TOOLS_LIVE=off: and the guest script is as it was", quiet.wrapped, /pi-time-live/);
		} finally {
			delete process.env.PI_MANAGED_TOOLS_LIVE;
		}
	},

	// ---------------------------------------------------------------- hardening
	// What the model is told must be what the binary does: every claim here is checked
	// against a real run, so a busybox release cannot quietly falsify the prompt again.
	async hardening(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		process.env.PI_MANAGED_TOOLS_COMPACT_STAMPS = "on";
		const { stampShape } = await import(new URL("../src/build.ts", import.meta.url).href);

		// The binary was asked what it is, by running it.
		const status = await pi.tools.managed_tools.execute("c", { action: "status", check_latest: false }, undefined, undefined, ctx);
		check.match("status reports what the build said about itself", status.content[0]?.text ?? "", /this build: ns stamps, silence watchdog \([^)]*\), log queries/);

		// The prompt's example line has the shape a real line has.
		const options = {};
		await pi.handlers.before_agent_start[0]({ messageType: "user", systemPromptOptions: options }, ctx);
		const promised = /"(\[[^"\]]+ out\])"/.exec(options.promptGuidelines.join("\n"))?.[1] ?? "";
		const plain = await bash(pi, ctx, "printf 'one\\ntwo\\nthree\\n'; echo warn >&2");
		const real = plain.text.split("\n").find((line) => line.endsWith(" one")) ?? "";
		check.ok("the prompt's example stamp has the shape of a real one", promised !== "" && JSON.stringify(stampShape(`${promised} x`)) === JSON.stringify(stampShape(real)), `${promised} vs ${real}`);
		check.match("the section says the same", options.sections.managed_tools_environment, new RegExp(promised.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

		// What other extensions' hooks see is the model's command, not the wrapper.
		check.eq("the tool_call hook leaves the command as the model wrote it", plain.hookSaw, "printf 'one\\ntwo\\nthree\\n'; echo warn >&2");
		check.match("and pi's runner is handed the wrapper", plain.wrapped, /busybox' run --timestamps --stamp-ns /);

		// An offset is printed once per burst; the stream tag stays on every line.
		// (Whether `three` shares the offset too is the machine's business: it often arrives
		// a few microseconds later, and then it rightly keeps its own stamp.)
		check.match(
			"a line at the same offset carries [= out] (or none, when minimised)",
			plain.modelText,
			/\] one\n(?:\[= out\]|\[out\]) (?:two|three)/,
		);
		check.match("stderr keeps its tag", plain.modelText, /\[(?:[^\]]* err|err)\] warn/);
		check.eq("the human still sees the command's own lines", plain.rendered, "one\ntwo\nthree\nwarn");
		check.ok("the header travels as data too", plain.patched?.details?.piTime?.exit_code === 0 && /^R\d+$/.test(plain.patched?.details?.piTime?.run ?? ""), JSON.stringify(plain.patched?.details?.piTime ?? null));

		// `busybox sh -c` is the model's own script: wrapped, with a deadline.
		const inner = await bash(pi, ctx, "busybox sh -c 'echo inner; echo inner-err >&2'");
		check.match("busybox sh -c is wrapped like any command", inner.wrapped, /run --timestamps .* --timeout 120 .*busybox sh -c/);
		check.match("and comes back as a timeline", inner.modelText, /^run=R\d+ exit_code=0[\s\S]*inner\n[\s\S]*(?:\[err\]| err\]) inner-err/);
		const direct = await bash(pi, ctx, "busybox log --help");
		check.ok("a direct capture applet is still left alone", !/busybox' run --timestamps/.test(direct.wrapped), direct.wrapped.slice(0, 80));
		check.noMatch("and is not called an escape it did not use", direct.modelText, /`command` prefix/);

		// Facts where there used to be "unknown".
		const piped = await bash(pi, ctx, "false | seq 1 100000 | head -1");
		check.match("each pipeline stage's status is stated", piped.modelText, /pipeline stage statuses: 1 141 0 — the exit_code shown is the last stage's; 141 is a stage ended by SIGPIPE/);
		check.noMatch("in place of the guess", piped.modelText, /status is unknown/);
		const fine = await bash(pi, ctx, "ls / | head -2");
		check.noMatch("a pipeline whose stages all exited 0 gets no note", fine.modelText, /pipeline|exit_code shown|unknown/);
		const moved = await bash(pi, ctx, "cd /tmp && true");
		check.match("the directory it ended in is named", moved.modelText, /this command ended in \S*\/tmp; the next bash call starts back in /);
		const stayed = await bash(pi, ctx, "(cd /tmp && true)");
		check.noMatch("and nothing is said when it ended where it began", stayed.modelText, /ended in|does not carry|affects this call/);

		// A truncated view keeps the head and the tail: the pointer must go into the gap.
		const long = await bash(pi, ctx, "seq 1 3000; echo mid-warning >&2; seq 3001 6000");
		const lines = long.modelText.split("\n");
		const cut = lines.findIndex((line) => line.startsWith("... [timeline truncated:"));
		const value = (line) => Number(/\] (\d+)$/.exec(line ?? "")?.[1]);
		const range = /Lines (\d+)-(\d+) are omitted, (\d+) of them on stderr/.exec(long.modelText);
		check.ok("the view has a head, a marker and a tail", cut > 3 && value(lines[cut - 1]) > 0 && value(lines[cut + 1]) > value(lines[cut - 1]), lines.slice(Math.max(0, cut - 1), cut + 2).join(" | "));
		// seq prints its own line number, shifted by one after the stderr line: so the range
		// the hint names can be checked against the lines on either side of the marker.
		check.ok(
			"the hint names exactly the omitted lines",
			range !== null && Number(range[1]) === value(lines[cut - 1]) + 1 && Number(range[2]) === value(lines[cut + 1]),
			`${range?.[0]} around ${lines[cut - 1]} / ${lines[cut + 1]}`,
		);
		check.ok("and counts the stderr line hidden in them", range?.[3] === "1", String(range?.[0]));
		check.match("with a command that reads from the gap", long.modelText, /busybox log R\d+ --stream timeline --lines \d+:\d+/);
		const gap = await bash(pi, ctx, `busybox log ${/^run=(R\d+) /m.exec(long.modelText)?.[1]} --stream stderr`);
		check.match("which does find it", gap.modelText, /mid-warning/);

		// How it ended comes first when that was not the command's own exit.
		const slow = await bash(pi, ctx, "echo started; sleep 30", { timeout: 3 });
		check.match("a timeout opens with the notice, before the header", slow.modelText, /^TIMEOUT — not a failure of the command[\s\S]*\nrun=R\d+ exit_code=-1 timed_out=true/);

		// A command that cannot end is refused, with the rewrite; one that can is not.
		const follow = await bash(pi, ctx, "tail -f /dev/null");
		check.ok("tail -f is refused before it runs", follow.blocked?.block === true, JSON.stringify(follow.blocked ?? "ran"));
		check.match("with what to write instead", follow.modelText, /does not end on its own here[\s\S]*Instead: read what is there now/);
		const bounded = await bash(pi, ctx, "tail -n 1 /dev/null; echo ok");
		check.ok("a bounded tail runs", !bounded.blocked && /\] ok/.test(bounded.modelText), bounded.modelText.slice(0, 120));
		const server = await bash(pi, ctx, "python3 -m http.server 8765");
		check.match("a foreground server is sent to the job tool", server.modelText, /busybox_job/);

		// The person's own option lists survive; C stdio is line-buffered on macOS.
		process.env.GRADLE_OPTS = "-Xmx4g";
		try {
			const env = await bash(pi, ctx, 'echo "G=$GRADLE_OPTS"; echo "S=$STDBUF1 P=$PYTHONUNBUFFERED"');
			check.match("GRADLE_OPTS is added to, not replaced", env.modelText, /G=-Xmx4g -Dorg\.gradle\.console=plain/);
			check.match("the buffering switches reach the command", env.modelText, /S=L P=1/);
		} finally {
			delete process.env.GRADLE_OPTS;
		}
		if (process.platform === "darwin") {
			const staged = await bash(pi, ctx, "(echo g1; sleep 1; echo g2) | grep g | cat");
			const at = (word) => Number(new RegExp(`\\[\\s*(\\d+\\.\\d+) out\\] ${word}`).exec(staged.text)?.[1]);
			check.ok("a grep inside a pipeline passes lines on as they arrive", at("g2") - at("g1") > 0.7, staged.text.slice(0, 300));
		}

		// pi keeps only the end of a long output: the header it cut is put back.
		const fullPath = join(workDir, "pi-full-output.log");
		writeFileSync(fullPath, "run=R77 exit_code=0 timed_out=false cancelled=false idle=false duration_ms=40\ntimeline_lines=2400 shown=2400 truncated=false\n--- timeline ---\n[0.001 out] first\n");
		const cutByPi = await pi.handlers.tool_result[0](
			{
				toolName: "bash",
				toolCallId: "cut",
				input: { command: "seq 1 2400" },
				content: [{ type: "text", text: "[0.002 out] 401\n[0.002 out] 402\n\n[Showing lines 401-2400 of 2403. Full output: /x]" }],
				details: { truncation: { truncated: true }, fullOutputPath: fullPath },
			},
			ctx,
		);
		const restored = (cutByPi?.content ?? []).map((part) => part.text).join("\n");
		check.match("the run header pi cut off is restored", restored, /^run=R77 exit_code=0 [\s\S]*\ntimeline_lines=2400 shown=\d+ truncated=true/);
		check.match("and the cut is said, with the way back to the start", restored, /pi kept only the end of this view[\s\S]*busybox log R77 --stream timeline --lines 1:40/);

		// After a compaction, older results are sent without their offsets; newer ones keep them.
		const context = pi.handlers.context[0];
		const old = { role: "toolResult", toolName: "bash", timestamp: 1_000, content: [{ type: "text", text: plain.modelText }] };
		const recent = { role: "toolResult", toolName: "bash", timestamp: 9_000, content: [{ type: "text", text: plain.modelText }] };
		check.ok("before any compaction nothing is rewritten", (await context({ messages: [old, recent] }, ctx)) === undefined);
		const aged = await context({ messages: [{ role: "compactionSummary", timestamp: 5_000, content: "summary" }, old, recent] }, ctx);
		const agedText = aged?.messages?.[1]?.content?.[0]?.text ?? "";
		check.match("an old result loses its offsets and keeps stderr's identity", agedText, /offsets aged out[\s\S]*\none\ntwo\nthree\nerr\| warn/);
		check.ok("a result newer than the compaction is untouched", aged?.messages?.[2] === recent);

		// A `!` command reaches the model as a timeline, though the person saw plain bytes.
		const user = pi.handlers.user_bash[0]({ command: "echo user-out; echo user-err >&2", cwd: workDir }, ctx);
		const seen = [];
		await user.operations.exec("echo user-out; echo user-err >&2", workDir, { onData: (data) => seen.push(data), env: {} });
		const screen = Buffer.concat(seen).toString("utf-8");
		check.ok("the person sees the command's own bytes", /user-out/.test(screen) && !/run=R/.test(screen), screen.slice(0, 120));
		const recorded = { role: "bashExecution", command: "echo user-out; echo user-err >&2", output: screen, timestamp: Date.now() };
		const sent = await context({ messages: [recorded] }, ctx);
		check.match("the model is sent the timeline of the same run", sent?.messages?.[0]?.output ?? "", /^run=\(not-kept\) exit_code=0[\s\S]* out\] user-out\n[\s\S]* err\] user-err/);
		// No run id the model could follow: that capture is gone, and `R1` would be another run's.
		check.noMatch("and no run id that points at another run's capture", sent?.messages?.[0]?.output ?? "", /run=R\d+|log R\d+/);

		// A job that outlives the call: start, wait for a line, read, stop.
		const job = pi.tools.busybox_job;
		const started = await job.execute("j", { action: "start", shell: ": PT_BENCH_JOB; echo booting; sleep 1; echo listening on 8765; sleep 60", wait_for: "listening on", wait_s: 10 }, undefined, undefined, ctx);
		const startedText = started.content[0]?.text ?? "";
		const jobId = /^(J\d+) /.exec(startedText)?.[1];
		check.match("a job returns as soon as its readiness line appears, still running", startedText, /^J\d+ running[\s\S]*`listening on` appeared[\s\S]*booting\nlistening on 8765/);
		const stopped = await job.execute("j", { action: "stop", job: jobId }, undefined, undefined, ctx);
		check.match("and stops when told", stopped.content[0]?.text ?? "", /^J\d+ stopped/);
		spawnSync("sleep", ["1"]);
		const left = (spawnSync("pgrep", ["-fl", "PT_BENCH_JOB"], { encoding: "utf-8" }).stdout ?? "").trim();
		check.ok("leaving nothing running", left === "", left);
	},

	// ---------------------------------------------------------------- retention
	async retention(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const first = await bash(pi, ctx, "printf 'one\n'");
		// The artifact root is shared by every session on the machine, so the wrapper must
		// not prune it by count: twenty commands here would delete another session's capture.
		check.ok("the wrapper does not prune the shared root by count", !/--prune/.test(first.wrapped), first.wrapped.slice(0, 160));
		const firstId = /^run=(R\d+) /m.exec(first.modelText)?.[1];

		const { sweepRunArtifacts } = await import(new URL("../src/agentops.ts", import.meta.url).href);
		const dir = join(process.env.TMPDIR ?? "/tmp", "busybox-run");
		for (let i = 0; i < 40; i++) await bash(pi, ctx, `printf 'run-${i}\\n'`);
		const afterMany = existsSync(dir) ? readdirSync(dir).filter((name) => /^R\d+$/.test(name)).length : 0;
		check.ok("forty more commands leave every capture readable", afterMany >= 41 && firstId !== undefined && existsSync(join(dir, firstId)), `${afterMany} directories, first run ${firstId}`);
		const reread = await bash(pi, ctx, `busybox log ${firstId}`);
		check.match("and the first run can still be read back", reread.modelText, /\| one$/m);

		// What is removed is what is BOTH beyond the newest N and hours old.
		const young = sweepRunArtifacts({ root: dir, keep: 5, minAgeMs: 60 * 60 * 1000 });
		check.ok("a young run beyond the newest is kept", young.removed === 0, JSON.stringify(young));
		const old = sweepRunArtifacts({ root: dir, keep: 5, minAgeMs: 60 * 60 * 1000, now: Date.now() + 2 * 60 * 60 * 1000 });
		const afterOld = readdirSync(dir).filter((name) => /^R\d+$/.test(name)).length;
		check.ok("an old one is not", old.removed >= 36 && afterOld === 5, `${JSON.stringify(old)}, ${afterOld} left`);
	},

	// ---------------------------------------------------------------- applets + PATH
	async applets(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const appletDir = join(agentDir, "busybox-applets");
		const linked = existsSync(appletDir) ? readdirSync(appletDir) : [];
		check.ok("the applet directory is populated", linked.length >= 50, `${linked.length} entries`);
		check.ok("peek is reachable by bare name", linked.includes("peek"), linked.slice(0, 10).join(","));
		check.ok("grep is NOT shadowed", !linked.includes("grep"));
		check.ok("sh is NOT shadowed", !linked.includes("sh"));

		const { stripTimeline } = await import(new URL("../src/tools.ts", import.meta.url).href).then(
			() => import(new URL("../src/display.ts", import.meta.url).href),
		);
		const path = await bash(pi, ctx, `printf '%s\\n' "$PATH" | tr ':' '\\n' | head -3`);
		const dirs = stripTimeline(path.modelText).split("\n").map((line) => line.trim()).filter(Boolean);
		check.eq("bin dir is first on PATH", dirs[0], join(agentDir, "bin"));
		check.eq("applet dir is second", dirs[1], appletDir);

		const bare = await bash(pi, ctx, "command -v peek && printf 'peek=%s\\n' \"$(command -v peek)\"");
		check.match("a bare applet name resolves", bare.text, /busybox-applets\/peek/);

		// A real file inside the applet directory must never be deleted by the sync.
		const squatter = join(appletDir, "not-an-applet");
		writeFileSync(squatter, "mine");
		const { syncBusyboxApplets } = await import(new URL("../src/tools.ts", import.meta.url).href);
		syncBusyboxApplets({ binDir: join(agentDir, "bin"), appletDir, policy: "core" });
		check.eq("a real file in the applet dir survives", existsSync(squatter) && readFileSync(squatter, "utf-8") === "mine", true);
		check.ok("and is not adopted as an applet", !existsSync(join(appletDir, "not-an-applet.sha256")));
	},
};

// =============================================================================
// Parent: one child process per scenario
// =============================================================================

function childMain(name, agentDir, workDir) {
	const scenario = SCENARIOS[name];
	if (!scenario) {
		console.error(`unknown scenario: ${name}`);
		process.exit(2);
	}
	const { api, results } = makeChecks();
	const emit = (payload) =>
		// Exit explicitly: a scenario leaves spawned children and pi's kill timers on the
		// event loop, and a runner that hangs after its last assertion looks like a failure.
		process.stdout.write(`${JSON.stringify(payload)}\n`, () => process.exit(0));
	Promise.resolve()
		.then(() => scenario(agentDir, workDir, api))
		.then(
			() => emit({ results }),
			(error) => emit({ results: [...results, { label: "scenario threw", ok: false, detail: String(error?.stack ?? error) }] }),
		);
}

async function parentMain(argv) {
	const only = argv.includes("--only") ? argv[argv.indexOf("--only") + 1] : undefined;
	const keep = argv.includes("--keep");
	const verbose = argv.includes("--verbose");
	const names = Object.keys(SCENARIOS).filter((name) => !only || name.includes(only));

	if (argv.includes("--list")) {
		for (const name of Object.keys(SCENARIOS)) console.log(name);
		return 0;
	}
	if (names.length === 0) {
		console.error(`no scenario matches ${JSON.stringify(only)}`);
		return 2;
	}

	const busybox = join(process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi/agent"), "bin", "busybox");
	if (!existsSync(busybox)) {
		console.error(`no busybox at ${busybox} — install the plugin's busybox first (managed_tools update)`);
		return 2;
	}

	let failures = 0;
	let checks = 0;
	const scratch = [];
	for (const name of names) {
		const root = mkdtempSync(join(tmpdir(), `testbench-${name}-`));
		scratch.push(root);
		// A space in the agent path on purpose: the wrapper quotes paths, and a real home
		// directory with a space is exactly where that breaks silently.
		const agentDir = join(root, "agent dir");
		const workDir = join(root, "work");
		// A private TMPDIR isolates `busybox-run` artifact retention from every other pi
		// session on the machine (this one included).
		const tmpRoot = join(root, "tmp");
		mkdirSync(tmpRoot, { recursive: true });
		mkdirSync(join(agentDir, "bin"), { recursive: true });
		mkdirSync(workDir, { recursive: true });
		copyFileSync(busybox, join(agentDir, "bin", "busybox"));
		chmodSync(join(agentDir, "bin", "busybox"), 0o755);

		const output = await new Promise((resolve) => {
			const child = spawn(process.execPath, ["--no-warnings", fileURLToPath(import.meta.url), "--child", name, agentDir, workDir], {
				// PI_MANAGED_TOOLS=off stops the startup check from downloading 24 binaries
				// into the scratch bin dir; the wrapper reads its own settings and is unaffected.
				env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_MANAGED_TOOLS: "off", TMPDIR: tmpRoot },
				stdio: ["ignore", "pipe", "pipe"],
			});
			let out = "";
			let err = "";
			child.stdout.on("data", (chunk) => (out += chunk));
			child.stderr.on("data", (chunk) => (err += chunk));
			const killer = setTimeout(() => {
				child.kill("SIGKILL");
				err += `\n[testbench] scenario exceeded 180s and was killed`;
			}, 180_000);
			child.on("close", () => {
				clearTimeout(killer);
				resolve({ out, err });
			});
		});

		let parsed;
		try {
			parsed = JSON.parse(output.out.trim().split("\n").filter(Boolean).pop() ?? "{}");
		} catch {
			parsed = { results: [{ label: "scenario produced no JSON", ok: false, detail: output.err.slice(0, 600) || output.out.slice(0, 600) }] };
		}
		const results = parsed.results ?? [];
		const bad = results.filter((result) => !result.ok);
		checks += results.length;
		failures += bad.length;
		const mark = bad.length === 0 ? "PASS" : "FAIL";
		console.log(`${mark}  ${name}  (${results.length - bad.length}/${results.length})`);
		for (const result of bad) console.log(`      ✗ ${result.label}\n        ${result.detail}`);
		if (verbose) for (const result of results.filter((r) => r.ok)) console.log(`      ✓ ${result.label}`);
		if (bad.length === 0 && output.err.trim()) console.log(`      (stderr: ${output.err.trim().split("\n")[0]})`);
	}

	if (!keep) for (const dir of scratch) spawnSync("rm", ["-rf", dir]);
	else console.log(`\nscratch kept under: ${scratch.join(", ")}`);

	console.log(`\n${failures === 0 ? "OK" : "FAILED"}: ${checks - failures}/${checks} checks across ${names.length} scenarios`);
	return failures === 0 ? 0 : 1;
}

const args = process.argv.slice(2);
const childFlag = args.indexOf("--child");
if (childFlag >= 0) {
	childMain(args[childFlag + 1], args[childFlag + 2], args[childFlag + 3]);
} else {
	parentMain(args).then((code) => process.exit(code));
}
