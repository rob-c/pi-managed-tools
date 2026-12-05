/*
 * pi-managed-tools — keep a set of developer binaries at their latest upstream release.
 * Copyright (C) 2026 Robert Currie
 *
 * This program is free software; you can redistribute it and/or modify it under
 * the terms of the GNU General Public License as published by the Free Software
 * Foundation; version 2 of the License only.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY
 * WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
 * PARTICULAR PURPOSE. See the GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along with this
 * program; if not, see <https://www.gnu.org/licenses/old-licenses/gpl-2.0.html>.
 */
/**
 * `pi-managed-tools` - keep pi's managed binaries, and a few PATH-only extras,
 * at the latest upstream release.
 *
 * Why this exists: pi's own tools manager downloads fd and ripgrep the first
 * time `find`/`grep` need them and then never looks again, so a machine keeps
 * whatever release it happened to fetch. This extension updates that copy in
 * the directory pi already searches first (`<agent dir>/bin`), so the built-in
 * `find` and `grep` tools - and every `bash` command, because pi prepends that
 * directory to PATH - use the newer binaries without any other change.
 *
 * Tools with an empty `consumedBy` are not used by any pi built-in: they are
 * installed for `bash` only, and are reported that way rather than implied to
 * be part of pi's own tool surface.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type BashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	VERSION,
	createLocalBashOperations,
	getAgentDir,
	isBashToolResult,
	isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type LogPayload, type PeekPayload, formatLog, formatPeek, formatReplace, formatRun, runApplet, runAppletJson, sweepRunArtifacts, sweepStaleTempDirs } from "./agentops.ts";
import { busyboxAvailable, busyboxBinaryPath, registerAgentTools } from "./agenttools.ts";
import { registerTimelineBash } from "./bashtool.ts";
import { type BuildProbe, DEFAULT_STAMP, exampleStamp, probeBuild } from "./build.ts";
import { ageOutMessages, type ContextMessage, swapUserBash, type UserView } from "./context.ts";
import { registerJobTool, stopAllJobs } from "./jobs.ts";
import {
	blockReason,
	brokenWrapperNote,
	detectBlockingWait,
	detectEndless,
	endlessReason,
	guardEnabled,
	guardVerdict,
	type RunFacts,
	missingCommandNotes,
	resultNotes,
	toolCommandReason,
	toolCommandVerdict,
	waitReason,
	waitVerdict,
} from "./guard.ts";
import {
	APPLET_DIRNAME,
	compareVersions,
	ensurePathOrder,
	errorMessage,
	findToolId,
	inspectTools,
	MANAGED_TOOL_IDS,
	MANAGED_TOOLS,
	managedBinaryNames,
	readAppletPolicy,
	readSettings,
	readState,
	type Report,
	rewriteToolPaths,
	shouldCheck,
	syncBusyboxApplets,
	type ToolId,
	type ToolReport,
	updateTools,
} from "./tools.ts";
import { ledgerCount, ledgerLines, noteLedger, resetLedger } from "./ledger.ts";
import { compactStamps, minimalStamps, outcomeNotice, parseDurationMs, parseHeader, parseTimeline, summarizeTiming, truncationHint } from "./timing.ts";
import { interactiveExec, type LiveTarget } from "./userstdin.ts";
import {
	CWD_FILE,
	applySettings,
	describeVerbosity,
	isExternalWorkCommand,
	isWrapped,
	longCommandSeconds,
	PERL_PRELUDE,
	PERL_PRELUDE_NAME,
	PIPESTATUS_FILE,
	PTY_MODES,
	readPtyMode,
	readSwitch,
	RUN_MIN_AGE_MS,
	RUN_RETENTION,
	idleSecondsFor,
	STDBUF_LIBS,
	wantsRaw,
	readHeadlessVerbosity,
	readStdinTimeout,
	readUserStdinEnabled,
	readUserWrapEnabled,
	readWrapSettings,
	RUBY_PRELUDE,
	RUBY_PRELUDE_NAME,
	type PtyMode,
	type Verbosity,
	VERBOSITIES,
	wrapCommand,
} from "./wrap.ts";

/** Same location pi's `getBinDir()` resolves, including $PI_CODING_AGENT_DIR. */
const BIN_DIR = join(getAgentDir(), "bin");
/**
 * BusyBox applet symlinks, one PATH entry after the bin directory.
 *
 * Not inside the bin directory: PATH order is the only thing that decides which build
 * a bare name runs, and two names in one directory have no order. The dedicated static
 * build wins because its directory is listed first.
 */
const APPLET_DIR = join(getAgentDir(), APPLET_DIRNAME);
const STATUS_KEY = "pi-managed-tools";
const USER_AGENT = `@rob-c/pi-managed-tools/0.28.0 (pi ${VERSION})`;
const TOOL_LIST = MANAGED_TOOL_IDS.map((id) => MANAGED_TOOLS[id].name).join(", ");

/**
 * Environment rules stated in every turn rather than only when a skill loads.
 *
 * A skill's body reaches the model only once it decides the skill is relevant, which
 * it does not do for one-liners; these were measured to fire inconsistently from skill
 * text alone.
 */
function envGuidelines(): string[] {
	// The example is cut from a line this build really printed (the session-start probe),
	// so the prompt cannot quote a shape the results do not have.
	const shape = build?.stamp ?? DEFAULT_STAMP;
	const ditto = compactStampsEnabled()
		? ' A line at the same offset as the one above carries "[= out]", and output that arrives in one burst is dated once ("[0.012s]") with stderr marked "err| " — fewer bytes, same facts.'
		: "";
	return [
		"Invoke the packaged binaries by bare name (rg, fd, bat, jq, scc, busybox); never an absolute path such as /usr/bin/jq or /opt/homebrew/bin/gh.",
		"Use busybox sh -c '...' only for short, portable shell loops/pipelines without heredocs; run heredocs (<<'EOF'), python3/node scripts, quote-heavy commands, arrays, ${v^^}, or mapfile directly in plain bash.",
		`Every bash call comes back as a timeline: "${exampleStamp(shape, "out")}" or "${exampleStamp(shape, "err", true)}" per line (seconds since the command started), so ordering is real.${ditto}`,
		"Each bash call starts fresh in the session's cwd: `cd` does not persist between calls — `cd` within the call, or use absolute paths.",
		"A command's stdin is empty here: a read returns end-of-file at once, so a prompt (`[y/N]`, a password) takes its default or fails instead of waiting — nobody can answer it. Give the answer in the command: `printf 'y\\n' | cmd`, `cmd < file`, a `<<'EOF'` heredoc, a `--yes` flag, or busybox_run's `stdin`.",
		"Nobody can press a key or Ctrl-C either: a pager, an editor, `tail -f`, `watch`, `gh run watch` or a foreground server never ends here and is refused before it runs. Start anything that must keep running (or long external builds/CI watches) with busybox_job, and avoid piping long commands into `| tail` or `| sort` which hides live output from the 120s silence watchdog.",
	];
}
const GUIDELINE_MARK = "busybox sh -c";

/** `PI_MANAGED_TOOLS_COMPACT_STAMPS=off` prints the full offset on every line again. */
function compactStampsEnabled(): boolean {
	return readSwitch(process.env.PI_MANAGED_TOOLS_COMPACT_STAMPS, true);
}

function compactHeaderEnabled(): boolean {
	return readSwitch(process.env.PI_MANAGED_TOOLS_COMPACT_HEADER, isHeadless);
}

/** `PI_MANAGED_TOOLS_AGE_OUT=off` keeps every old result's offsets after a compaction. */
function ageOutEnabled(): boolean {
	return readSwitch(process.env.PI_MANAGED_TOOLS_AGE_OUT, true);
}

/**
 * The deadline this session grew to after a deadline kill.
 *
 * Measured over 24 h: 53 calls were killed at the default 120 s and they were real work
 * (`timeout 1800 … -m pytest`, `git stash push`, an append to a test file). A kill now
 * doubles what was needed, capped at ten minutes, and the notice says so — the default
 * stops hangs; it should not cut the same suite every time.
 */
let escalatedDeadline = 0;

/**
 * The wrapper is turned off for the rest of the session after it fails twice in a row.
 *
 * A busybox that cannot execute (replaced under the session, unsigned on macOS) makes every
 * wrapped call return `Killed: 9` and nothing else. Failing every command is worse than
 * losing the timeline, so the third call runs unwrapped and the note says why.
 */
let wrapperFailureStreak = 0;
let wrapperTripped = false;

/**
 * The plugin's own sources, as they were when this session loaded.
 *
 * A long session keeps the code it started with: a fix committed at hour three is invisible
 * at hour six, and the symptom is "the guard didn't fire" rather than "the guard isn't
 * loaded". Stamping the sources at load and comparing them occasionally turns that into one
 * line the model and the human can act on (`/reload`).
 */
let sourceStamp: string | undefined;
let stalenessCheckedAt = 0;

function currentSourceStamp(): string | undefined {
	try {
		const dir = dirname(fileURLToPath(import.meta.url));
		const files = readdirSync(dir).filter((name: string) => name.endsWith(".ts")).sort();
		return files.map((name) => `${name}:${statSync(join(dir, name)).mtimeMs}`).join(",");
	} catch {
		return undefined;
	}
}

/** True once the sources changed under a running session; checked at most every 20 calls. */
function sourceChanged(force = false): boolean {
	if (!sourceStamp) {
		sourceStamp = currentSourceStamp();
		return false;
	}
	const now = Date.now();
	if (!force && now - stalenessCheckedAt < 20_000) return false;
	stalenessCheckedAt = now;
	const fresh = currentSourceStamp();
	return fresh !== undefined && fresh !== sourceStamp;
}

/** Absolute host paths replaced in this process, reported by /managed-tools status. */
let rewrittenPaths = 0;
/** Applet names currently linked, so a rewrite of `/usr/bin/xxd` knows it is ours. */
let appletNames: string[] = [];
/** What the last applet sync did, for /managed-tools status. */
let appletSummary: string | undefined;
/** Commands wrapped this session, shown by status. */
let wrappedCommands = 0;

