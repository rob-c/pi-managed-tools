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
	/** Set the variables that switch runtimes' output buffering off (STREAM_ENV and the preludes). */
	unbuffer: boolean;
	/** Also preload `stdbuf`'s library on Linux, so C-stdio programs line-buffer there too. */
	preload: boolean;
	/** Extra `NAME=VALUE` for the wrapped child, from `PI_MANAGED_TOOLS_EXTRA_ENV`. */
	extraEnv: Array<[string, string]>;
}

/**
 * Environment that makes a runtime write each line when it prints it.
 *
 * It matters wherever a program's stdout is not the terminal: a stage inside a pipeline
 * (`cmd | tee log`, `cmd | grep x`), output sent to a file a later call reads
 * (`server > srv.log &`), or `PI_MANAGED_TOOLS_PTY=off`. There a runtime that
 * block-buffers holds its lines until 4-64 KB have piled up or it exits, and every
 * offset the timeline shows is then the flush, not the event.
 *
 * Measured with a probe per runtime (print, wait a second, print; stdout a pipe), on
 * macOS 27 and Debian 12:
 *
 *   live with no help   sh builtins, Node, Deno, Bun, PHP, Tcl, R, Java, Elixir, Go,
 *                       Rust, C++ iostream, Lua 5.4, make
 *   fixed here          Python, Ruby, Perl, LuaJIT — and on macOS every C-stdio program:
 *                       compiled C and Swift, grep, sed, awk, cut, tr, jq
 *   fixed by a preload  the same C-stdio programs on Linux (glibc has no variable for
 *                       it): `stdbuf`'s library, off unless asked for, see STDBUF_LIBS
 *   not fixable         Haskell (GHC) on a pipe, OCaml's Printf, mawk's input buffer
 *
 * Stderr needed nothing in any of them but OCaml's Printf.
 */
export const STREAM_ENV: ReadonlyArray<[string, string]> = [
	// Python: stdout and stderr both, for the whole process tree.
	["PYTHONUNBUFFERED", "1"],
	// macOS and FreeBSD libc: line-buffer whatever is on descriptor 1 (setvbuf(3),
	// ENVIRONMENT). One variable covers every C-stdio program, which is most of a
	// pipeline. glibc and musl ignore it.
	["STDBUF1", "L"],
	// Foundation: unbuffered stdout for a Swift or Objective-C program.
	["NSUnbufferedIO", "YES"],
];

/**
 * `LUA_INIT`, run by the standalone interpreter before the script: line-buffer stdout.
 *
 * A long-bracket string, so the snippet carries no quote of either kind and survives the
 * double-quoted `${LUA_INIT:-…}` it is emitted in. Only used when the person has no
 * `LUA_INIT` of their own.
 */
export const LUA_INIT = "io.stdout:setvbuf[[line]]";

/** The rest of the wrapper's environment: encoding, colour, pagers, prompts. */
export const QUIET_ENV: ReadonlyArray<[string, string]> = [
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
	// A prompt on a package install cannot be answered: stdin is empty.
	["DEBIAN_FRONTEND", "noninteractive"],
];

/**
 * Option lists a build tool reads from the environment, added to whatever is there.
 *
 * Both tools print a progress bar (or a spinner) into a captured stream, unusable in a
 * timeline. They are appended, never assigned: a `GRADLE_OPTS=-Xmx4g` the person's build
 * depends on has to survive the wrapper (it did not, when these were assigned).
 */
export const TOOL_OPTIONS_ENV: ReadonlyArray<[string, string]> = [
	["MAVEN_ARGS", "-B -ntp"],
	["GRADLE_OPTS", "-Dorg.gradle.console=plain -Dorg.gradle.daemon=false"],
];

/** Every plain assignment the wrapper makes with buffering switched off, in the order emitted. */
export const UNBUFFERED_ENV: ReadonlyArray<[string, string]> = [...STREAM_ENV, ...QUIET_ENV];

/**
 * Where GNU coreutils keeps `stdbuf`'s preload library, by distribution.
 *
 * glibc reads no variable for stdio buffering, so on Linux the only way to line-buffer a
 * C-stdio program from outside is the way `stdbuf -oL` does it: `LD_PRELOAD` this library
 * and set `_STDBUF_O=L`. It is not on by default, because a preload reaches every dynamic
 * program the command starts — an AddressSanitizer build refuses to run unless its own
 * runtime is first in that list.
 */
