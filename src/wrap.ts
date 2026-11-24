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
 * Every bash command, run through `busybox run --timestamps`.
 *
 * Why: concatenating stdout and stderr loses the only information that explains a
 * confusing log — the order. `run -t` prints one interleaved, dmesg-style line per
 * record with a microsecond offset and the stream it came from:
 *
 *     [   0.011354 out] ok 1
 *     [   0.066632 err] FAILED test_x
 *     [   0.128234 out] done
 *
 * So a model can tell "the warning came before the failure" from "the tool printed
 * warnings in a block at the end", and a burst of lines sharing one timestamp is
 * itself evidence of a buffered writer flushing at exit.
 *
 * The wrapper is deliberately transparent: the child's exit status is what the shell
 * returns, the command runs in the same shell, cwd and environment it would have
 * had, and stderr is still tagged `err` instead of being merged.
 *
 * Nothing here imports pi packages; the extension passes the binary path in.
 */

/** How much of a command's output comes back, and whether it is reduced. */
export type Verbosity = "quiet" | "normal" | "verbose" | "brief";

/**
 * Whether the child gets a pseudo-terminal, and how.
 *
 * `split` (the default) puts stdout on the pty and leaves stderr on a pipe. That is the
 * whole trick behind honest timing: libc line-buffers when stdout is a terminal, so a
 * Python/Node/Ruby/Java program emits each line as it happens instead of flushing the
 * lot at exit — and the timeline then shows the real intervals. stderr is unbuffered
 * whether or not it is a terminal, so keeping it on a pipe costs nothing and preserves
 * the `err` tag.
 *
 * `off` is the byte-exact, no-tty mode (`isatty()` is false, programs take their
 * non-interactive paths). `merged` gives 0/1/2 the same pty, which loses the stream tag
 * but is what a full-screen tool expects. `raw` adds `--pty-raw`, which switches the
 * line discipline off (no CR/NL translation, byte-exact beyond the canonical line
 * limit).
 */
export type PtyMode = "split" | "merged" | "raw" | "off";

export const PTY_MODES: readonly PtyMode[] = ["split", "merged", "raw", "off"];

export const VERBOSITIES: readonly Verbosity[] = ["quiet", "normal", "verbose", "brief"];

export interface WrapSettings {
	/** False when `PI_MANAGED_TOOLS_WRAP=off`: bash commands run untouched. */
	enabled: boolean;
	verbosity: Verbosity;
	/** Pseudo-terminal for the child; see PtyMode. */
	pty: PtyMode;
	/** Deadline applied when the caller gave none, in seconds; 0 means no deadline. */
	timeoutSeconds: number;
	/** Silence watchdog, in seconds; 0 means none. Rides with any deadline. */
	idleSeconds: number;
	/** Extra `NAME=VALUE` for the wrapped child, from `PI_MANAGED_TOOLS_EXTRA_ENV`. */
	extraEnv: Array<[string, string]>;
}

/**
 * Environment that makes common runtimes emit output as it happens.
 *
 * Only Python has a real switch for this. Go writes `os.Stdout` unbuffered (a
 * `bufio.Writer` in the program is not the environment's business), and neither Java's
 * `System.out` nor Ruby's `$stdout` can be un-buffered from outside the process — for
 * those the timeline is what tells you a writer only flushed at exit. What *is*
 * controllable everywhere is the noise around the records: colour, pagers, prompts.
 */
export const UNBUFFERED_ENV: ReadonlyArray<[string, string]> = [
	// Python: the one runtime with a documented switch, for stdout and stderr both.
	["PYTHONUNBUFFERED", "1"],
	["PYTHONIOENCODING", "utf-8"],
	// No __pycache__ writes: they add mtime churn to every run and never help here.
	["PYTHONDONTWRITEBYTECODE", "1"],
	// Colour and pager control: ANSI escapes make a timeline unreadable and a pager
	// can block forever with no TTY.
	["NO_COLOR", "1"],
	["CLICOLOR", "0"],
	["FORCE_COLOR", "0"],
	["TERM", "dumb"],
	["PAGER", "cat"],
	["GIT_PAGER", "cat"],
	["GIT_TERMINAL_PROMPT", "0"],
	["CARGO_TERM_COLOR", "never"],
	// A prompt on a package install would hang until the deadline.
	["DEBIAN_FRONTEND", "noninteractive"],
	// Build tools that print a progress bar (or a spinner) into a captured stream:
	// both are unusable in a timeline and unreadable to a model.
	["MAVEN_ARGS", "-B -ntp"],
	["GRADLE_OPTS", "-Dorg.gradle.console=plain -Dorg.gradle.daemon=false"],
];

