/**
 * Loads the real extension in Node against a stand-in `pi` and a stand-in agent
 * directory, so registration, the `/managed-tools` command and the startup
 * cooldown are exercised without a TUI and without touching the network.
 *
 * The host packages are stubbed, not symlinked: the point of these tests is the
 * extension's own decisions, and `scripts/verify.sh` runs the same extension
 * inside an installed pi for the real thing.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, test } from "node:test";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * The install fixtures build the darwin/arm64 asset name, and releaseTarget()
 * derives the target from the real host, so these tests only hold there.
 */
const onlyOnDarwinArm: { skip?: string } =
	process.platform === "darwin" && process.arch === "arm64"
		? {}
		: { skip: "fixtures assume the darwin/arm64 release asset" };

const PI_STUB = `export const VERSION = "test";
export function getAgentDir() { return process.env.PI_CODING_AGENT_DIR; }
export function isToolCallEventType(name, event) { return event?.toolName === name; }
export function isBashToolResult(event) { return event?.toolName === "bash"; }
// The user_bash hook wraps this backend with the busybox capture; a stand-in is enough
// for the registration-level scenarios, which never call it.
export function createLocalBashOperations() {
  return {
    exec(command, _cwd, options) {
      options?.onData?.(Buffer.from("stub exec: " + command));
      return Promise.resolve({ exitCode: 0, cancelled: false, truncated: false });
    },
  };
}
export function createBashToolDefinition(cwd, options) {
  return {
    name: "bash",
    label: "Bash",
    description: "stand-in bash tool",
    parameters: {},
    promptSnippet: "stand-in bash",
    async execute(_id, params) {
      return { content: [{ type: "text", text: "ran: " + params.command }], details: undefined };
    },
    options,
  };
}
`;

const TUI_STUB = `export class Text {
  constructor(text) { this.text = text; }
  render() { return [this.text]; }
}
`;

const TYPEBOX_STUB = `const f = (...a) => ({ args: a });
export const Type = new Proxy({}, { get: () => f });
`;

const PRELUDE = `
import { pathToFileURL } from "node:url";
const notes = [], statuses = [], tools = {}, commands = {}, handlers = {};
const ui = {
  notify: (message, level) => notes.push([message, level]),
  setStatus: (key, text) => statuses.push([key, text]),
  select: async () => undefined,
  confirm: async () => true,
  input: async () => undefined,
};
const ctx = {
  cwd: process.cwd(), hasUI: true, mode: "tui", ui,
  isIdle: () => true, abort: () => {}, hasPendingMessages: () => false,
  model: { id: "test-model", provider: "test" },
};
const pi = {
  registerTool: (tool) => { tools[tool.name] = tool; },
  registerCommand: (name, command) => { commands[name] = command; },
  registerFlag: () => {}, getFlag: () => undefined,
  on: (event, handler) => { (handlers[event] ??= []).push(handler); },
  exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
};
const extension = (await import(pathToFileURL(new URL("./extension.ts", import.meta.url).pathname).href)).default;
await extension(pi);
const out = (value) => console.log(JSON.stringify(value ?? null));
const tick = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));
`;

/**
 * What a stand-in busybox must answer for the session-start probe to pass: its feature
 * list, and one wrapped `echo` with a real header and timeline line. Without these the
 * extension rightly concludes the binary is broken and stops wrapping.
 */
const PROBE_ANSWERS = [
	'if [ "$1" = "--caps" ]; then',
	`  echo '{"schema":1,"version":"1.39.0.git","features":["run","log","stamp-ns","idle-timeout","log-query"]}'`,
	"  exit 0",
	"fi",
	'if [ "$1" = "run" ]; then',
	"  printf 'run=R1 exit_code=0 timed_out=false cancelled=false idle=false duration_ms=1\\ntimeline_lines=1 shown=1 truncated=false\\n--- timeline ---\\n[0.001000000 out] pi-time-probe\\n'",
	"  exit 0",
	"fi",
].join("\n");

/** Put the probe's answers at the top of an existing stand-in busybox, keeping the rest of it. */
function answerProbe(binDir: string): void {
	const file = join(binDir, "busybox");
	const [shebang = "#!/bin/sh", ...rest] = readFileSync(file, "utf-8").split("\n");
	writeFileSync(file, [shebang, PROBE_ANSWERS, ...rest].join("\n"));
	chmodSync(file, 0o755);
}

interface Scenario {
	stdout: string;
	result: unknown;
}

let temp: string;

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "pi-managed-tools-ext-"));
});

afterEach(() => {
	rmSync(temp, { recursive: true, force: true });
});

/** Copy the extension where a stub `pi`/`typebox` resolve, then run a scenario against it. */
function runScenario(code: string, options: { env?: NodeJS.ProcessEnv; agentDir?: string } = {}): Scenario {
	const extDir = join(temp, "ext");
	mkdirSync(join(extDir, "node_modules", "typebox"), { recursive: true });
	mkdirSync(join(extDir, "node_modules", "@earendil-works", "pi-tui"), { recursive: true });
	mkdirSync(join(extDir, "node_modules", "@earendil-works", "pi-coding-agent"), { recursive: true });
	writeFileSync(
		join(extDir, "node_modules", "typebox", "package.json"),
		JSON.stringify({ name: "typebox", type: "module", main: "index.js" }),
	);
	writeFileSync(join(extDir, "node_modules", "typebox", "index.js"), TYPEBOX_STUB);
	writeFileSync(
		join(extDir, "node_modules", "@earendil-works", "pi-tui", "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-tui", type: "module", main: "index.js" }),
	);
	writeFileSync(join(extDir, "node_modules", "@earendil-works", "pi-tui", "index.js"), TUI_STUB);
	writeFileSync(
		join(extDir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module", main: "index.js" }),
	);
	writeFileSync(join(extDir, "node_modules", "@earendil-works", "pi-coding-agent", "index.js"), PI_STUB);

	for (const file of readdirSync(join(ROOT, "src"))) {
		if (file.endsWith(".ts")) copyFileSync(join(ROOT, "src", file), join(extDir, file));
	}

	const agentDir = options.agentDir ?? join(temp, "agent");
	mkdirSync(agentDir, { recursive: true });

	const script = join(extDir, "scenario.mjs");
	writeFileSync(script, PRELUDE + code);

	const run = spawnSync(process.execPath, ["--no-warnings", script], {
		cwd: temp,
		encoding: "utf-8",
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, ...(options.env ?? {}) },
	});
	assert.equal(run.status, 0, `scenario failed:\n${run.stderr}\n${run.stdout}`);
	const lines = run.stdout.trim().split("\n").filter(Boolean);
	return { stdout: run.stdout, result: JSON.parse(lines[lines.length - 1] ?? "null") };
}

describe("registration", () => {
	test("registers the managed tools, the agent-facing tools and the command", () => {
		const { result } = runScenario(`
			out({
				tools: Object.keys(tools),
				commands: Object.keys(commands),
				hasParameters: typeof tools.managed_tools.parameters === "object",
				description: commands["managed-tools"].description,
			});
		`);
		assert.deepEqual(result, {
			// One tool per agent-facing verb, not one per applet: the point of the
			// integration is a small advertised surface over the binary contract.
			// bash is re-registered so the timeline can be hidden from the human while the
			// model still reads it; the rest is one tool per agent-facing verb.
			tools: ["managed_tools", "busybox_peek", "busybox_replace", "busybox_writefile", "busybox_run", "busybox_lua", "busybox_job", "bash"],
			commands: ["managed-tools"],
			hasParameters: true,
			description: "Show, update, or reinstall pi's managed binaries (fd, ripgrep, bat, prek, just, gron, shellcheck, ast-grep, ninja, jq, yq, fzf, uv, gh, bd, agent-browser, ruff, mise, scc, duckdb, miller, sd, difftastic, busybox)",
		});
	});
});