export const STDBUF_LIBS: readonly string[] = [
	"/usr/libexec/coreutils/libstdbuf.so",
	"/usr/lib/x86_64-linux-gnu/coreutils/libstdbuf.so",
	"/usr/lib/aarch64-linux-gnu/coreutils/libstdbuf.so",
	"/usr/lib/coreutils/libstdbuf.so",
	"/usr/lib64/coreutils/libstdbuf.so",
];

/** `run` flags for each verbosity, on top of the always-present `--timestamps`. */
const LADDER: Record<Verbosity, { flags: string[]; timestamps: boolean }> = {
	// A short view: enough to see what happened, not enough to drown the answer.
	quiet: { flags: ["--max-bytes", "6000"], timestamps: true },
	normal: { flags: ["--max-bytes", "48000"], timestamps: true },
	// The most pi passes on: its bash tool keeps the LAST 50 KB (or 2000 lines) of
	// whatever a command printed. At 200 KB the model was handed the tail end of the
	// view with the `run=` header cut off (measured with pi's own truncateTail), so a
	// bigger number here was a smaller, headless view in practice.
	verbose: { flags: ["--max-bytes", "49000"], timestamps: true },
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

/**
 * `PI_MANAGED_TOOLS_USER_STDIN=off` (or 0/false/no) runs the human's `!` commands the way
 * they ran before: stdin empty, output shown when the command exits. On by default: a
 * `!` command's output is shown as it arrives and what the person types reaches it.
 */
export function readUserStdinEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.PI_MANAGED_TOOLS_USER_STDIN ?? "").trim().toLowerCase();
	return !(raw === "0" || raw === "off" || raw === "false" || raw === "no");
}

/**
 * How long a `!` command may wait for the person to type, in seconds, before it is
 * stopped.
 *
 * Longer than the 120s deadline a model's command gets, on purpose: that one bounds a
 * program, this one bounds a person, who may be reading the question, finding a password
 * or simply away from the keyboard for a moment. It only runs while the command is taken
 * to be waiting on its input (the dialog is open), never while it is working.
 */
export const DEFAULT_STDIN_TIMEOUT_SECONDS = 300;

/** `PI_MANAGED_TOOLS_STDIN_TIMEOUT=<seconds>` changes it; `0`/`off` waits for as long as it takes. */
export function readStdinTimeout(env: NodeJS.ProcessEnv = process.env): number {
	const raw = (env.PI_MANAGED_TOOLS_STDIN_TIMEOUT ?? "").trim().toLowerCase();
	if (raw === "0" || raw === "off" || raw === "false" || raw === "no" || raw === "none") return 0;
	const seconds = Number(raw);
	if (raw === "" || !Number.isFinite(seconds) || seconds < 0) return DEFAULT_STDIN_TIMEOUT_SECONDS;
	return Math.floor(seconds);
}

/**
 * The knobs a `managedTools` block in pi's settings may set, and the variable each one is.
 *
 * Every switch of this package was an environment variable only, which is the wrong home
 * for something a person sets once: it has to be exported before pi starts, in every
 * shell. pi's settings file (global or project) is where such things live.
 */
export const SETTINGS_KEYS: Readonly<Record<string, string>> = {
	wrap: "PI_MANAGED_TOOLS_WRAP",
	verbosity: "PI_MANAGED_TOOLS_VERBOSITY",
	headlessVerbosity: "PI_MANAGED_TOOLS_HEADLESS_VERBOSITY",
	pty: "PI_MANAGED_TOOLS_PTY",
	timeout: "PI_MANAGED_TOOLS_TIMEOUT",
	idle: "PI_MANAGED_TOOLS_IDLE",
	guard: "PI_MANAGED_TOOLS_GUARD",
	unbuffer: "PI_MANAGED_TOOLS_UNBUFFER",
	preload: "PI_MANAGED_TOOLS_PRELOAD",
	extraEnv: "PI_MANAGED_TOOLS_EXTRA_ENV",
	userWrap: "PI_MANAGED_TOOLS_USER_WRAP",
	userStdin: "PI_MANAGED_TOOLS_USER_STDIN",
	stdinTimeout: "PI_MANAGED_TOOLS_STDIN_TIMEOUT",
	compactStamps: "PI_MANAGED_TOOLS_COMPACT_STAMPS",
	compactHeader: "PI_MANAGED_TOOLS_COMPACT_HEADER",
	ageOut: "PI_MANAGED_TOOLS_AGE_OUT",
	live: "PI_MANAGED_TOOLS_LIVE",
	rewrite: "PI_MANAGED_TOOLS_REWRITE",
};

