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
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { type LogPayload, type PeekPayload, formatLog, formatPeek, formatReplace, formatRun, runAppletJson } from "./agentops.ts";
import { busyboxAvailable, busyboxBinaryPath, registerAgentTools } from "./agenttools.ts";
import { sweepRunArtifacts } from "./agentops.ts";
import { registerTimelineBash } from "./bashtool.ts";
import { blockReason, detectTailMerge, guardEnabled, hasOverride, resultNotes } from "./guard.ts";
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
import { outcomeNotice, parseDurationMs, parseTimeline, summarizeTiming, truncationHint } from "./timing.ts";
import {
	describeVerbosity,
	RAW_ESCAPE,
	PTY_MODES,
	readPtyMode,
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
const USER_AGENT = `@rob-c/pi-managed-tools/0.22.0 (pi ${VERSION})`;
const TOOL_LIST = MANAGED_TOOL_IDS.map((id) => MANAGED_TOOLS[id].name).join(", ");

/**
 * Environment rules stated in every turn rather than only when a skill loads.
 *
 * A skill's body reaches the model only once it decides the skill is relevant, which
 * it does not do for one-liners; these were measured to fire inconsistently from skill
 * text alone.
 */
const ENV_GUIDELINES = [
	"Invoke the packaged binaries by bare name (rg, fd, bat, jq, scc, busybox); never an absolute path such as /usr/bin/jq or /opt/homebrew/bin/gh.",
	"Wrap multi-step shell logic as busybox sh -c '...' — loops, pipelines, several statements — and use plain bash only for arrays, ${v^^} or mapfile.",
	`Every bash call comes back as a timeline: "[00000.123456789 out]" or "[00000.123489789 err]" per line (nanosecond stamps), so ordering is real. ${RAW_ESCAPE}`,
	"Each bash call starts fresh in the session's cwd: `cd` does not persist between calls — `cd` within the call, or use absolute paths.",
	"A command that reads stdin gets no EOF here (its stdin is a pty): feed it (`cmd < file`, `printf … | cmd`, a `<<'EOF'` heredoc) or it will sit until the deadline.",
];
const GUIDELINE_MARK = "Wrap multi-step shell logic as busybox sh";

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
function ensureRubyPrelude(): string | undefined {
	const path = join(getAgentDir(), RUBY_PRELUDE_NAME);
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
function wrapBashCommand(command: string, timeoutSeconds: unknown): string | undefined {
	const wrap = readWrapSettings(process.env, verbosityOverride);
	if (ptyOverride) wrap.pty = ptyOverride;
	if (!wrap.enabled) return undefined;
	if (!busyboxAvailable(BIN_DIR)) return undefined;
	// A caller's deadline wins and is taken over one second earlier, so the applet owns it
	// and still prints the timeline. With no caller deadline the configured default applies
	// (120s unless PI_MANAGED_TOOLS_TIMEOUT says otherwise), which is what stops a hang from
	// costing the model minutes of silence.
	const asked = typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? timeoutSeconds : undefined;
	const budget = asked ? Math.max(0, asked - 1) : wrap.timeoutSeconds > 0 ? wrap.timeoutSeconds : undefined;
	return wrapCommand(command, {
		busybox: busyboxBinaryPath(BIN_DIR),
		shell: piShell(),
		verbosity: wrap.verbosity,
		pty: wrap.pty,
		extraEnv: wrap.extraEnv,
		rubyPrelude: ensureRubyPrelude(),
		timeoutSeconds: budget,
		// The silence watchdog rides with any deadline: idle=true is the hang signature.
		idleSeconds: budget !== undefined ? wrap.idleSeconds : undefined,
	});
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
	const wrap = readWrapSettings(process.env, verbosityOverride);
	if (!wrap.enabled) return "bash wrapper: off";
	if (!busyboxAvailable(BIN_DIR)) return "bash wrapper: on, but busybox is not installed";
	return `bash wrapper: on, verbosity ${wrap.verbosity}, pty ${wrap.pty}, ${wrappedCommands} command(s) wrapped this session`;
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
	return `bash wrapper verbosity: ${wrap.verbosity} (${describeVerbosity(wrap.verbosity)})`;
}

function environmentSection(): string {
	if (cachedEnvSection) return cachedEnvSection;
	const installed = readState(BIN_DIR)?.installed ?? {};
	const versions = ENV_HIGHLIGHTS.filter((id) => installed[id])
		.map((id) => `${MANAGED_TOOLS[id].binaryName} ${String(installed[id]).replace(/-.*$/, "")}`)
		.join(", ");
	const wrap = readWrapSettings(process.env, verbosityOverride);
	const wrapped = wrap.enabled
		? busyboxAvailable(BIN_DIR)
			? ` Every bash command runs inside a timestamped capture (\`busybox run --timestamps\`, ${describeVerbosity(wrap.verbosity)}),`
				+ " so each line comes back as \"[00000.012345789 out]\" or \"[00000.012349789 err]\" (nanosecond stamps) in true arrival order:"
				+ " read the offsets to tell a warning printed before a failure from one printed in a block at the end,"
				+ " and a burst sharing one timestamp is a writer that flushed at exit. The child runs under a split pseudo-terminal (stdout a tty, stderr a pipe), so `isatty()` is true and line-buffered programs report real intervals."
				+ " The `command` prefix runs one segment unwrapped for exact bytes (a checksum, a parser's input) — rarely worth it: it returns no timeline, no stream tags, no timing."
			: ""
		: "";
	// The applet directory is stated only when it exists: a claim that does not match
	// the PATH is worse than no claim, and the model is told not to probe.
	const applets =
		appletNames.length > 0
			? ` Then ${APPLET_DIR}, where ${appletNames.length} busybox applet names (xxd, hexdump, sha256sum,`
				+ " unzip, timeout, nproc, peek, waitfor, ...) are symlinks to the packaged busybox. `sed`, `grep`, `find`, `awk`,"
				+ " `tar` and `sh` are deliberately not shadowed: write `busybox sed ...` when busybox is wanted."
			: "";
	cachedEnvSection = [
		`Commands run under pi's own shell, with ${BIN_DIR} first on PATH, so the packaged`,
		`binaries are what run${versions ? ` (${versions})` : ""}.${applets}${wrapped} Invoke them by bare name;`,
		"write multi-step shell logic as busybox sh -c '...'. This is already established —",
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
				if (installedSomething(report)) integrateBusybox();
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

	pi.on("session_start", (_event, ctx) => {
		// Before the update check: PATH must be right even when nothing is downloaded.
		integrateBusybox();
		// Housekeeping: the wrapper writes a run directory per bash call. `run --prune`
		// composes with `--timestamps` again (fixed in 0.6.0), but the sweep is cheap and
		// also covers the paths and older builds where it does not.
		sweepRunArtifacts();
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
			options.promptGuidelines = [...current, ...ENV_GUIDELINES];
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
	/** Per-call notes for the tool_result hook, keyed by the call id both events carry. */
	const callNotes = new Map<string, string[]>();

	pi.on("tool_call", (event) => {
		if (!isToolCallEventType("bash", event)) return;
		if (settings.rewritePaths) {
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
		if (guardEnabled()) {
			const merge = detectTailMerge(event.input.command);
			if (merge && !hasOverride(event.input.command)) {
				callNotes.delete(event.toolCallId);
				return { block: true, reason: blockReason(merge) };
			}
		}
		// Then the timeline wrapper, on the rewritten text: here, because pi's per-call
		// timeout is in this event and the wrapper takes the deadline over one second
		// earlier. The result keeps the timeline (the model reads it); the bash renderer
		// strips it for the human.
		const wrapped = wrapBashCommand(event.input.command, event.input.timeout);
		// What this command hides from its own result: a discarded stream, a backgrounded
		// process, a declared merge, or the `command` escape. Stated on the result, the
		// model knows which parts of its picture are holes rather than facts.
		const notes = resultNotes(event.input.command, { escaped: !wrapped });
		if (notes.length > 0) {
			if (callNotes.size > 100) callNotes.clear();
			callNotes.set(event.toolCallId, notes);
		}
		if (wrapped) {
			event.input.command = wrapped;
			wrappedCommands++;
			// A long session runs hundreds of commands; sweeping only at startup would let
			// the artifact root grow for as long as the session lives.
			if (wrappedCommands % 25 === 0) sweepRunArtifacts();
		}
	});

	/**
	 * Append one line that says where the time went.
	 *
	 * The timeline already carries the offsets, but "8.4s total, silent 6.1s after the
	 * last line" is the sentence a reader actually needs, and it costs one line instead of
	 * asking the model to diff 300 timestamps. This runs on the *result*, so the model and
	 * the session keep it; the bash renderer strips it for the human, who has the duration
	 * in the footer already.
	 */
	pi.on("tool_result", (event) => {
		if (!isBashToolResult(event)) return;
		const wrap = readWrapSettings(process.env, verbosityOverride);
		const text = event.content
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("\n");
		const samples = parseTimeline(text);
		// A one-liner is not a timing problem: only a run long enough to have shape earns
		// the extra line.
		const extra: string[] = [];
		const summary = summarizeTiming(samples, parseDurationMs(text));
		if (summary) extra.push(summary);
		// A truncated view is only useful if the model can say what it wants next.
		const hint = truncationHint(text);
		if (hint) extra.push(hint);
		// A timeout must not be mistaken for a failure: say what happened and what to do.
		const notice = outcomeNotice(text, wrap.timeoutSeconds || undefined, wrap.idleSeconds || undefined);
		if (notice) extra.push(notice);
		// What the command hid from its own result: stated, so the model knows its
		// picture's holes instead of trusting a view that lost a stream.
		const callId = (event as { toolCallId?: string }).toolCallId;
		const notes = callId ? callNotes.get(callId) : undefined;
		if (notes) {
			callNotes.delete(callId as string);
			extra.push(...notes);
		}
		if (extra.length === 0) return;
		return { content: [...event.content, { type: "text", text: extra.join("\n") }] };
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
	 */
	pi.on("user_bash", (event) => {
		if (!readUserWrapEnabled()) return;
		const wrap = readWrapSettings(process.env, verbosityOverride);
		if (!wrap.enabled || !busyboxAvailable(BIN_DIR)) return;
		const wrapUser = (command: string) =>
			wrapCommand(command, {
				busybox: busyboxBinaryPath(BIN_DIR),
				shell: piShell(),
				verbosity: wrap.verbosity,
				pty: "split",
				passthrough: true,
				extraEnv: wrap.extraEnv,
				rubyPrelude: ensureRubyPrelude(),
			});
		if (!wrapUser(event.command)) return;
		const local = createLocalBashOperations();
		return {
			operations: {
				exec: (command: string, cwd: string, options: Parameters<BashOperations["exec"]>[2]) =>
					local.exec(wrapUser(command) ?? command, cwd, options),
			},
		};
	});

	pi.on("session_shutdown", () => {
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
			"'verbosity' sets how much of each bash command's timestamped output comes back for this session (quiet, normal, verbose, brief). " +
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
			"Wrap multi-step shell logic as busybox sh -c '...' — loops, pipelines, several statements — and use plain bash only for arrays, ${v^^} or mapfile.",
		],
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("status"),
				Type.Literal("update"),
				Type.Literal("reinstall"),
				Type.Literal("verbosity"),
				Type.Literal("pty"),
			]),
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
			if (params.action === "pty") {
				const message = setPty(params.pty ?? "");
				return {
					content: [{ type: "text", text: message }],
					details: undefined,
					isError: message.startsWith("unknown pty mode"),
				};
			}
			if (params.action === "verbosity") {
				const message = setVerbosity(params.verbosity ?? "");
				// The section quotes the verbosity, so it has to be rebuilt next turn.
				cachedEnvSection = undefined;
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
				if (installedSomething(report)) integrateBusybox();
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
				if (installedSomething(report)) integrateBusybox();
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
	// Re-register bash so the timeline can be shown to the model and hidden from the
	// human: pi's own runner executes, only the result renderer differs.
	registerTimelineBash(pi, { cwd: process.cwd() });

	pi.registerCommand("managed-tools", {
		description: `Show, update, or reinstall pi's managed binaries (${TOOL_LIST})`,
		handler: async (args, ctx) => {
			const [verb = "status", ...rest] = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
			if (verb === "pty") {
				ctx.ui.notify(setPty(rest[0] ?? ""), "info");
				return;
			}
			if (verb === "verbosity") {
				const message = setVerbosity(rest[0] ?? "");
				cachedEnvSection = undefined;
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
					if (installedSomething(report)) integrateBusybox();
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
					if (installedSomething(report)) integrateBusybox();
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