describe("the managed_tools tool", () => {
	test("status reports the bin directory pi searches first and stays offline when asked", () => {
		const agentDir = join(temp, "agent");
		const { result } = runScenario(
			`
			let networkCalls = 0;
			globalThis.fetch = () => { networkCalls++; throw new Error("network used"); };
			const result = await tools.managed_tools.execute("call-1", { action: "status", check_latest: false }, undefined, undefined, ctx);
			out({ text: result.content[0].text, networkCalls });
		`,
			{ agentDir },
		);
		const { text, networkCalls } = result as { text: string; networkCalls: number };
		assert.equal(networkCalls, 0);
		assert.match(text, new RegExp(`bin dir: ${join(agentDir, "bin")}`));
		assert.match(text, /fd: not installed/);
		assert.match(text, /ripgrep: not installed/);
	});

	test("update installs the latest release into the bin directory pi uses", onlyOnDarwinArm, () => {
		const agentDir = join(temp, "agent");
		const binDir = join(agentDir, "bin");
		mkdirSync(binDir, { recursive: true });
		// A current ripgrep, so only fd needs downloading.
		writeFileSync(join(binDir, "rg"), '#!/bin/sh\necho "ripgrep 15.2.0 (rev abc)"\n');
		chmodSync(join(binDir, "rg"), 0o755);

		const fixture = buildFixture(temp, "fd", "10.5.2");

		const { result } = runScenario(
			`
			import { readFileSync } from "node:fs";
			const fixture = process.env.FIXTURE;
			const calls = [];
			globalThis.fetch = async (url) => {
				const href = String(url);
				calls.push(href);
				if (href === "https://github.com/sharkdp/fd/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/sharkdp/fd/releases/tag/v10.5.2" } });
				}
				if (href === "https://github.com/BurntSushi/ripgrep/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/BurntSushi/ripgrep/releases/tag/15.2.0" } });
				}
				if (href.startsWith("https://api.github.com/repos/sharkdp/fd/releases/tags/")) {
					const { createHash } = await import("node:crypto");
					const digest = createHash("sha256").update(readFileSync(fixture)).digest("hex");
					return new Response(
						JSON.stringify({ assets: [{ name: "fd-v10.5.2-aarch64-apple-darwin.tar.gz", digest: "sha256:" + digest }] }),
						{ status: 200 },
					);
				}
				if (href === "https://github.com/sharkdp/fd/releases/download/v10.5.2/fd-v10.5.2-aarch64-apple-darwin.tar.gz") {
					return new Response(readFileSync(fixture), { status: 200 });
				}
				return new Response("not found", { status: 404 });
			};
			const result = await tools.managed_tools.execute("call-1", { action: "update" }, undefined, undefined, ctx);
			out({ text: result.content[0].text, calls: calls.length });
		`,
			{ agentDir, env: { FIXTURE: fixture } },
		);

		const { text } = result as { text: string; calls: number };
		assert.match(text, /fd: installed 10.5\.2/);
		assert.match(text, /ripgrep: unchanged \(15\.2\.0\)/);
		const installed = join(binDir, "fd");
		assert.equal(existsSync(installed), true);
		assert.equal(spawnSync(installed, ["--version"], { encoding: "utf-8" }).stdout.trim(), "fd 10.5.2");
		// A check timestamp is recorded so the next start is quiet.
		assert.equal(existsSync(join(binDir, ".pi-managed-tools.json")), true);
	});
});

/** Every managed binary, seeded so a startup check has nothing to install. */
const SEEDED: Array<[name: string, banner: string, version: string, id?: string]> = [
	["fd", "fd", "10.5.1"],
	["rg", "ripgrep", "15.2.0"],
	["bat", "bat", "0.26.1"],
	["prek", "prek", "0.5.11"],
	["just", "just", "1.59.0"],
	// gron's release build prints no version, so its version comes from state.
	["gron", "gron version dev", ""],
	["shellcheck", "ShellCheck version:", "0.11.0"],
	["ast-grep", "ast-grep", "0.51.3"],
	// ninja prints a bare version with no program name.
	["ninja", "", "1.13.2"],
	["jq", "jq-", "1.8.2"],
	["yq", "yq", "4.54.3"],
	["fzf", "fzf", "0.75.0"],
	["uv", "uv", "0.13.9"],
	["gh", "gh", "2.105.0"],
	["bd", "bd version", "1.3.4"],
	["agent-browser", "agent-browser", "0.43.0"],
	["ruff", "ruff", "0.17.6"],
	["mise", "", "2026.11.11"],
	["scc", "scc version", "4.1.0"],
	["duckdb", "v", "2.0.1"],
	["mlr", "mlr", "6.22.0", "miller"],
	["sd", "sd", "1.1.0"],
	["difft", "Difftastic", "0.72.0", "difftastic"],
	["busybox", "BusyBox v1.39.0.git", "0.4.0"],
];

/** State recording what is installed, including the tool that cannot self-report. */
function seedState(versions: Record<string, string> = {}): Record<string, unknown> {
	const installed: Record<string, string> = {};
	const latest: Record<string, string> = {};
	for (const [name, , version, id] of SEEDED) {
		// State is keyed by tool id, which differs from the file name for
		// miller (mlr) and difftastic (difft); gron has no version to seed.
		const key = id ?? name;
		const resolved = versions[key] ?? version ?? (key === "gron" ? "0.7.1" : "");
		installed[key] = resolved || "0.7.1";
		latest[key] = resolved || "0.7.1";
	}
	return { checkedAt: Date.now() - 60_000, latest, installed };
}