/**
 * Take `managedTools` from pi's settings as defaults *under* the environment.
 *
 * Written into this process's environment, and only where a variable is not already set:
 * every reader in the package then sees one source, an exported variable still wins for
 * one run, and nothing has to be threaded through. `true`/`false` become `on`/`off`.
 * Returns the names it set.
 */
/** The variables `applySettings` itself set in an environment, so that it can take them back. */
const OWNED_BY_SETTINGS = new WeakMap<NodeJS.ProcessEnv, Set<string>>();

export function applySettings(settings: unknown, env: NodeJS.ProcessEnv = process.env): string[] {
	// What an earlier call put there is taken back first. "Only where a variable is not
	// already set" protected a person's own export, and also this function's own previous
	// value — so a `verbosity` changed in the settings file, or removed from it, never took
	// effect in a later session of the same process.
	const owned = OWNED_BY_SETTINGS.get(env) ?? new Set<string>();
	OWNED_BY_SETTINGS.set(env, owned);
	for (const name of owned) delete env[name];
	owned.clear();
	const block = (settings as { managedTools?: unknown } | undefined)?.managedTools;
	if (typeof block !== "object" || block === null) return [];
	const applied: string[] = [];
	for (const [key, name] of Object.entries(SETTINGS_KEYS)) {
		const value = (block as Record<string, unknown>)[key];
		if (value === undefined || value === null) continue;
		if ((env[name] ?? "").trim() !== "") continue;
		if (typeof value === "boolean") env[name] = value ? "on" : "off";
		else if (typeof value === "number" && Number.isFinite(value)) env[name] = String(value);
		else if (typeof value === "string" && value.trim() !== "") env[name] = value;
		else continue;
		applied.push(name);
		owned.add(name);
	}
	return applied;
}

/** An on/off variable: unset or unrecognised leaves the fallback. */
export function readSwitch(raw: string | undefined, fallback: boolean): boolean {
	const value = (raw ?? "").trim().toLowerCase();
	if (value === "1" || value === "on" || value === "true" || value === "yes") return true;
	if (value === "0" || value === "off" || value === "false" || value === "no") return false;
	return fallback;
}

/**
 * Effective verbosity for a headless (`!ctx.hasUI`) session when the caller did not set
 * an explicit `PI_MANAGED_TOOLS_VERBOSITY` or session override.
 *
 * `PI_MANAGED_TOOLS_HEADLESS_VERBOSITY` overrides it (`quiet`, `normal`, `verbose`, `brief`,
 * or `off`/`none` to keep the normal default). Unset defaults to `brief` when the binary
 * supports `timeline-brief`, otherwise `normal`.
 */
export function readHeadlessVerbosity(
	env: NodeJS.ProcessEnv = process.env,
	hasTimelineBrief = false,
): Verbosity | undefined {
	if ((env.PI_MANAGED_TOOLS_VERBOSITY ?? "").trim() !== "") return undefined;
	const raw = (env.PI_MANAGED_TOOLS_HEADLESS_VERBOSITY ?? "").trim().toLowerCase();
	if (raw === "off" || raw === "none" || raw === "0" || raw === "false") return undefined;
	if ((VERBOSITIES as readonly string[]).includes(raw)) return raw as Verbosity;
	return hasTimelineBrief ? "brief" : undefined;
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
		unbuffer: readSwitch(env.PI_MANAGED_TOOLS_UNBUFFER, true),
		preload: readSwitch(env.PI_MANAGED_TOOLS_PRELOAD, false),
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
 * Applets that only *start another command*: `busybox sh -c '…'` is the model's own
 * script in a different shell, not a busybox result to read.
 *
 * These used to count as "already wrapped" along with every other `busybox …` call, and
 * the per-turn guidelines recommend `busybox sh -c` for multi-step logic — so exactly the
 * longest commands ran with no timeline, no deadline and no silence watchdog (pi has no
 * default timeout of its own).
 */
const RUNNER_APPLETS: readonly string[] = ["sh", "ash", "hush", "env", "timeout", "nice", "nohup", "time"];

/**
 * True when a command is already the wrapper, or a direct `busybox <applet>` call whose
 * output is the applet's own record (`run`, `log`, `peek`, `json`, …), so a second pass
 * over the same tool call cannot nest two timelines or re-tag a capture being read back.
 *
 * A direct call to a runner applet is not that: it is wrapped like any other command.
 */
export function isWrapped(command: string): boolean {
	const cleaned = command.trimStart().replace(/^unset\s+BUSYBOX_RUN_DIR\s*;\s*/, "");
	const match = /^(?:busybox|'[^']*\/busybox'|[^'\s]*\/busybox)\s+(\S+)/.exec(cleaned);
	if (match === null || RUNNER_APPLETS.includes(match[1] as string)) return false;
	// One applet call only: `busybox waitfor … && npm test` is the model's own script.
	const bare = cleaned.replace(/'\\''/g, "").replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\[\s\S])*"/g, '""').trim();
	return !/[;&|\n]/.test(bare);
}