/**
 * Session verbosity, set by `/managed-tools verbosity` or the `managed_tools` tool.
 *
 * It overrides PI_MANAGED_TOOLS_VERBOSITY for this session only: pi runs one process
 * per session, so the next session starts from the environment again.
 */
let verbosityOverride: Verbosity | undefined;
/** Session override for the terminal mode, from `/managed-tools pty`. */
let ptyOverride: PtyMode | undefined;
/** Session override for wrapping and guards, from `/managed-tools off|on|toggle`. */
let enabledOverride: boolean | undefined;
/** True when pi runs without an interactive UI (`--mode json`, `-p`, headless subagents). */
let isHeadless = false;
/** Working directory of the active session, used for per-repo toggle lookups. */
let sessionCwd: string | undefined;
/** Timestamp of the last opportunistic stale-temp-dir sweep (throttled to once per 24 h). */
let lastTempSweepAt = 0;

export const HOOK_ERRORS_FILE = ".hook-errors.jsonl";
export const HOOK_ERRORS_MAX_BYTES = 128 * 1024;
export const TOGGLE_FILE = ".pi-managed-tools-toggle.json";
export const REPO_TOGGLE_REL = join(".pi", "managed-tools.json");

export interface HookErrorEntry {
	at: string;
	hook: string;
	error: string;
}

/** Persist a caught hook exception to `<binDir>/.hook-errors.jsonl` with 128 KB rotation. */
export function appendHookError(binDir: string, entry: HookErrorEntry): void {
	try {
		mkdirSync(binDir, { recursive: true });
		const logPath = join(binDir, HOOK_ERRORS_FILE);
		const line = `${JSON.stringify(entry)}\n`;
		if (existsSync(logPath) && statSync(logPath).size >= HOOK_ERRORS_MAX_BYTES) {
			const existing = readFileSync(logPath, "utf8");
			const half = existing.slice(Math.floor(existing.length / 2));
			const nl = half.indexOf("\n");
			writeFileSync(logPath, (nl >= 0 ? half.slice(nl + 1) : "") + line, "utf8");
		} else {
			appendFileSync(logPath, line, "utf8");
		}
	} catch {
		// Telemetry must never break a live session.
	}
}

/** Read the last `limit` persisted hook errors, newest last. */
export function readRecentHookErrors(binDir: string, limit = 10): HookErrorEntry[] {
	try {
		const logPath = join(binDir, HOOK_ERRORS_FILE);
		if (!existsSync(logPath)) return [];
		const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
		const entries: HookErrorEntry[] = [];
		for (const line of lines.slice(-limit)) {
			try {
				const parsed = JSON.parse(line) as Partial<HookErrorEntry>;
				if (typeof parsed.hook === "string" && typeof parsed.error === "string") {
					entries.push({ at: String(parsed.at ?? ""), hook: parsed.hook, error: parsed.error });
				}
			} catch {
				// Skip malformed lines.
			}
		}
		return entries;
	} catch {
		return [];
	}
}

/** Read `{ enabled: boolean }` from a global or per-repo toggle file, or undefined when absent. */
export function readToggleFile(filePath: string): boolean | undefined {
	try {
		if (!existsSync(filePath)) return undefined;
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { enabled?: unknown };
		return typeof parsed.enabled === "boolean" ? parsed.enabled : undefined;
	} catch {
		return undefined;
	}
}

/** Write `{ enabled: boolean }` to a global or per-repo toggle file, creating parent dirs. */
export function writeToggleFile(filePath: string, enabled: boolean): void {
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, `${JSON.stringify({ enabled }, null, 2)}\n`, "utf8");
}

function configuredToggle(cwd?: string): boolean | undefined {
	if (cwd) {
		const repo = readToggleFile(join(cwd, REPO_TOGGLE_REL));
		if (repo !== undefined) return repo;
	}
	return readToggleFile(join(BIN_DIR, TOGGLE_FILE));
}

function effectiveWrapSettings() {
	const headlessVerbosity = isHeadless ? readHeadlessVerbosity(process.env, build?.timelineBrief === true) : undefined;
	const wrap = readWrapSettings(process.env, verbosityOverride ?? headlessVerbosity);
	if (ptyOverride) wrap.pty = ptyOverride;
	if (enabledOverride !== undefined) {
		wrap.enabled = enabledOverride;
	} else if ((process.env.PI_MANAGED_TOOLS_WRAP ?? "").trim() === "") {
		const saved = configuredToggle(sessionCwd);
		if (saved !== undefined) wrap.enabled = saved;
	}
	return wrap;
}

function effectiveGuardEnabled(): boolean {
	if (enabledOverride === false) return false;
	if ((process.env.PI_MANAGED_TOOLS_GUARD ?? "").trim() === "") {
		const saved = configuredToggle(sessionCwd);
		if (saved === false) return false;
	}
	return guardEnabled();
}

function hasMissingManagedBinary(binDir: string): boolean {
	const ext = process.platform === "win32" ? ".exe" : "";
	for (const id of MANAGED_TOOL_IDS) {
		if (!existsSync(join(binDir, MANAGED_TOOLS[id].binaryName + ext))) return true;
	}
	return false;
}
/**
 * What the installed binary said about itself when it was run at session start; undefined
 * until then (and in tests that never start a session), in which case the wrapper acts as
 * it did before there was a probe.
 */
let build: BuildProbe | undefined;
/** Result notes already given in full this session; a repeat comes back in a few words. */
const seenNotes = new Set<string>();
/** Timelines of the human's `!` commands, kept so the model can be sent them. */
const userViews: UserView[] = [];
/** Where `busybox run` keeps its captures: one root for every session on the machine. */
const RUN_ROOT = join(process.env.TMPDIR ?? tmpdir(), "busybox-run");
/** The custom session entry that carries this session's `/managed-tools` switches. */
const STATE_ENTRY = "managed-tools-state";

const ENV_SECTION_KEY = "managed_tools_environment";
/** Models worth naming in the environment line, in the order they are used. */
const ENV_HIGHLIGHTS: ToolId[] = ["rg", "jq", "bat", "scc", "busybox"];

let cachedEnvSection: string | undefined;

/**
 * The shell pi would have run the command in, so the wrapped child keeps it.
 *
 * pi's own `getShellConfig()` prefers /bin/bash on Unix and falls back to bash on PATH;
 * a wrapper that substituted `sh` would break `[[ ]]`, arrays and `$'...'` in commands
 * that work today.
 */
function piShell(): string {
	for (const candidate of ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"]) {
		if (existsSync(candidate)) return candidate;
	}
	return "/bin/sh";
}

/**
 * Write the Ruby prelude that turns off `$stdout.sync` buffering.
 *
 * Written next to the bin directory and required through RUBYOPT, which every ruby
 * process inherits. It is only referenced when the write succeeded: a RUBYOPT pointing
 * at a missing file would break every ruby command in the session.
 */
/**
 * Make `rg` behave as it does on a pipe, even though the pty makes it believe otherwise.
 *
 * A pty is what makes the timeline honest (line buffering), and it also flips every
 * `isatty()` check: `rg` then prints line numbers and file headings, so the same command
 * returns different text than it would with a pipe — a format change a model parsing the
 * output does not expect. ripgrep reads its defaults from `RIPGREP_CONFIG_PATH`, so the
 * package writes a config with `--no-line-number --no-heading` and points every wrapped
 * command at it. A config the user already set is left alone: their ripgrep, their rules.
 */
const RG_CONFIG_NAME = ".rg-pipe.config";
export const RG_CONFIG_BODY = "--no-line-number\n--no-heading\n";

function withRgConfig(extra: Array<[string, string]> | undefined): Array<[string, string]> | undefined {
	const config = ensureRgConfig();
	if (!config) return extra;
	return [...(extra ?? []).filter(([name]) => name !== "RIPGREP_CONFIG_PATH"), ["RIPGREP_CONFIG_PATH", config]];
}

/** Computed once per process: this used to write the file on every bash call. */
let rgConfigPath: string | undefined | null = null;

function ensureRgConfig(): string | undefined {
	// `null` means "not computed yet"; `undefined` means "not available, stop asking".
	if (rgConfigPath !== null) return rgConfigPath ?? undefined;
	if ((process.env.RIPGREP_CONFIG_PATH ?? "").trim()) {
		rgConfigPath = undefined;
		return undefined;
	}
	const path = join(getAgentDir(), RG_CONFIG_NAME);
	try {
		writeFileSync(path, RG_CONFIG_BODY);
		rgConfigPath = path;
		return path;
	} catch {
		rgConfigPath = undefined;
		return undefined;
	}
}