describe("environment integration", () => {
	test("injects the two environment rules into every turn, once", () => {
		const { result } = runScenario(
			`
			const options = { promptGuidelines: ["existing rule"] };
			await handlers.before_agent_start[0]({ messageType: "user", systemPromptOptions: options }, ctx);
			const first = options.promptGuidelines.slice();
			await handlers.before_agent_start[0]({ messageType: "user", systemPromptOptions: options }, ctx);
			out({ first, second: options.promptGuidelines });
		`,
			{ agentDir: join(temp, "agent-guidelines") },
		);
		const { first, second } = result as { first: string[]; second: string[] };
		assert.equal(first[0], "existing rule", "existing guidelines are kept");
		assert.equal(first.length, 7, "every environment rule is added once");
		// And the third: nobody can press a key, so a command that never ends is refused.
		assert.match(first[6] ?? "", /never ends here and is refused before it runs.*busybox_job/);
		assert.match(first[1] ?? "", /never an absolute path/);
		assert.match(first[2] ?? "", /busybox sh -c/);
		// The timeline is now the shape of every bash result, so it is stated up front.
		assert.match(first[3] ?? "", /timeline/);
		// The escape is not put in front of the model every turn: advertised, it was taken.
		assert.doesNotMatch(first.join("\n"), /pitime-raw|`command `|with `command`/);
		// Two facts about the shell, verified against the real harness: cwd resets per
		// call, and stdin is empty — pi starts every command with it closed, so a read is
		// end-of-file at once and a prompt takes its default instead of waiting.
		assert.match(first[4] ?? "", /does not persist between calls/);
		assert.match(first[5] ?? "", /stdin is empty here: a read returns end-of-file at once/);
		assert.match(first[5] ?? "", /printf 'y\\n' \| cmd/);
		assert.doesNotMatch(first[5] ?? "", /no EOF|until the deadline/);
		// Firing on every run must not stack duplicates: they are paid for every turn.
		assert.deepEqual(second, first);
	});

	test("states the CLI environment in a system-prompt section, once", () => {
		const { result } = runScenario(
			`
			const options = { sections: { existing: "keep me" } };
			await handlers.before_agent_start[0]({ messageType: "user", systemPromptOptions: options }, ctx);
			const first = { ...options.sections };
			await handlers.before_agent_start[0]({ messageType: "user", systemPromptOptions: options }, ctx);
			out({ first, second: options.sections });
		`,
			{ agentDir: join(temp, "agent-env-section") },
		);
		const { first, second } = result as { first: Record<string, string>; second: Record<string, string> };
		assert.equal(first.existing, "keep me", "other sections are kept");
		const env = first.managed_tools_environment ?? "";
		assert.match(env, /first on PATH/);
		assert.match(env, /busybox sh -c/);
		assert.match(env, /do not spend a turn probing it/);
		// Same string on the next turn: pi diffs sections, and a changing one would
		// patch the prompt every turn.
		assert.deepEqual(second, first);
	});

	test("rewrites an absolute host path in a bash call before it runs", () => {
		const { result } = runScenario(
			`
			const event = { toolName: "bash", toolCallId: "c1", input: { command: "/usr/bin/jq -r .a f.json && /opt/homebrew/bin/gh pr list" } };
			await handlers.tool_call[0](event, ctx);
			const other = { toolName: "bash", toolCallId: "c2", input: { command: "/usr/bin/tar xf a.tar" } };
			await handlers.tool_call[0](other, ctx);
			out({ rewritten: event.input.command, untouched: other.input.command });
		`,
			{ agentDir: join(temp, "agent-rewrite") },
		);
		const { rewritten, untouched } = result as { rewritten: string; untouched: string };
		assert.equal(rewritten, "jq -r .a f.json && gh pr list");
		// A binary this package does not manage keeps its absolute path.
		assert.equal(untouched, "/usr/bin/tar xf a.tar");
	});

	test("leaves bash calls alone when rewriting is switched off", () => {
		const { result } = runScenario(
			`
			const event = { toolName: "bash", toolCallId: "c1", input: { command: "/usr/bin/jq -r .a" } };
			await handlers.tool_call[0](event, ctx);
			out({ command: event.input.command });
		`,
			{ agentDir: join(temp, "agent-rewrite-off"), env: { PI_MANAGED_TOOLS_REWRITE: "off" } },
		);
		assert.deepEqual(result, { command: "/usr/bin/jq -r .a" });
	});
});