/** Return a shallow copy of `env` with inherited `BUSYBOX_RUN_DIR` removed for nested runs. */
export function scrubRunEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const copy: NodeJS.ProcessEnv = { ...env };
	delete copy.BUSYBOX_RUN_DIR;
	return copy;
}

/** What a command ends with to come back unwrapped. Spelled like the guard's `# pitime-safe`. */
export const RAW_MARKER = "# pitime-raw";

/**
 * True when the command asks, in so many words, to run outside the wrapper.
 *
 * The escape used to be the shell's own `command` builtin at the start of any segment,
 * and it was taken far more often by accident than on purpose. Measured on real sessions:
 *
 * - `cd repo && … && command cat inv/__init__.py` — a model bypassing an alias, the
 *   ordinary reason anyone writes `command`. 4 of 13 bash calls in one session lost their
 *   timeline this way, one of them the call that ran the test suite.
 * - `command -v jq` — the lookup this package's own skill recommends.
 * - `grep -n "a\|command prefix" f` — the word inside a quoted pattern, after a `|`.
 *
 * And it was never needed for what it was documented for. A pipe into `jq`, a redirect,
 * a checksum: everything *inside* a command already sees exact bytes. Only the result
 * that is read back carries the offsets. So `command x` is now nothing but the builtin —
 * it runs wrapped like any other command — and the escape is a comment nobody writes by
 * accident. Quoted text and heredoc bodies are not looked at.
 */