function ensureRubyPrelude(): string | undefined {
	const path = join(getAgentDir(), RUBY_PRELUDE_NAME);
	// RUBYOPT is split on whitespace: a path with a space in it would be read as two
	// options, and every ruby command in the session would fail to start.
	if (/\s/.test(path)) return undefined;
	try {
		if (!existsSync(path)) writeFileSync(path, RUBY_PRELUDE);
		return existsSync(path) ? path : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Replace a bash command with `busybox run --timestamps ...`.
 *
 * Returns undefined when the command must run as written: the wrapper is off, the
 * binary is missing, the command is already wrapped, or the caller asked for
 * byte-exact output with the `command` prefix.
 */
/** The Perl prelude, written like the Ruby one and only named when it is on disk. */
function ensurePerlPrelude(): string | undefined {
	const dir = getAgentDir();
	// PERL5OPT is split on whitespace: a folder with a space in it cannot be named there.
	if (/\s/.test(dir)) return undefined;
	const path = join(dir, PERL_PRELUDE_NAME);
	try {
		if (!existsSync(path)) writeFileSync(path, PERL_PRELUDE);
		return existsSync(path) ? dir : undefined;
	} catch {
		return undefined;
	}
}

let cachedStdbufLib: string | null | undefined;
/** `stdbuf`'s preload library, looked for once; only used when the person asked for it. */
function findStdbufLib(): string | undefined {
	if (cachedStdbufLib === undefined) cachedStdbufLib = STDBUF_LIBS.find((path) => existsSync(path)) ?? null;
	return cachedStdbufLib ?? undefined;
}

/** What switches output buffering off for a wrapped command: the preludes on disk, and the preload if asked for. */
function streamOptions(wrap: ReturnType<typeof readWrapSettings>): {
	unbuffer: boolean;
	rubyPrelude?: string;
	perlPrelude?: string;
	stdbufLib?: string;
} {
	if (!wrap.unbuffer) return { unbuffer: false };
	return {
		unbuffer: true,
		rubyPrelude: ensureRubyPrelude(),
		perlPrelude: ensurePerlPrelude(),
		stdbufLib: wrap.preload ? findStdbufLib() : undefined,
	};
}

function wrapBashCommand(command: string, timeoutSeconds: unknown, livePrelude?: string, readyFile?: string): string | undefined {
	const wrap = effectiveWrapSettings();
	if (!wrap.enabled) return undefined;
	if (wrapperTripped) return undefined;
	if (!busyboxAvailable(BIN_DIR)) return undefined;
	// The binary failed its own self-test: running commands as written beats failing them all.
	if (build && !build.ok) return undefined;
	// A terminal was wanted and refused when the session started: plain pipes from then on.
	if (build && !build.pty && wrap.pty !== "off") wrap.pty = "off";
	// A caller's deadline wins and is taken over one second earlier, so the applet owns it
	// and still prints the timeline. With no caller deadline the configured default applies
	// (120s unless PI_MANAGED_TOOLS_TIMEOUT says otherwise), which is what stops a hang from
	// costing the model minutes of silence.
	const asked = typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? timeoutSeconds : undefined;
	// Never 0: `run --timeout 0` fires at once (measured: `timeout: 1` ended an `echo` at 2 ms
	// with a TIMEOUT notice and no output).
	// With no caller deadline: a known long runner starts at ten minutes, then whatever this
	// session escalated to after a deadline kill, then the configured default.
	const longRunner = longCommandSeconds(command);
	const fallback = wrap.timeoutSeconds > 0 ? Math.max(longRunner ?? 0, escalatedDeadline, wrap.timeoutSeconds) : longRunner;
	const budget = asked ? Math.max(1, Math.ceil(asked - 1)) : fallback && fallback > 0 ? fallback : undefined;
	const wrapped = wrapCommand(command, {
		busybox: busyboxBinaryPath(BIN_DIR),
		shell: piShell(),
		verbosity: wrap.verbosity,
		pty: wrap.pty,
		extraEnv: withRgConfig(wrap.extraEnv),
		...streamOptions(wrap),
		timeoutSeconds: budget,
		// The silence watchdog rides with any deadline: idle=true is the hang signature.
		// Only for a build that has it (asked at session start; assumed before that).
		// Armed only where it cannot kill a command that is working (see `idleSecondsFor`).
		idleSeconds:
			budget !== undefined && build?.idleTimeout !== false
				? idleSecondsFor({
						idleSeconds: wrap.idleSeconds,
						askedSeconds: asked,
						isCpuAware: build?.idleCpu === true,
						// A wait that slipped past the guard (declared, or backgrounded oddly)
						// is still a wait: silence from it proves nothing, so stay armed.
						looksLikeWait: detectBlockingWait(command) !== undefined,
						// External daemons / remote waits use 0 local CPU; let the deadline govern.
						isExternalWork: isExternalWorkCommand(command),
					})
				: undefined,
		stampNs: build ? build.stampNs : true,
		compactHeader: build?.compactHeader === true && compactHeaderEnabled(),
		reportShell: true,
		livePrelude,
		readyFile,
		timelineBrief: build?.timelineBrief === true,
		...(build?.runReady ? { pruneKeep: RUN_RETENTION, pruneAgeSeconds: Math.floor(RUN_MIN_AGE_MS / 1000) } : {}),
	});
	if (wrapped) {
		wrappedCommands++;
		// A long session runs hundreds of commands; sweeping only at startup would let
		// the artifact root grow for as long as the session lives.
		if (wrappedCommands % 25 === 0) sweepRuns();
	}
	return wrapped;
}

/**
 * Remove old captures: beyond the newest RUN_RETENTION, and only once they are hours old.
 *
 * The root is shared by every pi session on the machine (and anything else that uses the
 * same binary), so "keep the newest 20" let one session delete the capture another had
 * just been told to read.
 */
function sweepRuns(): void {
	sweepRunArtifacts({ root: RUN_ROOT, keep: RUN_RETENTION, minAgeMs: RUN_MIN_AGE_MS });
}

/** What the guest shell left in its run folder about how it ended, if anything. */
function readRunFacts(runId: string, cwdStart: string | undefined): RunFacts {
	const facts: RunFacts = {};
	const read = (name: string) => {
		try {
			return readFileSync(join(RUN_ROOT, runId, name), "utf-8").trim();
		} catch {
			return undefined;
		}
	};
	const statuses = read(PIPESTATUS_FILE);
	if (statuses && /^\d+(?: \d+)*$/.test(statuses)) facts.pipestatus = statuses.split(" ").map(Number);
	const final = read(CWD_FILE);
	if (final && cwdStart) {
		facts.cwdFinal = final;
		try {
			// The guest wrote `pwd -P`; compare like with like.
			facts.cwdStart = realpathSync(cwdStart);
		} catch {
			facts.cwdStart = cwdStart;
		}
	}
	return facts;
}

/** The first bytes of a file: enough for the two header lines `run` prints. */
function readHead(path: string, bytes = 512): string {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buffer = Buffer.alloc(bytes);
		return buffer.subarray(0, readSync(fd, buffer, 0, bytes, 0)).toString("utf-8");
	} catch {
		return "";
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** How many stderr lines a run captured in all, from `log --summary`; undefined when it cannot be asked. */
async function stderrLineCount(runId: string, signal?: AbortSignal): Promise<number | undefined> {
	if (build && !build.logQuery) return undefined;
	const result = await runApplet({ binDir: BIN_DIR, applet: "log", args: [runId, "--summary"], timeoutMs: 5_000, signal });
	const match = / stderr=(\d+)\b/.exec(result.stdout);
	return match ? Number(match[1]) : undefined;
}

/**
 * Point every `bash` call's PATH at what this package installs, in order.
 *
 * pi's `getShellEnv()` prepends the bin directory only when it is *absent*, so a second
 * directory cannot be added through it, and a shell rc that appended
 * `$HOME/.pi/agent/bin` leaves host binaries winning. Rewriting this process's PATH is
 * the hook that reaches every spawn: `getShellEnv()` re-reads it on each call and then
 * leaves an order it already contains alone.
 */
function integrateBusybox(): void {
	const previous = appletNames.length;
	const sync = syncBusyboxApplets({ binDir: BIN_DIR, appletDir: APPLET_DIR, policy: readAppletPolicy() });
	appletNames = sync.linked;
	// The prompt section quotes the applet directory, so a change invalidates it.
	if (sync.linked.length !== previous) cachedEnvSection = undefined;
	const first = sync.linked.length > 0 ? [BIN_DIR, APPLET_DIR] : [BIN_DIR];
	const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	process.env[pathKey] = ensurePathOrder(process.env[pathKey] ?? "", first);
	appletSummary = sync.linked.length
		? `${sync.linked.length} applet names linked in ${APPLET_DIR} (policy ${sync.policy})`
		: `no applet names linked - ${sync.error ?? "unknown reason"}`;
}

/** Whether a finished update changed a binary on disk, so the applet links need rebuilding. */
function installedSomething(report: Report): boolean {
	return report.tools.some(
		(tool) => tool.action === "installed" || tool.action === "updated" || tool.action === "reinstalled",
	);
}

/**
 * The installed build's own identity, straight from `busybox --caps`.
 *
 * The state file records the release tag a binary came from; a build installed by hand
 * (or a development build ahead of the release) reports something else, and only the
 * binary can say which applets and features it actually carries.
 */
async function capsLine(): Promise<string | undefined> {
	const result = await runAppletJson<{ version?: string; count?: number; features?: string[] }>({
		binDir: BIN_DIR,
		applet: "--caps",
		args: ["--format", "json"],
		timeoutMs: 10_000,
	});
	if (!result.json?.version) return undefined;
	const features = (result.json.features ?? []).join(",");
	return `busybox build: ${result.json.version}, ${result.json.count ?? "?"} applets${features ? `, features: ${features}` : ""}`;
}

/** The caps line with its leading newline, or nothing when the build cannot be asked. */
async function capsSuffix(): Promise<string> {
	const caps = await capsLine();
	return caps ? `\n${caps}` : "";
}

/** One line for status output: what the applet directory currently resolves. */
function appletLine(): string {
	return `busybox applets: ${appletSummary ?? "not synced yet"}`;
}

/** One line for status output: how bash commands are being wrapped right now. */
function wrapLine(): string {
	const wrap = effectiveWrapSettings();
	if (!wrap.enabled) return "bash wrapper: off";
	if (wrapperTripped) return "bash wrapper: OFF for this session — it failed twice in a row (see the note on that result); /managed-tools reinstall fixes a damaged busybox";
	if (!busyboxAvailable(BIN_DIR)) return "bash wrapper: on, but busybox is not installed";
	if (build && !build.ok) {
		return `bash wrapper: NOT wrapping — the installed busybox failed its self-test (${build.reason ?? "no reason given"}); bash runs unwrapped until it is updated or reinstalled`;
	}
	const pty = build && !build.pty && wrap.pty !== "off" ? `${wrap.pty} wanted but refused here, so plain pipes` : wrap.pty;
	const flags = build
		? `; this build: ${build.stampNs ? "ns stamps" : "us stamps"}, ${build.idleTimeout ? (build.idleCpu ? "silence watchdog (counts CPU use as activity)" : "silence watchdog (output only: off when a call asks for a longer deadline)") : "no silence watchdog"}, ${build.logQuery ? "log queries" : "basic log"}${build.runReady ? ", ready-file" : ""}${build.runCtl ? ", ctl-socket" : ""}${build.timelineBrief ? ", timeline-brief" : ""}`
		: "";
	const buffering = wrap.unbuffer
		? `; buffering switched off for Python, Ruby, Perl, Lua and (macOS) C stdio${wrap.preload ? (findStdbufLib() ? ", and by preload for C stdio on Linux" : "; preload asked for but no libstdbuf.so found") : ""}`
		: "; buffering left to each program";
	const hookNote =
		hookFailures.length > 0
			? `; ${hookFailures.length} hook failure(s) caught and ignored (last: ${hookFailures[hookFailures.length - 1]?.hook}: ${hookFailures[hookFailures.length - 1]?.error})`
			: "";
	return `bash wrapper: on, verbosity ${wrap.verbosity}, pty ${pty}, ${wrappedCommands} command(s) wrapped this session${flags}${buffering}${hookNote}`;
}

/** What each pty mode means, in words. */
function describePty(mode: PtyMode): string {
	switch (mode) {
		case "off":
			return "plain pipes, isatty() false, byte-exact";
		case "merged":
			return "one pty for 0/1/2, streams merged";
		case "raw":
			return "pty with the line discipline off";
		default:
			return "stdout on a pty (line-buffered, real timing), stderr on a pipe";
	}
}

/** Set the terminal mode for wrapped commands, reporting what it will do. */
function setPty(mode: string): string {
	const wanted = mode.trim().toLowerCase();
	if (!(PTY_MODES as readonly string[]).includes(wanted)) {
		return `unknown pty mode "${mode}"; use ${PTY_MODES.join(", ")}`;
	}
	ptyOverride = wanted as PtyMode;
	cachedEnvSection = undefined;
	return `bash wrapper pty: ${wanted} (${describePty(wanted as PtyMode)})`;
}

/** Set the session verbosity, reporting what it will do in one line. */
function setVerbosity(level: string): string {
	const wanted = level.trim().toLowerCase();
	if (!(VERBOSITIES as readonly string[]).includes(wanted)) {
		return `unknown verbosity "${level}"; use ${VERBOSITIES.join(", ")}`;
	}
	verbosityOverride = wanted as Verbosity;
	const wrap = readWrapSettings(process.env, verbosityOverride);
	return `bash wrapper verbosity: ${wrap.verbosity} (${describeVerbosity(wrap.verbosity, build?.timelineBrief === true)})`;
}

function environmentSection(): string {
	if (cachedEnvSection) return cachedEnvSection;
	const installed = readState(BIN_DIR)?.installed ?? {};
	const versions = ENV_HIGHLIGHTS.filter((id) => installed[id])
		.map((id) => `${MANAGED_TOOLS[id].binaryName} ${String(installed[id]).replace(/-.*$/, "")}`)
		.join(", ");
	const wrap = effectiveWrapSettings();
	// Every claim below is checked against the binary at session start: the example line
	// is this build's own shape, and the terminal is only described if one was granted.
	const shape = build?.stamp ?? DEFAULT_STAMP;
	if (isHeadless) {
		// Compact headless section (~40% fewer tokens): omits TUI/!-command prose that never
		// applies under `--mode json` / `-p` subagents.
		const tl =
			wrap.enabled && busyboxAvailable(BIN_DIR) && build?.ok !== false
				? ` Bash calls run in \`busybox run --timestamps\` (${describeVerbosity(wrap.verbosity, build?.timelineBrief === true)}): lines carry "${exampleStamp(shape, "out")}"/"${exampleStamp(shape, "err", true)}" offsets; inner pipes/redirects see raw bytes; \`truncated=true\` keeps head+tail and names the \`busybox log\` range.`
				: "";
		const applets = appletNames.length > 0 ? ` ${APPLET_DIR} exposes ${appletNames.length} busybox applets by bare name; \`busybox_lua\` (or \`busybox lua\`) runs multi-stage Lua 5.4 + \`bb.*\` scripts.` : "";
		cachedEnvSection = `PATH starts with ${BIN_DIR}${versions ? ` (${versions})` : ""}.${applets}${tl} Invoke managed tools by bare name; run heredocs and python3/node scripts directly in bash.`;
		return cachedEnvSection;
	}
	const hasPty = wrap.pty !== "off" && build?.pty !== false;
	const terminal = !hasPty
		? " The child's streams are plain pipes here (`isatty()` is false)."
		: wrap.pty === "split"
			? " The child runs under a split pseudo-terminal (stdout a tty, stderr a pipe), so `isatty()` is true and line-buffered programs report real intervals."
			: ` The child runs under one pseudo-terminal for both streams (pty mode \`${wrap.pty}\`): \`isatty()\` is true, and every line is tagged "out" — the tags do not tell stdout from stderr in this mode.`;
	const buffering = wrap.unbuffer
		? " Where a program's stdout is not the terminal — a stage inside a pipeline, output sent to a file — buffering is switched off through the environment for Python, Ruby, Perl and Lua (and for C-stdio programs on macOS); elsewhere such a stage may hold its lines until it flushes, so use `grep --line-buffered`, `sed -u` or `stdbuf -oL` when its timing matters."
		: "";
	const wrapped =
		wrap.enabled && busyboxAvailable(BIN_DIR) && build?.ok !== false
			? ` Every bash command runs inside a timestamped capture (\`busybox run --timestamps\`, ${describeVerbosity(wrap.verbosity, build?.timelineBrief === true)}),`
				+ ` so each line comes back as "${exampleStamp(shape, "out")}" or "${exampleStamp(shape, "err", true)}" (seconds since the command started) in true arrival order:`
				+ " read the offsets to tell a warning printed before a failure from one printed in a block at the end,"
				+ ` and a burst sharing one offset is a writer that flushed at once.${compactStampsEnabled() ? ' Dense output is dated once ("[0.012s]", "+0.512s" for a gap of half a second or more) and its stderr lines carry "err| "; a sparse timeline stamps every line, with "[= out]" where the offset repeats.' : ""}${terminal}${buffering}`
				+ " A result opens with what happened only when that is not the command's own exit (`TIMEOUT`, `IDLE`, `CANCELLED`, `KILLED`); a view marked `truncated=true` shows the head and the tail, and the line after it names the omitted range and how to read it."
				+ " What runs inside a command sees exact bytes already (a pipe, a redirect, a checksum); only the result you read carries the offsets."
			: "";
	// The applet directory is stated only when it exists: a claim that does not match
	// the PATH is worse than no claim, and the model is told not to probe.
	const applets =
		appletNames.length > 0
			? ` Then ${APPLET_DIR}, where ${appletNames.length} busybox applet names (xxd, hexdump, sha256sum,`
				+ " unzip, timeout, nproc, peek, waitfor, ...) are symlinks to the packaged busybox. `sed`, `grep`, `find`, `awk`,"
				+ " `tar` and `sh` are deliberately not shadowed: write `busybox sed ...` when busybox is wanted."
				+ " `busybox_lua` (tool) and `busybox lua` (CLI) provide built-in Lua 5.4 scripting with `bb.*` helpers to collapse multi-stage tasks into one call (JSON, PCRE2, SQLite, tree-sitter, Zstd, SHA-256, glob, atomic file I/O — see the `busybox-lua` skill)."
			: "";
	cachedEnvSection = [
		`Commands run under pi's own shell, with ${BIN_DIR} first on PATH, so the packaged`,
		`binaries are what run${versions ? ` (${versions})` : ""}.${applets}${wrapped} Invoke them by bare name;`,
		"use busybox sh -c '...' only for short portable loops/pipelines without heredocs (run heredocs and python3/node scripts directly in bash). This is already established —",
		"do not spend a turn probing it.",
	].join(" ");
	return cachedEnvSection;
}

function toolLine(tool: ToolReport, report: Report): string {
	const state = tool.version ? `installed ${tool.version}` : "not installed";
	const installed = tool.damaged ? `${state} - DAMAGED (${tool.damaged}); run reinstall` : state;
	if (!tool.supported) {
		return `${tool.name}: ${installed}; no release published for ${report.plat}/${report.architecture}`;
	}
	const latest = tool.latest
		? `latest ${tool.latest}`
		: tool.error
			? `latest unknown (${tool.error})`
			: "latest not checked";
	const verdict = !tool.latest
		? ""
		: !tool.version
			? " - missing, run update"
			: compareVersions(tool.version, tool.latest) < 0
				? " - update available"
				: " - up to date";
	const where = tool.path
		? tool.path
		: tool.systemPath
			? `no managed copy; pi falls back to ${tool.systemPath}`
			: "no managed copy and nothing on PATH";
	const consumer =
		tool.consumedBy.length > 0
			? `pi ${tool.consumedBy.join("/")}`
			: "PATH only - no pi built-in tool uses it";
	return `${tool.name}: ${installed}; ${latest}${verdict}\n  ${where}\n  used by: ${consumer}`;
}

function formatInspection(report: Report): string {
	const lines = [`pi managed tools - ${report.plat}/${report.architecture}`, `bin dir: ${report.binDir}`];
	const unsupported = report.tools.filter((tool) => !tool.supported);
	if (unsupported.length > 0) {
		lines.push(`no prebuilt release for ${unsupported.map((tool) => tool.name).join(", ")} on this platform`);
	}
	for (const tool of report.tools) lines.push(toolLine(tool, report));
	return lines.join("\n");
}

function formatUpdate(report: Report, mode: "update" | "reinstall" = "update"): string {
	const lines = [`pi managed tools - ${report.plat}/${report.architecture}`];
	let changed = 0;
	const digest = (tool: ToolReport) => {
		if (!tool.digest) return "";
		// An install that went through the unverified opt-out must not be reported
		// the same way as a verified one.
		const state = tool.verified === false ? "UNVERIFIED" : "verified";
		return ` [sha256 ${tool.digest.slice(0, 16)} ${state}]`;
	};
	for (const tool of report.tools) {
		if (tool.action === "updated" || tool.action === "reinstalled") {
			changed++;
			const verb = tool.action === "reinstalled" ? "reinstalled" : "updated";
			lines.push(
				`${tool.name}: ${verb} ${tool.previousVersion ?? "?"} -> ${tool.version} (${tool.path})${digest(tool)}`,
			);
		} else if (tool.action === "installed") {
			changed++;
			lines.push(`${tool.name}: installed ${tool.version} (${tool.path})${digest(tool)}`);
		} else if (tool.action === "failed") {
			lines.push(`${tool.name}: update failed - ${tool.error ?? "unknown error"}`);
		} else if (tool.action === "skipped") {
			lines.push(`${tool.name}: skipped - ${tool.error ?? "unsupported platform"}`);
		} else if (tool.damaged) {
			lines.push(`${tool.name}: DAMAGED (${tool.damaged}) - reinstall did not run`);
		} else {
			lines.push(`${tool.name}: unchanged (${tool.version ?? "unknown version"})`);
		}
	}
	if (!report.supported) lines.push("no managed binary has a prebuilt release on this platform");
	if (
		changed === 0 &&
		report.tools.every((tool) => tool.action !== "failed") &&
		report.tools.every((tool) => !tool.damaged)
	) {
		lines.push(mode === "reinstall" ? "no damaged tools to reinstall" : "everything already current");
	}
	return lines.join("\n");
}

/** One-line TUI notice for a silent startup update, or undefined when nothing changed. */
function updateNotice(report: Report): string | undefined {
	const changed = report.tools.filter((tool) => tool.action === "updated" || tool.action === "installed");
	if (changed.length === 0) return undefined;
	const parts = changed.map((tool) => {
		const version =
			tool.action === "updated"
				? `${tool.name} ${tool.previousVersion ?? "?"} -> ${tool.version}`
				: `${tool.name} ${tool.version}`;
		// An install that could not be digest-checked must not look like the rest.
		return tool.verified === false ? `${version} (UNVERIFIED)` : version;
	});
	return `managed tools updated: ${parts.join(", ")}`;
}

/**
 * Run a hook body so that a bug in it can never break a tool call or a result.
 *
 * The plugin sees every bash call and every result; an exception escaping either hook is a
 * broken session, not a broken plugin feature. Failures are counted and reported through
 * `managed_tools` status, and the caller carries on with the untouched result.
 */
const hookFailures: Array<{ hook: string; error: string }> = [];

export function guardHook<Args extends unknown[], Result>(
	hook: string,
	handler: (...args: Args) => Result,
): (...args: Args) => Result | undefined {
	return (...args: Args) => {
		try {
			const result = handler(...args) as unknown;
			if (result instanceof Promise) {
				return result.catch((error: unknown) => {
					noteHookFailure(hook, error);
					return undefined;
				}) as Result;
			}
			return result as Result;
		} catch (error) {
			noteHookFailure(hook, error);
			return undefined;
		}
	};
}

function noteHookFailure(hook: string, error: unknown): void {
	const message = errorMessage(error);
	if (hookFailures.length < 20) hookFailures.push({ hook, error: message });
	appendHookError(BIN_DIR, { at: new Date().toISOString(), hook, error: message });
}

function setToggle(mode: "on" | "off" | "toggle", scope: "session" | "repo" | "global", cwd?: string): string {
	const current = effectiveWrapSettings().enabled;
	const next = mode === "toggle" ? !current : mode === "on";
	if (scope === "global") {
		const target = join(BIN_DIR, TOGGLE_FILE);
		writeToggleFile(target, next);
		enabledOverride = next;
		cachedEnvSection = undefined;
		return `managed tools wrapping & guards: ${next ? "ON" : "OFF"} (saved globally in ${target})`;
	}
	if (scope === "repo") {
		const target = join(cwd ?? sessionCwd ?? process.cwd(), REPO_TOGGLE_REL);
		writeToggleFile(target, next);
		enabledOverride = next;
		cachedEnvSection = undefined;
		return `managed tools wrapping & guards: ${next ? "ON" : "OFF"} (saved for repo in ${target})`;
	}
	enabledOverride = next;
	cachedEnvSection = undefined;
	return `managed tools wrapping & guards: ${next ? "ON" : "OFF"} (this session)`;
}

async function formatDoctorReport(report: Report): Promise<string> {
	const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const entries = (process.env[pathKey] ?? "").split(process.platform === "win32" ? ";" : ":").filter(Boolean);
	const binFirst = entries[0] === BIN_DIR;
	const appletIdx = entries.indexOf(APPLET_DIR);
	const damaged = report.tools.filter((tool) => tool.damaged);
	const missing = report.tools.filter((tool) => !tool.path && tool.supported);
	const persisted = readRecentHookErrors(BIN_DIR, 5);
	const caps = await capsLine();
	const lines = [
		`pi-managed-tools doctor (${report.plat}/${report.architecture})`,
		`binaries: ${report.tools.length - missing.length - damaged.length}/${report.tools.length} healthy, ${missing.length} missing, ${damaged.length} damaged`,
		...(damaged.length > 0 ? [`  damaged: ${damaged.map((t) => `${t.name} (${t.damaged})`).join(", ")}`] : []),
		...(missing.length > 0 ? [`  missing: ${missing.map((t) => t.name).join(", ")}`] : []),
		`PATH precedence: bin dir first=${binFirst ? "yes" : `NO (PATH[0]=${entries[0] ?? "empty"})`}; applet dir index=${appletIdx >= 0 ? appletIdx : "not on PATH"}`,
		appletLine(),
		wrapLine(),
		...(caps ? [caps] : ["busybox build: unavailable"]),
		`mode: ${isHeadless ? "headless" : "interactive"}; guard=${effectiveGuardEnabled() ? "on" : "off"}`,
		`recent hook errors: ${hookFailures.length} in-memory, ${persisted.length} persisted (${join(BIN_DIR, HOOK_ERRORS_FILE)})`,
		...persisted.map((entry) => `  [${entry.at}] ${entry.hook}: ${entry.error}`),
	];
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	const settings = readSettings();
	let autoUpdate: AbortController | undefined;
	let warned = false;

	/**
	 * Look for newer releases without holding up startup.
	 *
	 * A check happens only when a managed binary is missing or the last check
	 * is older than the configured interval, so a normal start makes no network
	 * call at all.
	 */
	const refreshInBackground = (ctx: ExtensionContext) => {
		if (!settings.enabled) return;
		// Short-lived headless subagents (`pi --mode json --no-session` / `pi-run fan`) should
		// not stampede GitHub or race on `.pi-managed-tools.json` unless a binary is missing.
		if (!ctx.hasUI && !hasMissingManagedBinary(BIN_DIR)) return;
		if (!shouldCheck(readState(BIN_DIR), settings.intervalHours, BIN_DIR)) return;

		autoUpdate?.abort();
		autoUpdate = new AbortController();
		const signal = autoUpdate.signal;

		void (async () => {
			const progress: ((message: string | undefined) => void) | undefined = ctx.hasUI
				? (message) => ctx.ui.setStatus(STATUS_KEY, message)
				: undefined;
			try {
				progress?.(`checking ${TOOL_LIST} releases...`);
				const report = await updateTools({
					binDir: BIN_DIR,
					signal,
					userAgent: USER_AGENT,
					onProgress: progress,
				});
				if (signal.aborted) return;
				// updateTools already persisted the result, including the per-tool
				// failure memory that keeps a broken tool from retrying on every
				// start. Writing again here would undo the all-failed guard.
				if (installedSomething(report)) {
					integrateBusybox();
					// A different binary may have different flags, or pass a self-test the old one failed.
					await probe().catch(() => {});
				}
				const notice = updateNotice(report);
				if (ctx.hasUI) {
					if (notice) ctx.ui.notify(notice, "info");
					const failures = report.tools.filter((tool) => tool.action === "failed");
					if (failures.length > 0 && !warned) {
						warned = true;
						ctx.ui.notify(
							`managed tools: could not update ${failures.map((tool) => tool.name).join(", ")} (${failures[0]?.error})`,
							"warning",
						);
					}
				}
			} catch (error) {
				if (!signal.aborted && ctx.hasUI && !warned) {
					warned = true;
					ctx.ui.notify(`managed tools: ${errorMessage(error)}`, "warning");
				}
			} finally {
				progress?.(undefined);
			}
		})();
	};

	/**
	 * Run the installed binary once, with the flags a wrapped command gets, and keep what
	 * it says: its feature list, whether a terminal can be had, and what a timeline line
	 * looks like. A binary that fails turns the wrapper off for the session, loudly —
	 * bash then runs as written instead of every call failing.
	 */
	const probe = async (ctx?: ExtensionContext) => {
		const wrap = readWrapSettings(process.env, verbosityOverride);
		if (!wrap.enabled || !busyboxAvailable(BIN_DIR)) {
			build = undefined;
			return;
		}
		const previous = build;
		build = await probeBuild({ binDir: BIN_DIR, wantPty: (ptyOverride ?? wrap.pty) !== "off" });
		cachedEnvSection = undefined;
		if (!ctx?.hasUI) return;
		if (!build.ok && previous?.ok !== false) {
			ctx.ui.notify(
				`managed tools: the installed busybox failed its self-test (${build.reason ?? "no reason given"}), so bash commands run unwrapped this session. /managed-tools reinstall busybox replaces it.`,
				"warning",
			);
		} else if (build.ok && !build.pty && (ptyOverride ?? wrap.pty) !== "off" && previous?.pty !== false) {
			ctx.ui.notify("managed tools: no pseudo-terminal can be allocated here, so wrapped commands run on plain pipes.", "info");
		}
	};

	/** Put this session's `/managed-tools` switches back, from the entry the last change wrote. */
	const restoreSwitches = (ctx: ExtensionContext) => {
		try {
			const entries = (ctx.sessionManager as { getEntries?: () => Array<{ type: string; customType?: string; data?: unknown }> } | undefined)?.getEntries?.() ?? [];
			for (const entry of entries) {
				if (entry.type !== "custom" || entry.customType !== STATE_ENTRY) continue;
				const data = (entry.data ?? {}) as { verbosity?: string; pty?: string; enabled?: unknown };
				verbosityOverride = (VERBOSITIES as readonly string[]).includes(data.verbosity ?? "") ? (data.verbosity as Verbosity) : undefined;
				ptyOverride = (PTY_MODES as readonly string[]).includes(data.pty ?? "") ? (data.pty as PtyMode) : undefined;
				enabledOverride = typeof data.enabled === "boolean" ? data.enabled : undefined;
			}
		} catch {
			// A session that cannot be read starts from the environment, as before.
		}
	};

	/** Record the switches, so a resumed or reloaded session keeps them. Never in the model's context. */
	const rememberSwitches = () => {
		try {
			pi.appendEntry?.(STATE_ENTRY, { verbosity: verbosityOverride, pty: ptyOverride, enabled: enabledOverride });
		} catch {
			// Not every host can append: the switch still holds for this process.
		}
		cachedEnvSection = undefined;
	};

	pi.on("session_start", async (_event, ctx) => {
		escalatedDeadline = 0;
		resetLedger();
		wrapperFailureStreak = 0;
		wrapperTripped = false;
		enabledOverride = undefined;
		isHeadless = ctx?.hasUI === false;
		sessionCwd = ctx?.cwd;
		cachedEnvSection = undefined;
		// Settings from pi's own settings file, under the environment: `managedTools` there
		// holds the same knobs the PI_MANAGED_TOOLS_* variables do.
		applySettings((pi as { getSettings?: () => unknown }).getSettings?.());
		seenNotes.clear();
		userViews.length = 0;
		restoreSwitches(ctx);
		// Before the update check: PATH must be right even when nothing is downloaded.
		integrateBusybox();
		// Housekeeping: every wrapped call leaves a run directory in a root all sessions share.
		sweepRuns();
		const now = Date.now();
		if (now - lastTempSweepAt >= 24 * 60 * 60 * 1000) {
			lastTempSweepAt = now;
			sweepStaleTempDirs({ now });
		}
		await probe(ctx).catch(() => {
			build = undefined;
		});
		refreshInBackground(ctx);
	});

	/**
	 * Keep the two environment rules in the system prompt for every turn.
	 *
	 * Idempotent: this fires on each run, and a duplicate would be paid for on
	 * every turn of the session.
	 */
	pi.on("before_agent_start", (event) => {
		const options = event.systemPromptOptions;
		if (!options) return;
		const current = options.promptGuidelines ?? [];
		if (!current.some((line) => line.includes(GUIDELINE_MARK))) {
			options.promptGuidelines = [...current, ...envGuidelines(), ...ledgerLines({ deadlineSeconds: escalatedDeadline || undefined })];
		}
		// State the environment instead of leaving it to be explored.
		const sections = options.sections ?? {};
		if (!sections[ENV_SECTION_KEY]) {
			options.sections = { ...sections, [ENV_SECTION_KEY]: environmentSection() };
		}
	});

	/**
	 * Rewrite `/usr/bin/jq` to `jq` before execution.
	 *
	 * Deterministic where prompt text is not: an absolute path bypasses both of
	 * pi's resolution mechanisms and pins the host's older build, and a model that
	 * has already decided to write one will not be talked out of it every time.
	 * `PI_MANAGED_TOOLS_REWRITE=off` disables it.
	 */
	pi.on(
		"tool_call",
		guardHook("tool_call", (event) => {
		if (!isToolCallEventType("bash", event)) return;
		if (readSettings().rewritePaths) {
			// Applet names count as ours once linked: `/usr/bin/xxd` bypasses the PATH
			// order exactly like `/usr/bin/jq` does.
			const names =
				appletNames.length > 0 ? new Set([...managedBinaryNames(), ...appletNames]) : managedBinaryNames();
			const dirs = appletNames.length > 0 ? [BIN_DIR, APPLET_DIR] : [BIN_DIR];
			const { command, rewrites } = rewriteToolPaths(event.input.command, names, dirs);
			if (rewrites.length > 0) {
				event.input.command = command;
				rewrittenPaths += rewrites.length;
			}
		}
		// The view-correctness guard: a stream merge at the command's *tail* is the
		// reflex the skills ban, so it is refused before running and the model is asked
		// to rewrite. Only the tail is checked (last two lines, ~24 chars each): a merge
		// deep inside a script the model authored is left alone, and the honest tail
		// case can declare itself with `# pitime-safe`.
		if (effectiveGuardEnabled()) {
			// `guardVerdict` folds in the search-pipeline exemptions: a merge the model then
			// pipes or redirects is looking at output, not reading it as a view.
			// A pi tool's name typed as a program: `busybox_job action=start …` in bash is
			// `command not found`, and the wording that suggested it read like a command line.
			const asCommand = toolCommandVerdict(event.input.command);
			if (asCommand) {
				noteLedger("blocked-tool-command");
				return { block: true, reason: toolCommandReason(asCommand) };
			}
			const merge = guardVerdict(event.input.command);
			if (merge) {
				noteLedger("blocked-merge");
				return { block: true, reason: blockReason(merge) };
			}
			// A long `sleep` is a blocking wait, not work: measured over 48 h, 508 of them
			// (median 300 s), and what a human most often Escs on.
			const wait = waitVerdict(event.input.command);
			if (wait) {
				noteLedger("blocked-wait");
				return { block: true, reason: waitReason(wait) };
			}
			// The other thing that cannot work here: a command that only ends when somebody
			// presses a key. It would sit until the deadline and come back as a TIMEOUT.
			// Not for a direct `busybox …` call or a `# pitime-raw` one: those are not ours.
			if (!isWrapped(event.input.command) && !wantsRaw(event.input.command)) {
				const endless = detectEndless(event.input.command);
				if (endless) return { block: true, reason: endlessReason(endless) };
			}
		}
		// The timeline wrapper is NOT applied here. It used to be, by rewriting
		// `event.input.command` — which showed every later extension's `tool_call` handler
		// the wrapper instead of what the model wrote. The bash override's `execute` does
		// it now (see bashtool.ts), where pi's per-call timeout is just as available.
		}),
	);

	/**
	 * Append one line that says where the time went.
	 *
	 * The timeline already carries the offsets, but "8.4s total, silent 6.1s after the
	 * last line" is the sentence a reader actually needs, and it costs one line instead of
	 * asking the model to diff 300 timestamps. This runs on the *result*, so the model and
	 * the session keep it; the bash renderer strips it for the human, who has the duration
	 * in the footer already.
	 */
	pi.on(
		"tool_result",
		guardHook("tool_result", async (event, ctx) => {
		if (!isBashToolResult(event)) return;
		const wrap = effectiveWrapSettings();
		const command = String((event as { input?: { command?: unknown } }).input?.command ?? "");
		let text = event.content
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("\n");
		const before: string[] = [];
		const extra: string[] = [];

		// pi keeps the LAST 2000 lines / 50 KB of what a command printed. When that cut a
		// wrapped view, its first lines — the `run=` header among them — are gone, and
		// with them the run id, the exit status and every notice below. They are still in
		// what pi kept aside, so they are put back, and the cut is said.
		// A call that asked to run unwrapped has no header, whatever its output looks like.
		const isRaw = wantsRaw(command);
		let header = isRaw ? undefined : parseHeader(text);
		let cutByPi = false;
		const details = (event.details ?? undefined) as { truncation?: { truncated?: boolean }; fullOutputPath?: string } | undefined;
		const structured = (event as { structuredContent?: { output?: unknown } }).structuredContent;
		// Not gated on timeline lines being left: one output line over 50 KB (minified JSON, a
		// long log line) leaves none, and that result used to come back with no header, no
		// TIMEOUT notice and no `piTime` at all.
		if (!header && !isRaw && details?.truncation?.truncated) {
			const full = typeof structured?.output === "string" ? structured.output.slice(0, 512) : details.fullOutputPath ? readHead(details.fullOutputPath) : "";
			const lost = full.split("\n").filter((line) => /^(?:run=R\d+ |timeline_lines=)/.test(line));
			if (lost.length > 0 && /^run=R\d+ /.test(lost[0] as string)) {
				const runId = /^run=(R\d+) /.exec(lost[0] as string)?.[1];
				// The counts line was written before pi cut the view: `shown=287 truncated=false`
				// above 197 lines is false. It is restated for what is left.
				const kept = parseTimeline(text).length;
				const restated = lost.map((line) => line.replace(/^(timeline_lines=\d+) shown=\d+ truncated=(?:true|false)/, `$1 shown=${kept} truncated=true`));
				text = `${restated.join("\n")}\n--- timeline ---\n${text}`;
				header = parseHeader(text);
				cutByPi = true;
				extra.push(
					`pi kept only the end of this view (its own 50 KB / 2000-line limit), so the lines above start partway through; the header was restored from the full output. The capture is complete: busybox log ${runId} --stream timeline --lines 1:40 reads the start, --match STR finds a literal.`,
				);
			}
		}

		// A one-liner is not a timing problem: only a run long enough to have shape earns
		// the extra line.
		const summary = header ? summarizeTiming(parseTimeline(text), parseDurationMs(text)) : undefined;
		if (summary) extra.push(summary);
		// A truncated view is only useful if the model can say what it wants next — and
		// only honest if it says whether the part it lacks holds errors.
		if (header?.truncated && !cutByPi) {
			const stderrTotal = await stderrLineCount(header.runId, ctx?.signal).catch(() => undefined);
			const hint = truncationHint(text, { stderrTotal });
			if (hint) extra.push(hint);
		}
		if ((header?.truncated || cutByPi) && text.length >= 40_000 && !seenNotes.has("truncation-brief")) {
			seenNotes.add("truncation-brief");
			extra.push(
				'Tip: large outputs can be reduced with `brief -s -t 15` (collapses digit-varying repeats) or `managed_tools` with `{"action":"verbosity","verbosity":"brief"}`.',
			);
		}
		// How it ended, when that was not the command's own exit, goes FIRST: a timeout
		// used to open with `exit_code=-1`, then up to 48 KB of output, and only then say
		// that nothing had failed.
		const notice = header
			? outcomeNotice(text, wrap.timeoutSeconds || undefined, wrap.idleSeconds || undefined, {
					isCpuAware: build?.idleCpu === true,
					command,
				})
			: undefined;
		if (notice) before.push(notice);
		// A deadline kill raises this session's default, and the next call says so rather
		// than being cut at the same window again.
		// The code under the session can change on disk; say it once, and let the ledger carry
		// it into every turn from then on.
		if (sourceChanged() && ledgerCount("stale-code") === 0) {
			noteLedger("stale-code");
			before.push(
				"The plugin's code changed on disk since this session started: `/reload` applies it (the guards and formats this session is using are the old ones).",
			);
		}
		if (header?.timedOut) noteLedger("timeout");
		if (header?.idle) noteLedger("idle");
		if (header?.timedOut) {
			const raised = Math.min(600, Math.max(240, Math.round((header.durationMs ?? 120_000) / 1000) * 2));
			if (raised > escalatedDeadline) {
				escalatedDeadline = raised;
				before.push(
					`This session's bash deadline is now ${raised}s (it was ${wrap.timeoutSeconds}s). Pass \`timeout\` on a call to choose your own, or call \`managed_tools\` with action "status" to see the current settings.`,
				);
			}
		}
		// A wrapper that cannot execute at all: count it, and stop wrapping after two.
		const broken = brokenWrapperNote(command, text, header?.exitCode);
		if (broken) {
			wrapperFailureStreak++;
			if (wrapperFailureStreak >= 2 && !wrapperTripped) {
				wrapperTripped = true;
				before.push(`${broken}\nThe wrapper is off for this session: bash calls now run unwrapped.`);
			}
		} else if (header) {
			wrapperFailureStreak = 0;
		}
		// A `command not found` or known portability/cache error this package can answer in one line.
		if (header) {
			const hints = missingCommandNotes(text, { exitCode: header.exitCode });
			if (hints.length > 0 && header.exitCode !== 0 && /: command not found/.test(text)) noteLedger("missing-command");
			extra.push(...hints);
		}
		// What the command hid from its own result — or, where the run reported it, what
		// actually happened: each pipeline stage's status, the directory it ended in.
		const facts = header ? readRunFacts(header.runId, ctx?.cwd) : undefined;
		// A call pi itself aborted or timed out has no exit status to annotate: notes about
		// "the exit_code shown" under `Command aborted` describe a number that is not there.
		const isAborted = !header && (event as { isError?: boolean }).isError === true && /^Command (?:aborted|timed out)/m.test(text);
		if (!isAborted) {
			extra.push(
				...resultNotes(command, {
					escaped: !header && isRaw,
					seen: seenNotes,
					facts,
					exitCode: header?.exitCode,
				}),
			);
		}

		// Dense output (a listing, a summary flushed at once) repeats one offset on every
		// line: minimising there removes the prefix almost entirely instead of shortening it.
		const minimal = header && compactStampsEnabled() ? minimalStamps(text) : { text, applied: false };
		const body = minimal.applied ? minimal.text : header && compactStampsEnabled() ? compactStamps(text) : text;
		const wrapperBroken = broken !== undefined;
		if (before.length === 0 && extra.length === 0 && body === text && !header && !wrapperBroken) return;
		// What the header says, as data: a renderer or another extension need not parse text.
		const piTime = header
			? {
					run: header.runId,
					exit_code: header.exitCode,
					timed_out: header.timedOut,
					idle: header.idle,
					cancelled: header.cancelled,
					duration_ms: header.durationMs,
					lines_total: header.linesTotal,
					lines_shown: header.linesShown,
					truncated: header.truncated,
					...(header.idleCpuResets !== undefined ? { idle_cpu_resets: header.idleCpuResets } : {}),
					...(header.childExitMs !== undefined ? { child_exit_ms: header.childExitMs } : {}),
					...(header.children !== undefined ? { children: header.children } : {}),
					...(header.idleWait !== undefined ? { idle_wait: header.idleWait } : {}),
					...(facts?.pipestatus ? { pipestatus: facts.pipestatus } : {}),
					...(facts?.cwdFinal ? { cwd_final: facts.cwdFinal } : {}),
				}
			: undefined;
		const content = [
			...(before.length > 0 ? [{ type: "text" as const, text: before.join("\n") }] : []),
			{ type: "text" as const, text: body },
			...(extra.length > 0 ? [{ type: "text" as const, text: extra.join("\n") }] : []),
		];
		const extraDetails =
			piTime || wrapperBroken
				? {
						...(event.details ?? {}),
						...(piTime ? { piTime } : {}),
						...(wrapperBroken ? { wrapperBroken: true } : {}),
					}
				: undefined;
		// pi types a patch per tool; this one adds a field beside pi's own, hence the cast.
		return {
			content,
			...(extraDetails ? { details: extraDetails } : {}),
			// Replacing `content` alone would drop pi's structured result; keep it, with ours beside it.
			...(structured ? { structuredContent: { ...structured, ...(piTime ? { pi_time: piTime } : {}), ...(wrapperBroken ? { wrapper_broken: true } : {}) } } : {}),
		} as never;
		}),
	);

	/**
	 * What the model is sent of results it has already read (see context.ts): old
	 * timelines lose their offsets once a compaction has rebuilt the prompt anyway, and a
	 * `!` command's plain bytes are swapped for the timeline its capture took.
	 */
	pi.on("context", (event) => {
		const original = (event as { messages: ContextMessage[] }).messages;
		let messages = original;
		if (ageOutEnabled()) messages = ageOutMessages(messages);
		messages = swapUserBash(messages, userViews);
		if (messages === original) return;
		return { messages } as never;
	});

	/**
	 * The human's `!` commands, through the wrapper too — pi's `user_bash` hook, which
	 * hands back the local backend with a wrapped command inside it.
	 *
	 * What the human gets: live streamed output (the pty line-buffers), the unbuffered
	 * environment, and a captured run directory they can re-read with `busybox log`.
	 * What they do not get: the timeline — `-q` passthrough shows the command's own
	 * bytes, because the reader is a person, not a model reading tags. No deadline is
	 * applied: a `!` command belongs to its owner, Ctrl-C included. The `command`
	 * escape works here too — an unwrappable call falls through to pi's normal path.
	 *
	 * And the human can answer it. pi starts every command with stdin closed, and
	 * `run -q` prints only at exit, so a `!` command used to show nothing until it ended
	 * and read end-of-file for every question (measured: `Proceed? [y/N]` took its default
	 * and exited 0). `interactiveExec` shows the output as it arrives and feeds what is
	 * typed into pi's input dialog to the guest, through `run --stdin`; see userstdin.ts.
	 * `PI_MANAGED_TOOLS_USER_STDIN=off` restores the old path.
	 */
	pi.on("user_bash", (event, ctx) => {
		if (!readUserWrapEnabled()) return;
		const wrap = effectiveWrapSettings();
		if (!wrap.enabled || !busyboxAvailable(BIN_DIR)) return;
		if (build && !build.ok) return;
		const wrapUser = (command: string, live?: LiveTarget) =>
			wrapCommand(command, {
				busybox: busyboxBinaryPath(BIN_DIR),
				shell: piShell(),
				verbosity: wrap.verbosity,
				pty: build && !build.pty ? "off" : "split",
				// On the live path the person's screen is fed from the capture files, and what
				// `run` prints at exit is kept for the model instead — so it can be the
				// timeline. Without a live target `run -q` is the only output there is.
				passthrough: live === undefined,
				stampNs: build ? build.stampNs : true,
				extraEnv: withRgConfig(wrap.extraEnv),
				...streamOptions(wrap),
				...(live ?? {}),
			});
		if (!wrapUser(event.command)) return;
		const local = createLocalBashOperations();
		const plain: BashOperations["exec"] = (command, cwd, options) => local.exec(wrapUser(command) ?? command, cwd, options);
		if (!readUserStdinEnabled()) return { operations: { exec: plain } };
		return {
			operations: {
				exec: interactiveExec({
					local,
					fallback: plain,
					busybox: busyboxBinaryPath(BIN_DIR),
					wrap: wrapUser,
					// The model reads this command as it reads its own: a timeline, with the
					// digest. Kept here and swapped in by the `context` hook; the session file
					// and the screen keep the plain bytes.
					onView: ({ command, view, notice }) => {
						if (event.excludeFromContext || !parseHeader(view)) return;
						const digest = summarizeTiming(parseTimeline(view), parseDurationMs(view));
						// The run id is taken out: this capture lived in a private folder that is already
						// removed, and `busybox log R1` from the model would read some other run's `R1`
						// (measured: it returned the session-start probe).
						const unkept = view
							.replace(/^run=R\d+ /, "run=(not-kept) ")
							.replace(/; `log R\d+ --stream timeline' has them\]/, "; the capture of a `!` command is not kept]");
						const shown = compactStampsEnabled() ? compactStamps(unkept) : unkept;
						userViews.push({ command, endedAt: Date.now(), view: [shown.trimEnd(), ...(digest ? [digest] : []), ...(notice ? [notice] : [])].join("\n") });
						if (userViews.length > 40) userViews.shift();
					},
					// Without a UI nobody can type: stdin stays empty, the output is still live.
					ui: ctx?.hasUI && typeof ctx.ui?.input === "function" ? ctx.ui : undefined,
					// Use native control FIFO and direct run dir on builds that support them.
					useCtl: build?.runCtl === true,
					useRunDir: build?.runReady === true,
					// A person gets longer than a program: five minutes to answer a question
					// before the command is stopped, counted only while it waits on them.
					inputTimeoutMs: readStdinTimeout() * 1000,
				}) as BashOperations["exec"],
			},
		};
	});

	pi.on("session_shutdown", () => {
		// Nothing this session started is left running after it.
		stopAllJobs();
		autoUpdate?.abort();
		autoUpdate = undefined;
	});

	pi.registerTool({
		name: "managed_tools",
		label: "Managed Tools",
		description:
			`Report, update or repair the binaries pi manages for its find and grep tools (${TOOL_LIST}). ` +
			"'status' shows installed and latest versions, which binary pi uses, and any binary that is present but cannot run; " +
			"'update' verifies and installs the latest release in place; " +
			"'reinstall' forces a fresh download of one named tool, or of every damaged binary when no tool is given; " +
			"'verbosity' sets how much of each bash command's timestamped output comes back for this session (quiet, normal, verbose, brief); " +
			"'on'/'off'/'toggle' enables or pauses wrapping and guards (scope: session, repo, or global); " +
			"'doctor' checks binary executability, busybox capabilities, PTY availability, PATH precedence, and recent hook errors. " +
			"Downloads are checked against the sha256 GitHub records for each release asset.",
		promptSnippet: `Check, update or repair pi's managed binaries (${TOOL_LIST})`,
		promptGuidelines: [
			`Use managed_tools when the user asks which fd, rg, bat, prek, just, gron, shellcheck, ast-grep or ninja binary pi uses, whether those tools are current, or to update them.`,
			"Use managed_tools with action 'reinstall' when a managed binary is missing, corrupt, fails to execute, or the user asks to repair one; pass 'tool' to target a single binary.",
			"Only find and grep are backed by pi built-in tools; the others are reachable from bash only.",
			// These two are environment rules an agent gets wrong silently: an absolute
			// path pins the host's older build, and an unwrapped shell drifts to
			// whichever bash the host resolved. Stated here as well as in the skill
			// because a skill only loads when the model decides it is relevant.
			"Invoke the packed-in binaries by bare name (rg, fd, bat, jq, scc); never by absolute path such as /usr/bin/jq or /opt/homebrew/bin/gh.",
			"Use busybox sh -c '...' only for short, portable shell loops/pipelines without heredocs; run heredocs (<<'EOF'), python3/node scripts, arrays, ${v^^} or mapfile directly in plain bash.",
		],
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("status"),
				Type.Literal("update"),
				Type.Literal("reinstall"),
				Type.Literal("verbosity"),
				Type.Literal("pty"),
				Type.Literal("on"),
				Type.Literal("off"),
				Type.Literal("toggle"),
				Type.Literal("doctor"),
			]),
			scope: Type.Optional(
				Type.Union([Type.Literal("session"), Type.Literal("repo"), Type.Literal("global")], {
					description: "For action 'on', 'off' or 'toggle': session (default), repo (.pi/managed-tools.json), or global.",
				}),
			),
			pty: Type.Optional(
				Type.String({
					description:
						"For action 'pty': split (default: stdout on a pty so output streams with real timing, stderr on a pipe), merged, raw or off. A child that sees a terminal behaves differently, so this is explicit.",
				}),
			),
			verbosity: Type.Optional(
				Type.String({
					description:
						"For action 'verbosity': quiet, normal, verbose or brief. Controls how much of each bash command's timestamped output comes back for the rest of this session.",
				}),
			),
			tool: Type.Optional(
				Type.String({
					description:
						"For reinstall: a tool name or id. Omit to replace every managed binary that is present but does not execute.",
				}),
			),
			check_latest: Type.Optional(
				Type.Boolean({
					description: "For status: query GitHub for the latest releases (default true). False reports local state only.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate, _ctx) {
			const options = {
				binDir: BIN_DIR,
				signal,
				userAgent: USER_AGENT,
			};
			if (params.action === "on" || params.action === "off" || params.action === "toggle") {
				const scope = params.scope ?? "session";
				const message = setToggle(params.action, scope, _ctx?.cwd);
				rememberSwitches();
				return {
					content: [{ type: "text", text: message }],
					details: { enabled: effectiveWrapSettings().enabled, scope },
				};
			}
			if (params.action === "doctor") {
				const report = await inspectTools({ ...options, checkLatest: false });
				return {
					content: [{ type: "text", text: await formatDoctorReport(report) }],
					details: undefined,
				};
			}
			if (params.action === "pty") {
				const message = setPty(params.pty ?? "");
				rememberSwitches();
				// A terminal that was refused may be granted now, or the other way round.
				await probe().catch(() => {});
				return {
					content: [{ type: "text", text: message }],
					details: undefined,
					isError: message.startsWith("unknown pty mode"),
				};
			}
			if (params.action === "verbosity") {
				const message = setVerbosity(params.verbosity ?? "");
				// The section quotes the verbosity, so it has to be rebuilt next turn; and
				// the switch is recorded, so a resumed session keeps it.
				rememberSwitches();
				return {
					content: [{ type: "text", text: message }],
					details: undefined,
					isError: message.startsWith("unknown verbosity"),
				};
			}
			if (params.action === "reinstall") {
				const requested = params.tool ? findToolId(params.tool) : undefined;
				if (params.tool && !requested) {
					return {
						content: [
							{ type: "text", text: `Unknown tool: ${params.tool}. Managed tools: ${TOOL_LIST}.` },
						],
						details: undefined,
						isError: true,
					};
				}
				onUpdate?.({
					content: [
						{
							type: "text",
							text: requested
								? `Reinstalling ${MANAGED_TOOLS[requested].name}...`
								: "Reinstalling damaged tools...",
						},
					],
					details: undefined,
				});
				// updateTools persists state itself; writing again here would defeat
				// its all-failed guard and defer the next attempt for a full interval.
				const report = await updateTools({
					...options,
					reinstall: requested ? [requested] : "damaged",
				});
				if (installedSomething(report)) {
					integrateBusybox();
					// A different binary may have different flags, or pass a self-test the old one failed.
					await probe().catch(() => {});
				}
				return {
					content: [{ type: "text", text: formatUpdate(report, "reinstall") }],
					details: undefined,
					isError: report.tools.some((tool) => tool.action === "failed" || tool.damaged !== undefined),
				};
			}
			if (params.action === "update") {
				onUpdate?.({
					content: [{ type: "text", text: `Checking the latest ${TOOL_LIST} releases...` }],
					details: undefined,
				});
				const report = await updateTools(options);
				if (installedSomething(report)) {
					integrateBusybox();
					// A different binary may have different flags, or pass a self-test the old one failed.
					await probe().catch(() => {});
				}
				return {
					content: [{ type: "text", text: formatUpdate(report) }],
					details: undefined,
					isError: report.tools.some((tool) => tool.action === "failed" || tool.damaged !== undefined),
				};
			}
			const report = await inspectTools({ ...options, checkLatest: params.check_latest !== false });
			return {
				content: [
					{ type: "text", text: `${formatInspection(report)}\n${appletLine()}\n${wrapLine()}${await capsSuffix()}` },
				],
				details: undefined,
			};
		},
	});

	registerAgentTools(pi, BIN_DIR);
	// A command that must outlive one call: a server, a watcher. pi has no background mode.
	registerJobTool(pi, BIN_DIR);
	// Re-register bash so the timeline can be shown to the model and hidden from the
	// human: pi's own runner executes, only the result renderer differs.
	registerTimelineBash(pi, { cwd: process.cwd(), wrap: wrapBashCommand, useReadyFile: () => build?.runReady === true });

	pi.registerCommand("managed-tools", {
		description: `Show, update, or reinstall pi's managed binaries (${TOOL_LIST})`,
		handler: async (args, ctx) => {
			const [verb = "status", ...rest] = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
			if (verb === "on" || verb === "off" || verb === "toggle") {
				const scope = rest.includes("--global") ? "global" : rest.includes("--repo") ? "repo" : "session";
				const message = setToggle(verb, scope, ctx.cwd);
				rememberSwitches();
				ctx.ui.notify(message, "info");
				return;
			}
			if (verb === "doctor") {
				try {
					const report = await inspectTools({ binDir: BIN_DIR, userAgent: USER_AGENT, checkLatest: false });
					const damaged = report.tools.filter((tool) => tool.damaged);
					ctx.ui.notify(await formatDoctorReport(report), damaged.length > 0 ? "warning" : "info");
				} catch (error) {
					ctx.ui.notify(`managed tools: ${errorMessage(error)}`, "error");
				}
				return;
			}
			if (verb === "pty") {
				ctx.ui.notify(setPty(rest[0] ?? ""), "info");
				rememberSwitches();
				await probe(ctx).catch(() => {});
				return;
			}
			if (verb === "verbosity") {
				const message = setVerbosity(rest[0] ?? "");
				rememberSwitches();
				ctx.ui.notify(message, message.startsWith("unknown verbosity") ? "error" : "info");
				return;
			}
			const options = { binDir: BIN_DIR, userAgent: USER_AGENT };
			if (verb === "reinstall") {
				const requested = rest[0] ? findToolId(rest[0]) : undefined;
				if (rest[0] && !requested) {
					ctx.ui.notify(`managed tools: unknown tool ${rest[0]}. Managed: ${TOOL_LIST}`, "error");
					return;
				}
				ctx.ui.setStatus(STATUS_KEY, requested ? `reinstalling ${rest[0]}...` : `reinstalling ${TOOL_LIST}...`);
				try {
					const report = await updateTools({ ...options, reinstall: requested ? [requested] : "damaged" });
					if (installedSomething(report)) {
					integrateBusybox();
					// A different binary may have different flags, or pass a self-test the old one failed.
					await probe().catch(() => {});
				}
					ctx.ui.notify(formatUpdate(report, "reinstall"), "info");
				} catch (error) {
					ctx.ui.notify(`managed tools: ${errorMessage(error)}`, "error");
				} finally {
					ctx.ui.setStatus(STATUS_KEY, undefined);
				}
				return;
			}
			if (verb === "update") {
				ctx.ui.setStatus(STATUS_KEY, `updating ${TOOL_LIST}...`);
				try {
					const report = await updateTools(options);
					if (installedSomething(report)) {
					integrateBusybox();
					// A different binary may have different flags, or pass a self-test the old one failed.
					await probe().catch(() => {});
				}
					ctx.ui.notify(formatUpdate(report), "info");
				} catch (error) {
					ctx.ui.notify(`managed tools: ${errorMessage(error)}`, "error");
				} finally {
					ctx.ui.setStatus(STATUS_KEY, undefined);
				}
				return;
			}
			try {
				const report = await inspectTools({ ...options, checkLatest: verb !== "status-only" });
				const damaged = report.tools.filter((tool) => tool.damaged);
				const rewritten =
					rewrittenPaths > 0 ? `\nabsolute paths rewritten to packaged binaries: ${rewrittenPaths}` : "";
				ctx.ui.notify(
					`${formatInspection(report)}\n${appletLine()}\n${wrapLine()}${await capsSuffix()}${rewritten}`,
					damaged.length > 0 ? "warning" : "info",
				);
			} catch (error) {
				ctx.ui.notify(`managed tools: ${errorMessage(error)}`, "error");
			}
		},
	});
}