describe("startup check", () => {
	test("does not touch the network inside the check interval", () => {
		const agentDir = join(temp, "agent");
		const binDir = join(agentDir, "bin");
		mkdirSync(binDir, { recursive: true });
		for (const [name, banner, version] of SEEDED) {
			writeFileSync(join(binDir, name), `#!/bin/sh\necho "${banner} ${version}"\n`);
			chmodSync(join(binDir, name), 0o755);
		}
		// ast-grep's archive also installs the `sg` shim; a missing shim is damage.
		writeFileSync(join(binDir, "sg"), '#!/bin/sh\necho "ast-grep 0.51.3"\n');
		chmodSync(join(binDir, "sg"), 0o755);
		// uv's archive also installs uvx.
		writeFileSync(join(binDir, "uvx"), '#!/bin/sh\necho "uv 0.13.9"\n');
		chmodSync(join(binDir, "uvx"), 0o755);
		writeFileSync(join(binDir, ".pi-managed-tools.json"), JSON.stringify(seedState()));
		answerProbe(binDir);

		const { result } = runScenario(
			`
			let networkCalls = 0;
			globalThis.fetch = () => { networkCalls++; throw new Error("network used"); };
			await handlers.session_start[0]({ reason: "startup" }, ctx);
			await tick();
			out({ networkCalls, notes: notes.length });
		`,
			{ agentDir },
		);

		assert.deepEqual(result, { networkCalls: 0, notes: 0 });
	});

	test("a failed update is reported to the model as an error, not a success", onlyOnDarwinArm, () => {
		const agentDir = join(temp, "agent-error");
		const binDir = join(agentDir, "bin");
		mkdirSync(binDir, { recursive: true });
		for (const [name, banner, version] of SEEDED) {
			writeFileSync(join(binDir, name), `#!/bin/sh\necho "${banner} ${version}"\n`);
			chmodSync(join(binDir, name), 0o755);
		}
		writeFileSync(join(binDir, "sg"), '#!/bin/sh\necho "ast-grep 0.51.3"\n');
		chmodSync(join(binDir, "sg"), 0o755);
		writeFileSync(join(binDir, "uvx"), '#!/bin/sh\necho "uv 0.13.9"\n');
		chmodSync(join(binDir, "uvx"), 0o755);
		// fd is old, and its download will 404.
		const fixture = buildFixture(temp, "fd", "10.5.2");

		const { result } = runScenario(
			`
			globalThis.fetch = async (url) => {
				const href = String(url);
				if (href.endsWith("/releases/latest")) {
					return new Response(null, { status: 302, headers: { location: href.replace("/latest", "/tag/" + (href.includes("fd") ? "v10.5.2" : "v0")) } });
				}
				return new Response("not found", { status: 404 });
			};
			const result = await tools.managed_tools.execute("call-1", { action: "update" }, undefined, undefined, ctx);
			out({ isError: result.isError, text: result.content[0].text });
		`,
			{ agentDir, env: { FIXTURE: fixture } },
		);

		const { isError } = result as { isError: boolean };
		assert.equal(isError, true);
	});

	test("is disabled by PI_MANAGED_TOOLS=off and by PI_OFFLINE", () => {
		for (const env of [{ PI_MANAGED_TOOLS: "off" }, { PI_OFFLINE: "1" }]) {
			const { result } = runScenario(
				`
				let networkCalls = 0;
				globalThis.fetch = () => { networkCalls++; throw new Error("network used"); };
				await handlers.session_start[0]({ reason: "startup" }, ctx);
				await tick();
				out({ networkCalls });
			`,
				{ env, agentDir: join(temp, `agent-${Object.keys(env)[0]}`) },
			);
			assert.deepEqual(result, { networkCalls: 0 }, JSON.stringify(env));
		}
	});

	test("checks at startup and announces the update in the TUI", onlyOnDarwinArm, () => {
		const agentDir = join(temp, "agent");
		const binDir = join(agentDir, "bin");
		mkdirSync(binDir, { recursive: true });
		for (const [name, banner, version] of SEEDED) {
			writeFileSync(join(binDir, name), `#!/bin/sh\necho "${banner} ${version}"\n`);
			chmodSync(join(binDir, name), 0o755);
		}
		// ast-grep's archive also installs the `sg` shim; a missing shim is damage.
		writeFileSync(join(binDir, "sg"), '#!/bin/sh\necho "ast-grep 0.51.3"\n');
		chmodSync(join(binDir, "sg"), 0o755);
		// uv's archive also installs uvx.
		writeFileSync(join(binDir, "uvx"), '#!/bin/sh\necho "uv 0.13.9"\n');
		chmodSync(join(binDir, "uvx"), 0o755);
		answerProbe(binDir);
		writeFileSync(
			join(binDir, ".pi-managed-tools.json"),
			// Outside the interval, so the startup check actually runs.
			JSON.stringify({ ...seedState({ fd: "10.5.1" }), checkedAt: Date.now() - 13 * 60 * 60 * 1000 }),
		);
		const fixture = buildFixture(temp, "fd", "10.5.2");

		const { result } = runScenario(
			`
			import { readFileSync } from "node:fs";
			globalThis.fetch = async (url) => {
				const href = String(url);
				if (href === "https://github.com/sharkdp/fd/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/sharkdp/fd/releases/tag/v10.5.2" } });
				}
				if (href === "https://github.com/BurntSushi/ripgrep/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/BurntSushi/ripgrep/releases/tag/15.2.0" } });
				}
				if (href === "https://github.com/sharkdp/bat/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/sharkdp/bat/releases/tag/v0.26.1" } });
				}
				if (href === "https://github.com/j178/prek/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/j178/prek/releases/tag/v0.5.11" } });
				}
				if (href === "https://github.com/casey/just/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/casey/just/releases/tag/1.59.0" } });
				}
				if (href === "https://github.com/tomnomnom/gron/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/tomnomnom/gron/releases/tag/v0.7.1" } });
				}
				if (href === "https://github.com/koalaman/shellcheck/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/koalaman/shellcheck/releases/tag/v0.11.0" } });
				}
				if (href === "https://github.com/ast-grep/ast-grep/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/ast-grep/ast-grep/releases/tag/0.51.3" } });
				}
				if (href === "https://github.com/ninja-build/ninja/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/ninja-build/ninja/releases/tag/v1.13.2" } });
				}
				if (href === "https://github.com/jqlang/jq/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/jqlang/jq/releases/tag/jq-1.8.2" } });
				}
				if (href === "https://github.com/mikefarah/yq/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/mikefarah/yq/releases/tag/v4.54.3" } });
				}
				if (href === "https://github.com/junegunn/fzf/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/junegunn/fzf/releases/tag/v0.75.0" } });
				}
				if (href === "https://github.com/astral-sh/uv/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/astral-sh/uv/releases/tag/0.13.9" } });
				}
				if (href === "https://github.com/cli/cli/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/cli/cli/releases/tag/v2.105.0" } });
				}
				if (href === "https://github.com/gastownhall/beads/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/gastownhall/beads/releases/tag/v1.3.4" } });
				}
				if (href === "https://github.com/vercel-labs/agent-browser/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/vercel-labs/agent-browser/releases/tag/v0.43.0" } });
				}
				if (href === "https://github.com/astral-sh/ruff/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/astral-sh/ruff/releases/tag/0.17.6" } });
				}
				if (href === "https://github.com/jdx/mise/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/jdx/mise/releases/tag/v2026.11.11" } });
				}
				if (href === "https://github.com/boyter/scc/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/boyter/scc/releases/tag/v4.1.0" } });
				}
				if (href === "https://github.com/duckdb/duckdb/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/duckdb/duckdb/releases/tag/v2.0.1" } });
				}
				if (href === "https://github.com/johnkerl/miller/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/johnkerl/miller/releases/tag/v6.22.0" } });
				}
				if (href === "https://github.com/chmln/sd/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/chmln/sd/releases/tag/v1.1.0" } });
				}
				if (href === "https://github.com/Wilfred/difftastic/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/Wilfred/difftastic/releases/tag/0.72.0" } });
				}
				if (href === "https://github.com/rob-c/busybox-static/releases/latest") {
					return new Response(null, { status: 302, headers: { location: "https://github.com/rob-c/busybox-static/releases/tag/v0.4.0" } });
				}
				if (href.startsWith("https://api.github.com/repos/sharkdp/fd/releases/tags/")) {
					const { createHash } = await import("node:crypto");
					const digest = createHash("sha256").update(readFileSync(process.env.FIXTURE)).digest("hex");
					return new Response(
						JSON.stringify({ assets: [{ name: "fd-v10.5.2-aarch64-apple-darwin.tar.gz", digest: "sha256:" + digest }] }),
						{ status: 200 },
					);
				}
				if (href.includes("fd-v10.5.2-")) return new Response(readFileSync(process.env.FIXTURE), { status: 200 });
				return new Response("not found", { status: 404 });
			};
			await handlers.session_start[0]({ reason: "startup" }, ctx);
			// The startup check fetches a release, verifies its digest and installs it. A fixed
			// 1.5 s wait was a wall-clock guess that failed under load (the notes list came back
			// empty with the update still running), so wait for the note itself, bounded.
			for (let waited = 0; waited < 20000 && notes.length === 0; waited += 50) await tick(50);
			await tick(100);
			out({ notes });
		`,
			{ agentDir, env: { FIXTURE: fixture } },
		);

		const { notes } = result as { notes: [string, string][] };
		assert.deepEqual(notes, [["managed tools updated: fd 10.5.1 -> 10.5.2", "info"]]);
		assert.equal(spawnSync(join(binDir, "fd"), ["--version"], { encoding: "utf-8" }).stdout.trim(), "fd 10.5.2");
	});
});

/** A release archive laid out the way upstream publishes it, for the stub fetch to serve. */
function buildFixture(dir: string, tool: "fd" | "rg", version: string): string {
	const asset =
		tool === "fd" ? `fd-v${version}-aarch64-apple-darwin` : `ripgrep-${version}-aarch64-apple-darwin`;
	const stage = join(dir, `fixture-${asset}`);
	const inner = join(stage, asset);
	mkdirSync(inner, { recursive: true });
	const binary = join(inner, tool);
	writeFileSync(binary, tool === "fd" ? `#!/bin/sh\necho "fd ${version}"\n` : `#!/bin/sh\necho "ripgrep ${version} (rev abc)"\n`);
	chmodSync(binary, 0o755);
	const archive = join(stage, `${asset}.tar.gz`);
	const packaged = spawnSync("tar", ["czf", archive, "-C", stage, asset], { encoding: "utf-8" });
	assert.equal(packaged.status, 0, packaged.stderr);
	const fixture = join(dir, "fixture.tar.gz");
	writeFileSync(fixture, readFileSync(archive));
	return fixture;
}

