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
	await pi.handlers.session_start[0]({ reason: "startup" }, ctx);
	return { pi, ctx };
}

/**
 * Run one bash call exactly as pi would: the `tool_call` hook first (that is where the
 * wrapper is applied), then the tool's own execute.
 */
async function bash(pi, ctx, command, extra = {}, options = {}) {
	const event = { toolName: "bash", toolCallId: `call-${Math.random().toString(36).slice(2, 8)}`, input: { command, ...extra } };
	await pi.handlers.tool_call[0](event, ctx);
	const result = await pi.tools.bash.execute(
		event.toolCallId,
		{ command: event.input.command, timeout: event.input.timeout },
		options.signal,
		undefined,
		ctx,
	);
	const text = result.content.map((part) => part.text ?? "").join("\n");
	// The model-facing digest is appended by the tool_result hook.
	const patched = await pi.handlers.tool_result[0]?.({ toolName: "bash", content: result.content, details: result.details });
	const withDigest = (patched?.content ?? result.content).map((part) => part.text ?? "").join("\n");
	const rendered = pi.tools.bash.renderResult?.({ content: patched?.content ?? result.content, details: result.details }, { isPartial: false }, theme, {});
	return { wrapped: event.input.command, text, modelText: withDigest, rendered: rendered?.text ?? "", result };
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
		if (found) return found;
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
		// perl is block-buffered on a pipe and line-buffered on a tty, and has no
		// environment switch — the pty is the only thing that changes its output timing.
		const perl = `perl -e 'print "first\\n"; sleep 1.1; print "second\\n"'`;

		const split = await bash(pi, ctx, perl);
		const stamps = [...split.modelText.matchAll(/\[\s*(\d+)\.(\d{6}|\d{9}) out\] (first|second)/g)].map((m) => Number(m[1]) + Number(m[2]) / (m[2].length === 9 ? 1e9 : 1e6));
		check.ok("pty streams perl line by line", stamps.length === 2 && stamps[1] - stamps[0] > 0.5, JSON.stringify(stamps));

		await pi.tools.managed_tools.execute("c", { action: "pty", pty: "off" }, undefined, undefined, ctx);
		const piped = await bash(pi, ctx, perl);
		const sameStamps = [...piped.modelText.matchAll(/\[\s*(\d+)\.(\d{6}|\d{9}) out\] (first|second)/g)].map((m) => Number(m[1]) + Number(m[2]) / (m[2].length === 9 ? 1e9 : 1e6));
		check.ok("pty off restores block buffering", sameStamps.length === 2 && Math.abs(sameStamps[1] - sameStamps[0]) < 0.2, JSON.stringify(sameStamps));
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

		const raw = await bash(pi, ctx, `command printf '{"a":1}\\n'`);
		check.eq("`command` prefix runs unwrapped", raw.wrapped, `command printf '{"a":1}\\n'`);
		check.noMatch("unwrapped output has no timeline", raw.modelText, /\[\s*\d+\.\d{6,9} out\]/);

		const midSegment = await bash(pi, ctx, `printf 'x\\n' && command printf 'raw\\n'`);
		check.eq("`command` inside a && segment opts the line out", midSegment.wrapped, `printf 'x\\n' && command printf 'raw\\n'`);

		const quoted = await bash(pi, ctx, `printf 'command ls\\n'`);
		check.match("a quoted 'command' is not an escape", quoted.wrapped, /busybox' run/);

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
		check.match("a concrete retrieval command is named", result.modelText, /busybox log R\d+ --lines \d+:20000/);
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
		const result = await bash(pi, ctx, `sleep ${SLEEP_MARKER}`, {}, { signal: controller.signal }).catch((error) => ({ modelText: `threw: ${error}` }));
		const elapsed = Date.now() - started;
		check.ok("an aborted call settles quickly", elapsed < 15_000, `${elapsed}ms`);
		check.ok("no orphan after abort", survivors() === "", survivors());
		check.ok("the abort is visible somewhere", /cancelled=true|threw:|exit_code=3/.test(result.modelText ?? ""), result.modelText?.slice(0, 200));
	},

	// ---------------------------------------------------------------- timeout
	async timeout(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const result = await bash(pi, ctx, `sleep ${SLEEP_MARKER}`, { timeout: 2 });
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

			const run = await bash(pi, ctx, `sleep ${SLEEP_MARKER}`);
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
			const asked = await bash(pi, ctx, `sleep ${SLEEP_MARKER}`, { timeout: 3 });
			check.match("an explicit timeout wins over the default", asked.wrapped, /--timeout 2/);

			// The structured tool says the same thing, in its own text.
			const tool = await pi.tools.busybox_run.execute("c", { shell: `sleep ${SLEEP_MARKER}`, timeout_s: 2 }, undefined, undefined, ctx);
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
			check.match("and points at the stdin trap", run.modelText, /stdin gets no EOF/);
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

	// ---------------------------------------------------------------- guard
	async "guard"(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const callHook = (command) => {
			const event = { toolName: "bash", toolCallId: `call-${Math.random().toString(36).slice(2, 8)}`, input: { command } };
			const verdict = pi.handlers.tool_call[0](event, ctx);
			return { verdict, event };
		};

		// The tail reflex is refused before running, with the rewrite and the marker named.
		const blocked = callHook("echo hi >/dev/null 2>&1");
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

		// The escape: an unwrappable command falls through to pi's normal path.
		const escaped = handler({ command: "command git log --oneline", cwd: workDir }, ctx);
		check.ok("the command escape falls through to normal execution", escaped === undefined, JSON.stringify(escaped ?? "fell through"));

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
		check.match("verbose budget", (await bash(pi, ctx, "true")).wrapped, /--max-bytes 200000/);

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

	// ---------------------------------------------------------------- retention
	async retention(agentDir, workDir, check) {
		const { pi, ctx } = await boot(agentDir, workDir);
		const first = await bash(pi, ctx, "printf 'one\n'");
		check.match("the wrapper bounds its own artifacts", first.wrapped, /--prune \d+/);

		// `run --prune` is ignored when `--timestamps` is set, so the extension sweeps the
		// artifact root itself: once at session start and every 25 wrapped commands.
		const { RUN_RETENTION } = await import(new URL("../src/wrap.ts", import.meta.url).href);
		const { sweepRunArtifacts } = await import(new URL("../src/agentops.ts", import.meta.url).href);
		const dir = join(process.env.TMPDIR ?? "/tmp", "busybox-run");
		for (let i = 0; i < RUN_RETENTION + 15; i++) await bash(pi, ctx, `printf 'run-${i}\\n'`);
		const beforeSweep = existsSync(dir) ? readdirSync(dir).length : 0;
		check.ok("busybox's --prune bounds the root under -t (fixed in 0.6.0)", beforeSweep <= RUN_RETENTION, `${beforeSweep} directories`);

		const swept = sweepRunArtifacts({ keep: RUN_RETENTION });
		const afterSweep = existsSync(dir) ? readdirSync(dir).length : 0;
		check.ok("the extension's sweep bounds the root", afterSweep <= RUN_RETENTION, `${afterSweep} after removing ${swept.removed}`);

		// A fresh session sweeps without being asked.
		const { pi: pi2, ctx: ctx2 } = await boot(agentDir, workDir);
		await bash(pi2, ctx2, "printf 'after-restart\\n'");
		const afterStart = existsSync(dir) ? readdirSync(dir).length : 0;
		check.ok("session start sweeps too", afterStart <= RUN_RETENTION + 2, `${afterStart} directories`);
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