/** `run` flags for each verbosity, on top of the always-present `--timestamps`. */
const LADDER: Record<Verbosity, { flags: string[]; timestamps: boolean }> = {
	// A short view: enough to see what happened, not enough to drown the answer.
	quiet: { flags: ["--max-bytes", "6000"], timestamps: true },
	normal: { flags: ["--max-bytes", "48000"], timestamps: true },
	verbose: { flags: ["--max-bytes", "200000"], timestamps: true },
	// `--brief` reduces repeats, and this build ignores it when `--timestamps` is set
	// (`run -t` takes the timeline branch first), so this mode drops the timing on
	// purpose: it is the answer for "this output is 40 000 lines of the same thing".
	brief: { flags: ["--max-bytes", "12000", "--brief", "both"], timestamps: false },
};

/**
 * `PI_MANAGED_TOOLS_USER_WRAP=off` (or 0/false/no) routes the human's `!` commands
 * through pi's plain local execution again; wrapping them is on by default.
 */
export function readUserWrapEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.PI_MANAGED_TOOLS_USER_WRAP ?? "").trim().toLowerCase();
	return !(raw === "0" || raw === "off" || raw === "false" || raw === "no");
}

/** `PI_MANAGED_TOOLS_WRAP=off` (or 0/false/no) turns the wrapper off entirely. */
export function readWrapSettings(env: NodeJS.ProcessEnv = process.env, override?: Verbosity): WrapSettings {
	const raw = (env.PI_MANAGED_TOOLS_WRAP ?? "").trim().toLowerCase();
	const disabled = raw === "0" || raw === "off" || raw === "false" || raw === "no";
	const requested = (override ?? (env.PI_MANAGED_TOOLS_VERBOSITY ?? "")).trim().toLowerCase();
	const verbosity = (VERBOSITIES as readonly string[]).includes(requested)
		? (requested as Verbosity)
		: "normal";
	return {
		enabled: !disabled,
		verbosity,
		pty: readPtyMode(env.PI_MANAGED_TOOLS_PTY),
		timeoutSeconds: readDefaultTimeout(env),
		idleSeconds: readIdleTimeout(env),
		extraEnv: parseExtraEnv(env.PI_MANAGED_TOOLS_EXTRA_ENV),
	};
}

/**
 * `PI_MANAGED_TOOLS_PTY`: `split` (default), `merged`/`on`, `raw`, or `off`.
 *
 * Anything unrecognised is the default, never a silent switch to a tty: a child that
 * sees a terminal behaves differently, so opting in has to be explicit.
 */
export function readPtyMode(raw: string | undefined): PtyMode {
	switch ((raw ?? "").trim().toLowerCase()) {
		case "off":
		case "0":
		case "false":
		case "no":
		case "none":
		case "pipe":
			return "off";
		case "merged":
		case "on":
		case "pty":
		case "yes":
		case "1":
			return "merged";
		case "raw":
			return "raw";
		default:
			return "split";
	}
}

/** The flag that gives the child a terminal, or undefined for a plain pipe. */
export function ptyFlags(mode: PtyMode): string[] {
	switch (mode) {
		case "merged":
			return ["--pty"];
		case "raw":
			return ["--pty-raw"];
		case "split":
			return ["--pty-split"];
		default:
			return [];
	}
}

/** `NAME=VALUE,NAME2=VALUE2` — commas brace values, so no comma survives inside one. */
export function parseExtraEnv(raw: string | undefined): Array<[string, string]> {
	const out: Array<[string, string]> = [];
	for (const pair of (raw ?? "").split(",")) {
		const trimmed = pair.trim();
		const eq = trimmed.indexOf("=");
		if (eq <= 0) continue;
		const name = trimmed.slice(0, eq).trim();
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
		out.push([name, trimmed.slice(eq + 1)]);
	}
	return out;
}

/**
 * Quote one argument for a POSIX shell, so the wrapper survives pi's own `bash -c`.
 *
 * Single quotes make every byte literal (newlines, `$`, backticks, `!`), and an
 * embedded quote becomes `'\''`: close, escaped quote, reopen.
 */