describe("busybox applets on the PATH", () => {
	const onlyOnPosix: { skip?: string } =
		process.platform === "win32" ? { skip: "busybox has no Windows build" } : {};

	/** Every managed binary, but busybox answers `--list` so the applet links can be built. */
	function seedAgent(dir: string): { binDir: string; appletDir: string } {
		const binDir = join(dir, "bin");
		const appletDir = join(dir, "busybox-applets");
		mkdirSync(binDir, { recursive: true });
		for (const [name, banner, version] of SEEDED) {
			const body =
				name === "busybox"
					? [
							'if [ "$1" = "--list" ]; then',
							"  printf '%s\\n' xxd sha256sum nproc sed sh",
							"  exit 0",
							"fi",
							'echo "applet $(basename "$0")"',
						].join("\n")
					: `echo "${banner} ${version}"`;
			writeFileSync(join(binDir, name), `#!/bin/sh\n${body}\n`);
			chmodSync(join(binDir, name), 0o755);
		}
		for (const extra of ["sg", "uvx"]) {
			writeFileSync(join(binDir, extra), '#!/bin/sh\necho "shim"\n');
			chmodSync(join(binDir, extra), 0o755);
		}
		writeFileSync(join(binDir, ".pi-managed-tools.json"), JSON.stringify(seedState()));
		answerProbe(binDir);
		return { binDir, appletDir };
	}

	test("session start reorders PATH and fills a second directory with applet names", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-applets");
		const { binDir, appletDir } = seedAgent(agentDir);

		const { result } = runScenario(
			`
			globalThis.fetch = () => { throw new Error("network used"); };
			// A shell rc that appended the bin directory: pi's own prepend then does
			// nothing, which is the case this ordering has to fix.
			await handlers.session_start[0]({ reason: "startup" }, ctx);
			const options = {};
			await handlers.before_agent_start[0]({ messageType: "user", systemPromptOptions: options }, ctx);
			out({ path: process.env.PATH, section: options.sections.managed_tools_environment });
		`,
			{ agentDir, env: { PATH: `/usr/bin:/bin:${binDir}` } },
		);

		const { path, section } = result as { path: string; section: string };
		assert.equal(
			path,
			[binDir, appletDir, "/usr/bin", "/bin"].join(":"),
			"the dedicated binaries win, then the applet names, then the host",
		);
		// The curated policy is what makes the first entry safe to put ahead of the host.
		assert.deepEqual(readdirSync(appletDir).sort(), ["nproc", "sha256sum", "xxd"]);
		const run = spawnSync(join(appletDir, "xxd"), [], { encoding: "utf-8" });
		assert.equal(run.stdout.trim(), "applet xxd");
		assert.match(section, /applet names/);
	});

	test("PI_MANAGED_TOOLS_APPLETS=off keeps only the bin directory ahead", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-applets-off");
		const { binDir, appletDir } = seedAgent(agentDir);

		const { result } = runScenario(
			`
			globalThis.fetch = () => { throw new Error("network used"); };
			await handlers.session_start[0]({ reason: "startup" }, ctx);
			out({ path: process.env.PATH });
		`,
			{ agentDir, env: { PATH: "/usr/bin:/bin", PI_MANAGED_TOOLS_APPLETS: "off" } },
		);

		assert.equal((result as { path: string }).path, [binDir, "/usr/bin", "/bin"].join(":"));
		assert.equal(existsSync(appletDir), false);
	});

	test("an absolute host path to a linked applet is rewritten to the bare name", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-applets-rewrite");
		seedAgent(agentDir);

		const { result } = runScenario(
			`
			globalThis.fetch = () => { throw new Error("network used"); };
			await handlers.session_start[0]({ reason: "startup" }, ctx);
			const event = { toolName: "bash", toolCallId: "c1", input: { command: "/usr/bin/xxd -l 16 f.bin && jq -r .a" } };
			await handlers.tool_call[0](event, ctx);
			const ran = await tools.bash.execute("c1", { ...event.input }, undefined, undefined, ctx);
			out({ command: ran.content[0].text.replace(/^ran: /, ""), seenByOthers: event.input.command });
		`,
			{ agentDir, env: { PATH: "/usr/bin:/bin" } },
		);

		// The command is rewritten *and* wrapped: the wrapper carries the rewritten text.
		const { command, seenByOthers } = result as { command: string; seenByOthers: string };
		assert.match(command, /busybox.*run/);
		assert.match(command, /xxd -l 16 f.bin && jq -r .a/);
		assert.ok(!command.includes("/usr/bin/xxd"), "the host path must not survive inside the wrapper");
		// What a later extension's tool_call handler sees is the model's command with the
		// path fixed — never the wrapper.
		assert.equal(seenByOthers, "xxd -l 16 f.bin && jq -r .a");
	});
});