export function wantsRaw(command: string): boolean {
	const bare = command
		.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g, "")
		.replace(/'[^']*'/g, "''")
		.replace(/"(?:[^"\\]|\\[\s\S])*"/g, '""');
	return /(?:^|\s)#\s*pitime-raw\b/.test(bare);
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
	/** Folder holding the Perl prelude; when it exists, PERL5OPT loads it so `$|` is on. */
	perlPrelude?: string;
	/** `stdbuf`'s preload library, when one was found and the person asked for it (Linux). */
	stdbufLib?: string;
	/** False leaves every runtime's buffering as it is: no STREAM_ENV, no prelude, no preload. */
	unbuffer?: boolean;
	/**
	 * False for a build without `run --stamp-ns` (before 0.6.0): the caller reads the
	 * binary's own feature list, and an older build is never handed a flag it does not know.
	 */
	stampNs?: boolean;
	/**
	 * Have the guest shell leave two facts in the run's folder when it exits: its final
	 * directory and the statuses of its last pipeline. They replace guesses on the result
	 * ("the command's own status is unknown") with what happened. See REPORT_TRAP.
	 */
	reportShell?: boolean;
	/** Skip the unbuffered environment (used by tests). */
	noEnv?: boolean;
	/**
	 * The human's view, for the `user_bash` path: the command's own bytes and nothing
	 * else — `-q` suppresses the run header and section markers, and no timeline is
	 * taken, because the reader is a person in the TUI, not a model reading tags.
	 * The capture still happens: artifacts land in the run directory for `busybox log`.
	 */
	passthrough?: boolean;
	/**
	 * Where the guest's stdin comes from (`run --stdin`): a file, or a named pipe another
	 * process writes to as a person types. Without it the guest reads end-of-file at once,
	 * because pi starts every command with its own stdin closed.
	 */
	stdinFile?: string;
	/**
	 * A private artifact root (`run --dir`) holding this one run, so its capture files
	 * can be followed while the command runs. The caller removes it afterwards, which is
	 * why no `--prune` is emitted with it.
	 */
	artifactDir?: string;
	/**
	 * Direct artifact directory (`run --run-dir`), skipping `R<n>` allocation.
	 */
	runDir?: string;
	/**
	 * 0600 control FIFO (`run --ctl PATH`) for delivering live stdin, eof, signals and PTY resize.
	 */
	ctlFile?: string;
	/**
	 * A line for the very front of the guest script (live.ts: it tells the host which run
	 * folder is this command’s, so a person can watch the capture while it runs).
	 */
	livePrelude?: string;
	/**
	 * Path handed to `run --ready-file`: `run` atomically writes `run/dir/pgid` once started,
	 * eliminating the need for `livePrelude`.
	 */
	readyFile?: string;
	/**
	 * True when the build supports combining `--timestamps` with `--brief` (`timeline-brief`).
	 * When enabled, `verbosity: "brief"` keeps timestamps while collapsing repeats.
	 */
	timelineBrief?: boolean;
	/**
	 * Native age-gated pruning (`run --prune N --prune-age SECS`), safe across concurrent sessions.
	 * Emitted only when both are positive and no private `artifactDir` is set.
	 */
	pruneKeep?: number;
	pruneAgeSeconds?: number;
	/** Use 0.8.2+ `run --compact-header` (single-line summary header). */
	compactHeader?: boolean;
	/** Use 0.8.2+ `run --stamp compact` (native C burst collapse to `[= out]` / `[= err]`). */
	compactStamps?: boolean;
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
	const env = options.noEnv ? [] : envFlags(options);
	const parts = [shellQuote(options.busybox), "run"];
	if (options.passthrough) {
		// The human's view: header suppressed, no timeline, and the capture is still kept.
		parts.push("-q");
	} else {
		// ns stamps: 0.5.0-era us stamps could not tell two events in the same microsecond
		// apart, and the clock is ns anyway. Old captures (us) stay parsable everywhere.
		const useTimeline = ladder.timestamps || (options.verbosity === "brief" && options.timelineBrief === true);
		if (useTimeline) {
			parts.push("--timestamps");
			if (options.compactStamps === true) parts.push("--stamp", "compact");
			else if (options.stampNs !== false) parts.push("--stamp-ns");
			if (options.compactHeader === true) parts.push("--compact-header");
		}
		parts.push(...ladder.flags);
	}
	// The terminal goes after the view flags: it changes how the child buffers, not what
	// the view means.
	parts.push(...ptyFlags(options.pty ?? "off"));
	if (options.runDir) {
		parts.push("--run-dir", shellQuote(options.runDir));
	} else if (options.artifactDir) {
		parts.push("--dir", shellQuote(options.artifactDir));
	} else if (
		options.pruneKeep !== undefined &&
		options.pruneKeep > 0 &&
		options.pruneAgeSeconds !== undefined &&
		options.pruneAgeSeconds > 0
	) {
		// Age-gated native pruning: safe across concurrent sessions because recent runs are kept.
		parts.push("--prune", String(Math.floor(options.pruneKeep)), "--prune-age", String(Math.floor(options.pruneAgeSeconds)));
	}
	if (options.readyFile && !options.passthrough) parts.push("--ready-file", shellQuote(options.readyFile));
	if (options.ctlFile) parts.push("--ctl", shellQuote(options.ctlFile));
	if (options.stdinFile) parts.push("--stdin", shellQuote(options.stdinFile));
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
	for (const flag of env) parts.push("--env", flag);
	const prelude = options.reportShell && !options.passthrough ? reportTrap(options.shell) : "";
	const live = options.livePrelude && !options.passthrough ? options.livePrelude : "";
	parts.push("--", shellQuote(options.shell), "-c", shellQuote(live + prelude + command));
	// Clear any inherited BUSYBOX_RUN_DIR from an outer wrapped shell before launching
	// `busybox run` (which exports its own fresh BUSYBOX_RUN_DIR for the inner child).
	return `${options.noEnv ? "" : "unset BUSYBOX_RUN_DIR; "}${parts.join(" ")}`;
}