export function shellQuote(value: string): string {
	return `'${value.split("'").join(`'\\''`)}'`;
}

/**
 * Quote a value only when it needs quoting, so an emitted wrapper stays readable.
 *
 * An env value like `MAVEN_ARGS=-B -ntp` contains a space: left unquoted, the shell
 * splits it and busybox sees `-ntp` as an option. Values made only of safe characters
 * stay bare, so a logged wrapper can be read at a glance.
 */
export function shellValue(value: string): string {
	return /^[A-Za-z0-9_.:=+@/-]+$/.test(value) ? value : shellQuote(value);
}

/**
 * True when a command is already the wrapper (or a bare `busybox` call), so a second
 * pass over the same tool call cannot nest two timelines.
 */
export function isWrapped(command: string): boolean {
	const trimmed = command.trimStart();
	if (/^busybox\s/.test(trimmed)) return true;
	return /^'?[^'\s]*\/busybox'?\s+run\b/.test(trimmed);
}

/**
 * `command <cmd>` runs unwrapped, for byte-exact output (a JSON document, a checksum,
 * anything a prefix would corrupt). It is POSIX, so the escape costs nothing when
 * unused.
 *
 * The check accepts the builtin at the start of *any* segment, because the command
 * that reaches the hook is rarely the bare one: a model writes
 * `cd /repo && jq -r .a f.json`, and an escape that only worked as the very first word
 * would silently do nothing there (observed in the first live run).
 */
export function wantsRaw(command: string): boolean {
	return /(?:^|[;&|(\n])\s*command\s+\S/.test(command);
}

export interface WrapOptions {
	busybox: string;
	/** The shell pi itself would have used; the child keeps it, so `[[ ]]` still works. */
	shell: string;
	verbosity: Verbosity;
	/** Defaults to `off` so the tests here describe plain pipes; the extension passes its setting. */
	pty?: PtyMode;
	extraEnv?: Array<[string, string]>;
	/** Pi's own deadline for this call, in seconds; the wrapper takes it over, slightly earlier. */
	timeoutSeconds?: number;
	/** Silence watchdog in seconds; emitted with any deadline. */
	idleSeconds?: number;
	/** Path to the Ruby prelude; when it exists, RUBYOPT requires it so $stdout.sync is on. */
	rubyPrelude?: string;
	/** Skip the unbuffered environment (used by tests). */
	noEnv?: boolean;
	/**
	 * The human's view, for the `user_bash` path: the command's own bytes and nothing
	 * else — `-q` suppresses the run header and section markers, and no timeline is
	 * taken, because the reader is a person in the TUI, not a model reading tags.
	 * The capture still happens: artifacts land in the run directory for `busybox log`.
	 */
	passthrough?: boolean;
}

/**
 * Build the replacement command, or undefined when the command should run as written.
 *
 * The shape is `busybox run <flags> --env ... -- <shell> -c '<command>'`. `run` exits
 * with the child's status, so `&&`, `;` and `$?` behave exactly as before.
 */
export function wrapCommand(command: string, options: WrapOptions): string | undefined {
	if (!command.trim()) return undefined;
	if (isWrapped(command) || wantsRaw(command)) return undefined;

	const ladder = LADDER[options.verbosity];
	const env: Array<[string, string]> = options.noEnv ? [] : [...UNBUFFERED_ENV, ...(options.extraEnv ?? [])];
	// Only when the prelude is actually on disk: RUBYOPT pointing at a missing file makes
	// every ruby command fail to start.
	if (options.rubyPrelude) env.push(["RUBYOPT", `-r${options.rubyPrelude}`]);
	const parts = [shellQuote(options.busybox), "run"];
	if (options.passthrough) {
		// The human's view: header suppressed, no timeline, and the capture is still kept.
		parts.push("-q");
	} else {
		// ns stamps: 0.5.0-era us stamps could not tell two events in the same microsecond
		// apart, and the clock is ns anyway. Old captures (us) stay parsable everywhere.
		if (ladder.timestamps) parts.push("--timestamps", "--stamp-ns");
		parts.push(...ladder.flags);
	}
	// The terminal goes after the view flags: it changes how the child buffers, not what
	// the view means.
	parts.push(...ptyFlags(options.pty ?? "off"));
	// Every bash call leaves a run directory. `run` does not sweep by default, and a day
	// of wrapping everything leaves hundreds of them, so the wrapper keeps a short tail:
	// enough for the retrievals a session actually does, bounded for a long-lived machine.
	parts.push("--prune", String(RUN_RETENTION));
	if (options.timeoutSeconds !== undefined) {
		// Emitted verbatim: the caller decides the number. The extension pre-empts pi's own
		// deadline by a second before calling in, so the applet's deadline fires first and
		// still prints the timeline, instead of pi's SIGKILL printing nothing.
		parts.push("--timeout", String(Math.max(0, Math.floor(options.timeoutSeconds))));
		// The silence watchdog rides along with any deadline: `idle=true` in the result
		// is a hang signature, and it is what stops a raised deadline from meaning
		// "wait the full ten minutes for a command that died at second one".
		if (options.idleSeconds !== undefined && options.idleSeconds > 0) {
			parts.push("-W", String(options.idleSeconds));
		}
	}
	for (const [name, value] of env) parts.push("--env", shellValue(`${name}=${value}`));
	parts.push("--", shellQuote(options.shell), "-c", shellQuote(command));
	return parts.join(" ");
}

/** How many run directories a wrapped command keeps around for `busybox log`. */
export const RUN_RETENTION = 20;

/**
 * Default deadline for every wrapped command, in seconds.
 *
 * A model that hits a hanging command — a loop on a bad path, a server that never exits, a
 * prompt waiting on stdin — otherwise waits until the harness gives up, which can be
 * minutes of nothing. Two minutes is long enough for a real build step and short enough
 * that the model gets a *recoverable* answer instead of silence.
 */
export const DEFAULT_TIMEOUT_SECONDS = 120;

/**
 * The silence watchdog: kill after this many seconds without any output, whatever the
 * deadline is. A command that hangs silently — the stdin-pty trap, a socket, a lock —
 * reports `idle=true` instead of `timed_out=true`, so the notice can say "a hang, not
 * slow work". Inert when the deadline is shorter; valuable when a caller raises it.
 */
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 120;

/**
 * \`PI_MANAGED_TOOLS_TIMEOUT\` overrides it: seconds, or \`0\`/\`off\` for no deadline.
 *
 * A caller's own timeout always wins (pi passes one as the bash tool's \`timeout\`
 * parameter); this is only the default when nobody asked for one.
 */
/** `PI_MANAGED_TOOLS_IDLE=<seconds>` changes it; `0`/`off` removes the watchdog. */
export function readIdleTimeout(env: NodeJS.ProcessEnv = process.env): number {
	const raw = (env.PI_MANAGED_TOOLS_IDLE ?? "").trim().toLowerCase();
	if (raw === "0" || raw === "off" || raw === "false" || raw === "no" || raw === "none") return 0;
	const seconds = Number(raw);
	if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_IDLE_TIMEOUT_SECONDS;
	return seconds > 0 ? Math.floor(seconds) : DEFAULT_IDLE_TIMEOUT_SECONDS;
}

export function readDefaultTimeout(env: NodeJS.ProcessEnv = process.env): number {
	const raw = (env.PI_MANAGED_TOOLS_TIMEOUT ?? "").trim().toLowerCase();
	if (raw === "0" || raw === "off" || raw === "false" || raw === "no" || raw === "none") return 0;
	const seconds = Number(raw);
	if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_TIMEOUT_SECONDS;
	return seconds > 0 ? Math.floor(seconds) : DEFAULT_TIMEOUT_SECONDS;
}

/** The `command` escape, stated once for the prompt section and the skills. */
export const RAW_ESCAPE =
	"Prefix a command, or any `&&`/`;` segment of one, with `command ` to run it unwrapped — an escape for when a consumer needs exact bytes (a checksum, a parser), not the default: it returns no timeline, no stream tags, no timing.";

/** Plain-English meaning of each level, so choosing one is not a guess. */
export function describeVerbosity(level: Verbosity): string {
	switch (level) {
		case "quiet":
			return "timeline, 6 KB view";
		case "verbose":
			return "timeline, 200 KB view";
		case "brief":
			return "repeats collapsed, no timeline";
		default:
			return "timeline, 48 KB view";
	}
}

/**
 * Ruby has no environment variable for `$stdout.sync`, but `RUBYOPT` is inherited by
 * every ruby process, so a two-line prelude sets it for the whole tree.
 *
 * This is the only way to un-buffer Ruby from outside the program; Go's `os.Stdout` is
 * already unbuffered (a `bufio.Writer` inside the program is not ours to fix) and
 * Java's `System.out` has no such switch at all.
 */
export const RUBY_PRELUDE = "$stdout.sync = true\n$stderr.sync = true\n";

/** File name of the Ruby prelude, written next to the bin directory. */
export const RUBY_PRELUDE_NAME = "pi-unbuffer.rb";