describe("the agent-facing tools", () => {
	/**
	 * A stand-in multicall binary that answers each applet with a recorded payload.
	 * The payloads are captured from the real build, including the invalid JSON a
	 * truncated `run` view produces, so the wrapper is tested against what it will
	 * actually receive.
	 */
	function seedAgent(dir: string, options: { replaceCalled?: string } = {}): { binDir: string } {
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		const script = [
			"#!/bin/sh",
			'case "$1" in',
			"  peek)",
			options.replaceCalled ? "" : "",
			`    printf '%s\\n' '{"schema":1,"results":[{"path":"a.ts","status":"ok","version":"sha256:aaaa","lines":[[2,2]],"content":[{"n":2,"text":"const timeout = 1000;"}],"shown_bytes":25,"truncated":false}]}'`,
			"    exit 0",
			"    ;;",
			"  replace)",
			`    ${options.replaceCalled ? `touch '${options.replaceCalled}'` : ":"}`,
			`    printf '%s\\n' '{"schema":1,"path":"a.ts","status":"ok","dry_run":false,"changes":1,"changed":true,"new_version":"sha256:bbbb","diff":"@@ -2,1 +2,1 @@\\n-timeout = 1000\\n+timeout = 5000\\n","diff_truncated":false}'`,
			"    exit 0",
			"    ;;",
			"  run)",
			`    printf '%s\\n' '{"schema":1,"run":"R9","dir":"/tmp/x/R9","exit_code":1,"timed_out":false,"cancelled":false,"capture_complete":true,"duration_ms":42,"stdout_bytes":2590,"stderr_bytes":14,"view_truncated":true,"stdout_view":"ok\\nFAILED ""91\\n","stderr_view":""}'`,
			"    exit 1",
			"    ;;",
			"  log)",
			`    printf '%s\\n' '{"schema":1,"stream":"stdout","status":"ok","lines":[[2,2]],"content":[{"n":2,"text":"FAILED test_a"}],"shown_bytes":18,"truncated":false}'`,
			"    exit 0",
			"    ;;",
			"esac",
			"exit 2",
			"",
		].join("\n");
		writeFileSync(join(binDir, "busybox"), script);
		chmodSync(join(binDir, "busybox"), 0o755);
		return { binDir };
	}

	test("peek renders numbered lines and the short version, without a continuation", onlyOnDarwinArm, () => {
		const agentDir = join(temp, "agent-peek");
		seedAgent(agentDir);
		const { result } = runScenario(
			`
			const result = await tools.busybox_peek.execute("c1", { path: "a.ts", lines: "2:2" }, undefined, undefined, ctx);
			out({ text: result.content[0].text, isError: result.isError });
		`,
			{ agentDir },
		);
		const { text, isError } = result as { text: string; isError: boolean };
		assert.match(text, /a\.ts lines=2 version=sha256:aaaa shown_bytes=25 truncated=false/);
		assert.match(text, /2 \| const timeout = 1000;/);
		assert.equal(isError, false);
	});

	test("replace refuses a stale hash before the batch runs", onlyOnDarwinArm, () => {
		const agentDir = join(temp, "agent-stale");
		const marker = join(temp, "replace-called");
		seedAgent(agentDir, { replaceCalled: marker });
		const { result } = runScenario(
			`
			const result = await tools.busybox_replace.execute("c1", {
				path: "a.ts",
				edits: [{ old: "a", new: "A" }, { old: "b", new: "B" }],
				sha256: "deadbeef",
			}, undefined, undefined, ctx);
			out({ text: result.content[0].text, isError: result.isError });
		`,
			{ agentDir },
		);
		const { text, isError } = result as { text: string; isError: boolean };
		assert.match(text, /STALE_INPUT/);
		assert.match(text, /No files changed/);
		assert.equal(isError, true);
		// The guard has to happen before the applet is spawned, not after it wrote.
		assert.equal(existsSync(marker), false, "replace must not run when the hash is stale");
	});

	test("replace applies one edit through the guarded form", onlyOnDarwinArm, () => {
		const agentDir = join(temp, "agent-replace");
		seedAgent(agentDir);
		const { result } = runScenario(
			`
			const result = await tools.busybox_replace.execute("c1", {
				path: "a.ts", edits: [{ old: "timeout = 1000", new: "timeout = 5000" }], sha256: "aaaa",
			}, undefined, undefined, ctx);
			out({ text: result.content[0].text, isError: result.isError });
		`,
			{ agentDir },
		);
		const { text, isError } = result as { text: string; isError: boolean };
		assert.match(text, /a\.ts changes=1 dry_run=false changed=true/);
		assert.match(text, /\+timeout = 5000/);
		assert.equal(isError, false);
	});

	test("a failing command is a result, not a tool failure", onlyOnDarwinArm, () => {
		const agentDir = join(temp, "agent-run");
		seedAgent(agentDir);
		const { result } = runScenario(
			`
			const result = await tools.busybox_run.execute("c1", { argv: ["pytest", "-q"] }, undefined, undefined, ctx);
			out({ text: result.content[0].text, isError: result.isError, salvaged: result.details.salvaged });
		`,
			{ agentDir },
		);
		const { text, isError, salvaged } = result as { text: string; isError: boolean; salvaged: boolean };
		// exit_code=1 with timed_out=false is the command's status: the tool worked.
		assert.match(text, /run=R9 exit_code=1 timed_out=false/);
		assert.equal(isError, false);
		// The view in that payload is the invalid two-string form; it is salvaged, and
		// the hint points at the artifact rather than offering a re-run.
		assert.equal(salvaged, true);
		assert.match(text, /could not be parsed/);
		assert.match(text, /busybox_run run_id=R9 lines="1:40"/);
	});

	test("run_id retrieves part of an earlier run instead of executing", onlyOnDarwinArm, () => {
		const agentDir = join(temp, "agent-log");
		seedAgent(agentDir);
		const { result } = runScenario(
			`
			const result = await tools.busybox_run.execute("c1", { run_id: "R9", lines: "2:2" }, undefined, undefined, ctx);
			out({ text: result.content[0].text, isError: result.isError });
		`,
			{ agentDir },
		);
		const { text, isError } = result as { text: string; isError: boolean };
		assert.match(text, /stdout lines=2 shown_bytes=18/);
		assert.match(text, /2 \| FAILED test_a/);
		assert.equal(isError, false);
	});

	test("run refuses both argv and shell, and refuses neither", onlyOnDarwinArm, () => {
		const agentDir = join(temp, "agent-run-args");
		seedAgent(agentDir);
		const { result } = runScenario(
			`
			const both = await tools.busybox_run.execute("c1", { argv: ["true"], shell: "true" }, undefined, undefined, ctx);
			const neither = await tools.busybox_run.execute("c2", {}, undefined, undefined, ctx);
			out({ both: both.content[0].text, neither: neither.content[0].text });
		`,
			{ agentDir },
		);
		const { both, neither } = result as { both: string; neither: string };
		assert.match(both, /not both/);
		assert.match(neither, /needs argv, shell or run_id/);
	});
});