/** The file, in the run's own folder, where the guest leaves its last pipeline's statuses. */
export const PIPESTATUS_FILE = "pipestatus";
/** The file `run` itself names (`$BUSYBOX_RUN_CWD`) for the guest's final directory. */
export const CWD_FILE = "cwd";

/**
 * The array a shell keeps the last pipeline's statuses in, or undefined for a shell that
 * keeps none.
 *
 * bash calls it `PIPESTATUS`; zsh calls it `pipestatus`, and `PIPESTATUS` is simply unset
 * there. The trap used to read `PIPESTATUS` in both: measured under zsh 5.9, every case
 * came back empty (`false | seq 1 100000 | head -1` → `PIPESTATUS=[]`,
 * `pipestatus=[1 141 0]`), an empty line was written, the reader rejected it, and the
 * result silently fell back to "its own status is unknown" — no error, just no fact.
 * Anything else (`sh` may be dash, where `${X[*]}` is a syntax error) gets no array at all.
 */
export function pipestatusArray(shell: string): "PIPESTATUS" | "pipestatus" | undefined {
	if (/(?:^|\/)bash$/.test(shell)) return "PIPESTATUS";
	if (/(?:^|\/)zsh$/.test(shell)) return "pipestatus";
	return undefined;
}

/**
 * An EXIT trap that leaves two facts in the run's folder: the final directory and, under
 * bash or zsh, the exit status of every stage of the last pipeline.
 *
 * `run` hands the guest `$BUSYBOX_RUN_DIR` (its own folder), so nothing has to be passed
 * in. On the command's own first line, never a line of its own: a prelude line would
 * shift every line number the shell reports. `PIPESTATUS` is read before anything else in
 * the trap can overwrite it. A command that sets its own EXIT trap replaces this one, and
 * a syntax error never reaches it — both simply leave no facts, and the result falls back
 * to saying what it cannot know.
 *
 * Measured cost: about 4 ms a call.
 */
export function reportTrap(shell: string): string {
	const array = pipestatusArray(shell);
	const status = array ? `{ __pt_ps="\${${array}[*]}"; } 2>/dev/null; ` : "";
	const write = array ? ` printf "%s\\n" "$__pt_ps" >"$BUSYBOX_RUN_DIR/${PIPESTATUS_FILE}";` : "";
	return `trap '${status}if [ -n "\${BUSYBOX_RUN_DIR:-}" ]; then pwd -P >"$BUSYBOX_RUN_DIR/${CWD_FILE}";${write} fi 2>/dev/null' EXIT; `;
}