describe("the timeline wrapper on every bash call", () => {
	const onlyOnPosix: { skip?: string } =
		process.platform === "win32" ? { skip: "the wrapper shells out through bash" } : {};

	/** Just a binary that exists: the wrapper only needs the path to be present. */
	function seedBusybox(dir: string): string {
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(binDir, "busybox"), "#!/bin/sh\nexit 0\n");
		answerProbe(binDir);
		return binDir;
	}

	/** Run one bash tool call through the registered hook and return the final command. */
	function wrapOne(agentDir: string, command: string, extra: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) {
		const { result } = runScenario(
			`
			await handlers.session_start[0]({ reason: "startup" }, ctx);
			const event = { toolName: "bash", toolCallId: "c1", input: ${JSON.stringify({ command, ...extra })} };
			const verdict = await handlers.tool_call[0](event, ctx);
			if (verdict?.block) throw new Error("blocked: " + verdict.reason);
			// The hook leaves the command as the model wrote it; the tool wraps it on the way
			// to pi's runner (the stand-in runner answers "ran: <what it was given>").
			const ran = await tools.bash.execute("c1", { ...event.input }, undefined, undefined, ctx);
			out({ command: ran.content[0].text.replace(/^ran: /, ""), hookSaw: event.input.command });
		`,
			// Offline: these scenarios are about the wrapper, and a release check that cannot
			// reach GitHub held each of them for thirty seconds.
			{ agentDir, env: { PATH: "/usr/bin:/bin", PI_OFFLINE: "1", ...env } },
		);
		return (result as { command: string }).command;
	}

	test("a plain command is run through busybox run --timestamps", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-wrap");
		const binDir = seedBusybox(agentDir);
		// A known long runner gets the ten-minute baseline; the takeover rule is asserted on a
		// plain command below.
		const command = wrapOne(agentDir, "ls -la");
		assert.ok(command.startsWith(`unset BUSYBOX_RUN_DIR; '${binDir}/busybox' run --timestamps`), command);
		// The child keeps pi's shell, so [[ ]] and arrays still work.
		// The command shares its first line with the trap that reports how the shell ended.
		assert.match(command, /-- '\/bin\/bash' -c 'trap .* EXIT; ls -la'$/);
		// Flags the build said it has, and nothing that prunes a root every session shares.
		assert.match(command, /run --timestamps --stamp-ns --max-bytes 48000 --pty-split --timeout 120 -W 120 /);
		assert.doesNotMatch(command, /--prune/);
		// Python's buffering switch travels with the command, not with pi's own env.
		assert.match(command, /--env PYTHONUNBUFFERED=1/);
	});

	test("a quote inside the command cannot break out of the wrapper", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-wrap-quote");
		seedBusybox(agentDir);
		const nasty = `echo "it's done" && printf '%s\\n' ok`;
		const command = wrapOne(agentDir, nasty);
		// One wrapper, one shell, and the original text still inside it byte for byte.
		assert.equal(command.match(/busybox' run/g)?.length, 1);
		assert.ok(command.endsWith(` EXIT; echo "it'\\''s done" && printf '\\''%s\\n'\\'' ok'`), command);
	});

	test("no packaged busybox, no wrapper: the command runs as written", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-wrap-none");
		mkdirSync(join(agentDir, "bin"), { recursive: true });
		assert.equal(wrapOne(agentDir, "ls -la"), "ls -la");
	});

	test("PI_MANAGED_TOOLS_WRAP=off and the `command` prefix both opt out", onlyOnPosix, () => {
		const offDir = join(temp, "agent-wrap-off");
		seedBusybox(offDir);
		assert.equal(wrapOne(offDir, "ls -la", {}, { PI_MANAGED_TOOLS_WRAP: "off" }), "ls -la");

		const rawDir = join(temp, "agent-wrap-raw");
		seedBusybox(rawDir);
		// One result, unwrapped, on request — and `command` is no longer such a request.
		assert.equal(wrapOne(rawDir, "jq -r .a f.json # pitime-raw"), "jq -r .a f.json # pitime-raw");
		assert.match(wrapOne(rawDir, "command jq -r .a f.json"), /busybox' run .* -c '.*command jq -r \.a f\.json'$/);
	});

	test("two passes over one event cannot nest two timelines", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-wrap-twice");
		seedBusybox(agentDir);
		const command = wrapOne(
			agentDir,
			"ls -la",
			{},
			{},
		);
		const { result } = runScenario(
			`
			await handlers.session_start[0]({ reason: "startup" }, ctx);
			const event = { toolName: "bash", toolCallId: "c1", input: { command: ${JSON.stringify(command)} } };
			await handlers.tool_call[0](event, ctx);
			const ran = await tools.bash.execute("c1", { ...event.input }, undefined, undefined, ctx);
			out({ command: ran.content[0].text.replace(/^ran: /, "") });
		`,
			{ agentDir, env: { PATH: "/usr/bin:/bin", PI_OFFLINE: "1" } },
		);
		assert.equal((result as { command: string }).command, command);
	});

	test("pi's timeout is taken over one second earlier so the applet cleans up", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-wrap-timeout");
		seedBusybox(agentDir);
		// Under the 60 s blocking-wait limit, so the guard leaves it alone.
		assert.match(wrapOne(agentDir, "sleep 45", { timeout: 30 }), /--timeout 29/);
	});

	test("the session verbosity changes the wrapper, and is reported back", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-wrap-verbosity");
		seedBusybox(agentDir);

		const { result } = runScenario(
			`
			await handlers.session_start[0]({ reason: "startup" }, ctx);
			const call = async (command) => {
				const event = { toolName: "bash", toolCallId: "c", input: { command } };
				await handlers.tool_call[0](event, ctx);
				return (await tools.bash.execute("c", { ...event.input }, undefined, undefined, ctx)).content[0].text;
			};
			const before = await call("ls");
			const verbose = await tools.managed_tools.execute("c1", { action: "verbosity", verbosity: "verbose" }, undefined, undefined, ctx);
			const afterVerbose = await call("ls");
			const brief = await tools.managed_tools.execute("c2", { action: "verbosity", verbosity: "brief" }, undefined, undefined, ctx);
			const afterBrief = await call("ls");
			const bogus = await tools.managed_tools.execute("c3", { action: "verbosity", verbosity: "shouty" }, undefined, undefined, ctx);
			out({ before, verbose: verbose.content[0].text, afterVerbose, brief: brief.content[0].text, afterBrief, bogus: bogus.isError });
		`,
			{ agentDir, env: { PATH: "/usr/bin:/bin", PI_OFFLINE: "1" } },
		);

		const got = result as {
			before: string;
			verbose: string;
			afterVerbose: string;
			brief: string;
			afterBrief: string;
			bogus: boolean;
		};
		assert.match(got.before, /--max-bytes 48000/);
		assert.match(got.verbose, /verbosity: verbose/);
		// Under pi's own 50 KB limit: a bigger view was cut to a headless tail by pi.
		assert.match(got.afterVerbose, /--max-bytes 49000/);
		assert.match(got.brief, /verbosity: brief/);
		assert.match(got.afterBrief, /--brief both/);
		// This build takes the timeline branch first, so the brief mode must not claim it.
		assert.ok(!got.afterBrief.includes("--timestamps"));
		assert.equal(got.bogus, true, "an unknown level is refused, not silently accepted");
	});
});

describe("the bash renderer hides the timeline from the human", () => {
	const onlyOnPosix: { skip?: string } =
		process.platform === "win32" ? { skip: "the wrapper shells out through bash" } : {};

	test("the tool result keeps the timeline; the rendered text does not", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-render");
		mkdirSync(join(agentDir, "bin"), { recursive: true });
		writeFileSync(join(agentDir, "bin", "busybox"), "#!/bin/sh\nexit 0\n");
		answerProbe(join(agentDir, "bin"));

		const { result } = runScenario(
			`
			await handlers.session_start[0]({ reason: "startup" }, ctx);
			const event = { toolName: "bash", toolCallId: "c1", input: { command: "ls" } };
			await handlers.tool_call[0](event, ctx);
			// The tool wraps the model's command on the way to pi's runner.
			const ran = await tools.bash.execute("c1", { command: event.input.command }, undefined, undefined, ctx);
			// What the human sees is the renderer's output, from the same result.
			const theme = { fg: (_color, text) => text, bold: (text) => text, dim: (text) => text };
			const rendered = tools.bash.renderResult(
				{ content: [{ type: "text", text: "run=R1 exit_code=0 timed_out=false cancelled=false duration_ms=5\\ntimeline_lines=2 shown=2 truncated=false\\n--- timeline ---\\n[   0.001000 out] first\\n[   0.002000 err] second\\n" }], details: {} },
				{ isPartial: false },
				theme,
				{},
			);
			out({ hookSaw: event.input.command, modelSees: ran.content[0].text, humanSees: rendered.text });
		`,
			{ agentDir, env: { PATH: "/usr/bin:/bin", PI_OFFLINE: "1" } },
		);

		const got = result as { hookSaw: string; modelSees: string; humanSees: string };
		// Model side: the command went through the wrapper, so the offsets are in the result.
		// The hook — and so any other extension's — saw the command as the model wrote it.
		assert.equal(got.hookSaw, "ls");
		assert.match(got.modelSees, /busybox' run --timestamps/);
		// Human side: the command's own lines, with no wrapper decoration at all.
		assert.equal(got.humanSees, "first\nsecond");
		assert.ok(!got.humanSees.includes("run=R1"));
		assert.ok(!got.humanSees.includes("timeline_lines"));
		assert.ok(!/\[\s*0\.\d+ (out|err)\]/.test(got.humanSees));
	});

	test("pi's truncated-output path is still pointed at, in dim text", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-render-trunc");
		mkdirSync(join(agentDir, "bin"), { recursive: true });
		writeFileSync(join(agentDir, "bin", "busybox"), "#!/bin/sh\nexit 0\n");
		chmodSync(join(agentDir, "bin", "busybox"), 0o755);

		const { result } = runScenario(
			`
			const theme = { fg: (_color, text) => text, bold: (text) => text, dim: (text) => text };
			const rendered = tools.bash.renderResult(
				{ content: [{ type: "text", text: "[   0.001000 out] tail line\\n" }], details: { fullOutputPath: "/tmp/full.txt" } },
				{ isPartial: false },
				theme,
				{},
			);
			out({ text: rendered.text });
		`,
			{ agentDir },
		);
		const got = result as { text: string };
		assert.equal(got.text, "tail line\n(full output: /tmp/full.txt)");
	});
});

describe("headless mode, toggles, doctor, hook telemetry, and structured details", () => {
	const onlyOnPosix: { skip?: string } =
		process.platform === "win32" ? { skip: "the wrapper shells out through bash" } : {};

	test("headless sessions emit a compact environment section and honor toggle/doctor actions", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-headless");
		mkdirSync(join(agentDir, "bin"), { recursive: true });
		writeFileSync(join(agentDir, "bin", "busybox"), "#!/bin/sh\nexit 0\n");
		answerProbe(join(agentDir, "bin"));

		const { result } = runScenario(
			`
			await handlers.session_start[0]({ reason: "startup" }, ctx);
			const interactivePrompt = { systemPromptOptions: { promptGuidelines: [], sections: {} } };
			handlers.before_agent_start[0](interactivePrompt);
			const interactiveEnv = interactivePrompt.systemPromptOptions.sections.managed_tools_environment;

			const headlessCtx = { ...ctx, hasUI: false };
			await handlers.session_start[0]({ reason: "startup" }, headlessCtx);
			const headlessPrompt = { systemPromptOptions: { promptGuidelines: [], sections: {} } };
			handlers.before_agent_start[0](headlessPrompt);
			const headlessEnv = headlessPrompt.systemPromptOptions.sections.managed_tools_environment;

			const offRes = await tools.managed_tools.execute("t1", { action: "off" }, undefined, undefined, ctx);
			const afterOff = await tools.bash.execute("c1", { command: "echo hi" }, undefined, undefined, ctx);
			const guardOff = handlers.tool_call[0]({ toolName: "bash", toolCallId: "c2", input: { command: "cmd 2>&1" } }, ctx);
			const onRes = await tools.managed_tools.execute("t2", { action: "on" }, undefined, undefined, ctx);
			const guardOn = handlers.tool_call[0]({ toolName: "bash", toolCallId: "c3", input: { command: "cmd 2>&1" } }, ctx);
			const docRes = await tools.managed_tools.execute("t3", { action: "doctor" }, undefined, undefined, ctx);

			out({
				interactiveLen: interactiveEnv.length,
				headlessLen: headlessEnv.length,
				headlessEnv,
				offText: offRes.content[0].text,
				afterOff: afterOff.content[0].text,
				guardOffBlocked: Boolean(guardOff?.block),
				onText: onRes.content[0].text,
				guardOnBlocked: Boolean(guardOn?.block),
				docText: docRes.content[0].text,
			});
		`,
			{ agentDir, env: { PATH: "/usr/bin:/bin", PI_OFFLINE: "1" } },
		);

		const got = result as {
			interactiveLen: number;
			headlessLen: number;
			headlessEnv: string;
			offText: string;
			afterOff: string;
			guardOffBlocked: boolean;
			onText: string;
			guardOnBlocked: boolean;
			docText: string;
		};
		assert.ok(got.headlessLen < got.interactiveLen * 0.7, `headless (${got.headlessLen}) should be much shorter than interactive (${got.interactiveLen})`);
		assert.match(got.headlessEnv, /busybox run --timestamps/);
		assert.match(got.offText, /OFF/);
		assert.equal(got.afterOff, "ran: echo hi", "wrapping stops immediately on /managed-tools off");
		assert.equal(got.guardOffBlocked, false, "guard pauses immediately on /managed-tools off");
		assert.match(got.onText, /ON/);
		assert.equal(got.guardOnBlocked, true, "guard resumes on /managed-tools on");
		assert.match(got.docText, /pi-managed-tools doctor/);
		assert.match(got.docText, /PATH precedence:/);
		assert.match(got.docText, /recent hook errors:/);
	});

	test("tool_result marks wrapperBroken in details and emits a one-time brief tip on 40KB+ truncation", onlyOnPosix, () => {
		const agentDir = join(temp, "agent-details");
		mkdirSync(join(agentDir, "bin"), { recursive: true });
		writeFileSync(join(agentDir, "bin", "busybox"), "#!/bin/sh\nexit 0\n");
		answerProbe(join(agentDir, "bin"));

		const { result } = runScenario(
			`
			await handlers.session_start[0]({ reason: "startup" }, ctx);
			const brokenRes = await handlers.tool_result[0]({
				toolName: "bash",
				input: { command: "'/x/busybox' run --timestamps -- /bin/bash -c 'ls'" },
				content: [{ type: "text", text: "Killed: 9" }],
				details: {},
				isError: true,
			}, ctx);

			const bigBody = "run=R42 exit_code=0 timed_out=false cancelled=false duration_ms=50\\ntimeline_lines=500 shown=200 truncated=true\\n--- timeline ---\\n" + ("[0.010000000 out] " + "x".repeat(200) + "\\n").repeat(210);
			const trunc1 = await handlers.tool_result[0]({
				toolName: "bash",
				input: { command: "seq 1 500" },
				content: [{ type: "text", text: bigBody }],
				details: {},
				isError: false,
			}, ctx);
			const trunc2 = await handlers.tool_result[0]({
				toolName: "bash",
				input: { command: "seq 1 500" },
				content: [{ type: "text", text: bigBody }],
				details: {},
				isError: false,
			}, ctx);

			out({
				wrapperBroken: brokenRes?.details?.wrapperBroken,
				trunc1Text: trunc1?.content?.map((c) => c.text).join("\\n") ?? "",
				trunc2Text: trunc2?.content?.map((c) => c.text).join("\\n") ?? "",
			});
		`,
			{ agentDir, env: { PATH: "/usr/bin:/bin", PI_OFFLINE: "1" } },
		);

		const got = result as { wrapperBroken?: boolean; trunc1Text: string; trunc2Text: string };
		assert.equal(got.wrapperBroken, true);
		assert.match(got.trunc1Text, /brief -s -t 15/);
		assert.doesNotMatch(got.trunc2Text, /brief -s -t 15/, "brief tip fires at most once per session");
	});

	test("hook-errors.jsonl persists entries with rotation and toggle files round-trip", async () => {
		const { appendHookError, readRecentHookErrors, HOOK_ERRORS_MAX_BYTES, readToggleFile, writeToggleFile } = await import("../src/extension.ts");
		const dir = join(temp, "telemetry-test");
		mkdirSync(dir, { recursive: true });
		appendHookError(dir, { at: "2026-12-05T00:00:00Z", hook: "tool_call", error: "boom 1" });
		appendHookError(dir, { at: "2026-12-05T00:01:00Z", hook: "tool_result", error: "boom 2" });
		const recent = readRecentHookErrors(dir, 5);
		assert.equal(recent.length, 2);
		assert.equal(recent[1]?.error, "boom 2");
		// Fill past 128 KB and verify rotation keeps the file bounded and readable.
		const big = "x".repeat(4000);
		for (let i = 0; i < 40; i++) {
			appendHookError(dir, { at: `2026-12-05T00:${String(i).padStart(2, "0")}:00Z`, hook: "tool_call", error: `${i}:${big}` });
		}
		const after = readRecentHookErrors(dir, 3);
		assert.equal(after.length, 3);
		assert.ok(after[2]?.error.startsWith("39:"));
		const { statSync } = await import("node:fs");
		assert.ok(statSync(join(dir, ".hook-errors.jsonl")).size <= HOOK_ERRORS_MAX_BYTES + 8192);

		const togglePath = join(dir, ".pi", "managed-tools.json");
		assert.equal(readToggleFile(togglePath), undefined);
		writeToggleFile(togglePath, false);
		assert.equal(readToggleFile(togglePath), false);
		writeToggleFile(togglePath, true);
		assert.equal(readToggleFile(togglePath), true);
	});
});