/** A value made literal inside a shell's double quotes. */
function inDoubleQuotes(value: string): string {
	return value.replace(/[\\"$`]/g, "\\$&");
}

/**
 * The `NAME=VALUE` arguments of the wrapper's environment, each quoted for the shell.
 *
 * Four ways a variable meets what the person already has, because one rule does not fit:
 *
 * - assigned: a switch with one right value here (`PYTHONUNBUFFERED=1`, `TERM=dumb`);
 * - appended: an option list, where theirs must survive and ours comes last
 *   (`"RUBYOPT=${RUBYOPT:+$RUBYOPT }-r…"`) — `RUBYOPT`, `PERL5OPT`, `MAVEN_ARGS`,
 *   `GRADLE_OPTS`;
 * - only if unset: a snippet that cannot be merged with another (`LUA_INIT`);
 * - joined with a colon: a path list (`LD_PRELOAD`).
 *
 * The merging forms are double-quoted so the shell that runs the wrapper expands them —
 * pi's own `bash -c`. The person's extra environment comes last, and the last assignment
 * of a name wins.
 */
function envFlags(options: WrapOptions): string[] {
	const isUnbuffered = options.unbuffer !== false;
	const assign = ([name, value]: readonly [string, string]) => shellValue(`${name}=${value}`);
	const append = (name: string, value: string) => `"${name}=\${${name}:+$${name} }${inDoubleQuotes(value)}"`;
	const flags: string[] = [];
	if (isUnbuffered) flags.push(...STREAM_ENV.map(assign));
	flags.push(...QUIET_ENV.map(assign));
	for (const [name, value] of TOOL_OPTIONS_ENV) flags.push(append(name, value));
	if (isUnbuffered) {
		flags.push(`"LUA_INIT=\${LUA_INIT:-${inDoubleQuotes(LUA_INIT)}}"`);
		// Each only when its file is actually on disk: an option naming a missing file
		// makes every ruby, or every perl, fail to start.
		if (options.rubyPrelude) flags.push(append("RUBYOPT", `-r${options.rubyPrelude}`));
		if (options.perlPrelude) flags.push(append("PERL5OPT", `-I${options.perlPrelude} -M${PERL_PRELUDE_MODULE}`));
		if (options.stdbufLib) {
			flags.push(`"LD_PRELOAD=\${LD_PRELOAD:+$LD_PRELOAD:}${inDoubleQuotes(options.stdbufLib)}"`, assign(["_STDBUF_O", "L"]));
		}
	}
	flags.push(...(options.extraEnv ?? []).map(assign));
	return flags;
}

/**
 * How many run directories are always kept for `busybox log`, whatever their age.
 *
 * The root is shared by every session on the machine, so the number has to cover all of
 * them at once; a run beyond it is only removed once it is also older than RUN_MIN_AGE_MS.
 */
export const RUN_RETENTION = 200;
/** A run younger than this is never swept: a session may still be pointed at it. */
export const RUN_MIN_AGE_MS = 2 * 60 * 60 * 1000;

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
/**
 * The silence watchdog for one call, or undefined to leave it off.
 *
 * `run --idle-timeout` first meant "no output for N seconds" and nothing else (read in
 * run.c: the deadline is pushed back only when bytes arrive from the child). So silent work
 * died like a hang — measured, a loop that had used 2961 ms of CPU in 3038 ms was killed as
 * idle, and so was a command whose output went to a file. A build with the `idle-cpu`
 * feature also reads the process group's CPU time and leaves anything that is computing
 * alone; there the watchdog is always safe to arm.
 *
 * On a build without it, a caller who asked for a deadline longer than the watchdog's
 * window has said the command is long, and silence inside that window is not evidence of
 * anything: the watchdog stays off and the deadline alone decides. With no deadline asked
 * for, the default deadline is no longer than the window, so arming it changes nothing.
 */
export function idleSecondsFor(options: {
	idleSeconds: number;
	askedSeconds?: number;
	isCpuAware: boolean;
	/**
	 * The command is a *wait* — a long `sleep`, say — not silent work. Silence from a wait
	 * says nothing about progress, so the watchdog stays armed whatever deadline was asked
	 * for: a `sleep 1500` that a caller wrapped in a 1800 s deadline should die at the
	 * window, not hold the turn for 25 minutes.
	 */
	looksLikeWait?: boolean;
	/**
	 * The command delegates work to an external daemon or remote service (e.g. `docker build`,
	 * `podman build`, `gh run watch`), where local process-group CPU stays ~0 even while real
	 * work is progressing. Let the deadline govern instead of falsely killing as IDLE.
	 */
	isExternalWork?: boolean;
}): number | undefined {
	if (!(options.idleSeconds > 0)) return undefined;
	if (options.looksLikeWait) return options.idleSeconds;
	if (options.isExternalWork) return undefined;
	if (options.isCpuAware) return options.idleSeconds;
	if (options.askedSeconds !== undefined && options.askedSeconds > options.idleSeconds) return undefined;
	return options.idleSeconds;
}

const EXTERNAL_WORK =
	/(?:^|[\s;&|("'])(?:docker\s+(?:compose\s+)?(?:build|pull|push|exec)|podman\s+(?:build|pull|push|exec)|gh\s+run\s+watch|pi-run\s+(?:task|fan|repair|follow|check|scout)\b|(?:pi|claude|agy)\s+(?:-p|--print|--mode\s+json)\b)(?:[\s;&|)]|$)/;

/** True when a command delegates work outside the local process group (Docker daemon, CI watch, nested agent CLIs). */
export function isExternalWorkCommand(command: string): boolean {
	return EXTERNAL_WORK.test(command);
}

/**
 * The deadline a known long runner gets when nobody asked for one.
 *
 * Measured over 24 h: 53 calls were killed by the default 120 s, and they were real work —
 * `timeout 1800 … -m pytest`, `git stash push`, an append to a test file. The default exists
 * to stop hangs, not test suites, so a command whose text names a runner starts from ten
 * minutes instead.
 */
export const LONG_COMMAND_SECONDS = 600;

const LONG_RUNNER =
	/(?:^|[\s;&|=(\"'])(?:pytest|py\.test|tox|nox|cargo\s+(?:test|build|check|bench)|go\s+(?:test|build|vet)|npm\s+(?:test|run\s+build|ci)|yarn\s+(?:test|build)|pnpm\s+(?:test|build)|node\s+--test|docker\s+(?:compose\s+)?build|podman\s+build|jest|vitest|mocha|rspec|rake|ctest|cmake|make|bazel|gradle|mvn|dotnet\s+(?:test|build|publish|restore)|(?:\.\/)?build(?:-all)?\.sh|uv\s+(?:sync|run)|pi-run\s+(?:task|fan|repair|follow|check|scout)\b|(?:pi|claude|agy)\s+(?:-p|--print|--mode\s+json)\b|sphinx-build|mkdocs\s+build|mypy|ruff\s+check|tsc\b)(?:[\s;&|)]|$)/;

/** The longer baseline for a command that names a test/build runner, else undefined. */
export function longCommandSeconds(command: string): number | undefined {
	return LONG_RUNNER.test(command) ? LONG_COMMAND_SECONDS : undefined;
}

/** `PI_MANAGED_TOOLS_IDLE=<seconds>` changes it; `0`/`off` removes the watchdog. */
export function readIdleTimeout(env: NodeJS.ProcessEnv = process.env): number {
	const raw = (env.PI_MANAGED_TOOLS_IDLE ?? "").trim().toLowerCase();
	if (raw === "0" || raw === "off" || raw === "false" || raw === "no" || raw === "none") return 0;
	const seconds = Number(raw);
	if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_IDLE_TIMEOUT_SECONDS;
	// Rounded up: 0.5 used to floor to 0, and 0 means "no watchdog".
	return seconds > 0 ? Math.max(1, Math.ceil(seconds)) : DEFAULT_IDLE_TIMEOUT_SECONDS;
}

export function readDefaultTimeout(env: NodeJS.ProcessEnv = process.env): number {
	const raw = (env.PI_MANAGED_TOOLS_TIMEOUT ?? "").trim().toLowerCase();
	if (raw === "0" || raw === "off" || raw === "false" || raw === "no" || raw === "none") return 0;
	const seconds = Number(raw);
	if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_TIMEOUT_SECONDS;
	// Rounded up: 0.5 used to floor to 0, and 0 means "no deadline".
	return seconds > 0 ? Math.max(1, Math.ceil(seconds)) : DEFAULT_TIMEOUT_SECONDS;
}

/**
 * The escape, stated once. It is not put in front of the model every turn: an escape that
 * is advertised is an escape that is taken, and what it is for almost never happens.
 */
export const RAW_ESCAPE =
	"What runs inside a command already sees exact bytes — a pipe into `jq`, a redirect, a checksum; only the result read back carries the offsets, and `command x` is just the shell builtin, wrapped like anything else. Ending a command with `# pitime-raw` returns that one result unwrapped: no timeline, no stream tags, no timing. Almost never needed.";

/** Plain-English meaning of each level, so choosing one is not a guess. */
export function describeVerbosity(level: Verbosity, timelineBrief = false): string {
	switch (level) {
		case "quiet":
			return "timeline, 6 KB view";
		case "verbose":
			return "timeline, 49 KB view (the most pi passes on)";
		case "brief":
			return timelineBrief ? "timeline with repeats collapsed, 12 KB view" : "repeats collapsed, no timeline";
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

/**
 * Perl has no variable for `$|` either, but `PERL5OPT` may name a module to load, and a
 * module that sets `$|` at load time sets it on STDOUT, the handle selected then.
 * Perl's STDERR is unbuffered already. (`perl -T` ignores `PERL5OPT`, and so this.)
 */
export const PERL_PRELUDE_MODULE = "PiTimeUnbuffer";

/** The module's file, written next to the bin directory and found through `-I`. */
export const PERL_PRELUDE_NAME = `${PERL_PRELUDE_MODULE}.pm`;

export const PERL_PRELUDE = `package ${PERL_PRELUDE_MODULE};\n# Loaded through PERL5OPT by pi-managed-tools: STDOUT writes each line as it is printed.\n$| = 1;\n1;\n`;
