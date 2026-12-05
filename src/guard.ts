/**
 * The view-correctness guard: keep the model's picture of a run honest.
 *
 * A stream merge (`2>&1` and friends) inside a command makes the timeline lie — stderr
 * arrives tagged `[out]` — so the reflex is blocked *before* the command runs and the
 * model is asked to rewrite it, rather than being told afterwards that it fooled itself.
 *
 * The scope is deliberately narrow: only the command's **tail** — the last two lines,
 * the last ~24 characters of each — is checked. A `2>&1` deep inside a long heredoc the
 * model authored is first-order scripting, left alone (the override marker exists for
 * the honest tail case anyway). A rule that nags on complex scripts gets disabled by its
 * users; a rule that catches `cmd >log 2>&1 &` at the point of reflex does not.
 */

/** Patterns that merge the two streams inside the child, defeating the tags. */
const MERGE_PATTERNS: { pattern: RegExp; label: string }[] = [
	{ pattern: /2>\s*&1/g, label: "2>&1" },
	{ pattern: /\|&/g, label: "|&" },
	// `&>file` is `>file 2>&1`. Into /dev/null it merges nothing: see `mergesIntoNull`.
	{ pattern: /(?:^|\s)&>>?(?!>)(?!\s*\/dev\/null(?:\s|$))/g, label: "&>" },
];

/**
 * True when the `2>&1` at `at` joins stderr to a stdout that already goes to /dev/null.
 *
 * `make >/dev/null 2>&1` merges nothing: both streams are thrown away, and there is no
 * `[err]` tag to lose because there is no line. Refusing it refused the commonest idiom in
 * shell — a real session lost a turn to `… >/dev/null 2>&1; python3 -c …`. A merge into a
 * *file* (`>srv.log 2>&1`) is still refused: that file is read back as evidence, with the
 * streams no longer told apart. The order matters and is respected: in `2>&1 >/dev/null`
 * stderr goes to the original stdout, which is the view.
 */
function mergesIntoNull(line: string, at: number): boolean {
	const before = line.slice(0, at);
	const start = Math.max(before.lastIndexOf(";"), before.lastIndexOf("|"), before.lastIndexOf("&&") + 1, before.lastIndexOf("("), before.lastIndexOf("{")) + 1;
	return /(?:^|\s)1?>>?\s*\/dev\/null\s*$/.test(before.slice(start));
}

/** Declaring a merge intentional: the marker survives as a comment on any shell. */
export const OVERRIDE_MARKER = "# pitime-safe";

const TAIL_LINES = 2;
const TAIL_CHARS = 24;

/**
 * The only region the guard inspects: the tail of each of the last two lines.
 * `server … 2>&1 &` on the second-to-last line (before an `echo started`) is the other
 * reflex shape the benchmark caught, hence two lines and not one.
 */
export function tailZone(command: string): string[] {
	return tailLines(command).map((line) => line.slice(-TAIL_CHARS));
}

/** The last lines of a command as the shell reads them: no quoted text, no heredoc bodies, no comments. */
function tailLines(command: string): string[] {
	const lines = maskQuotes(stripHeredocs(command)).split("\n").map((line) => line.replace(/(?:^|\s)#.*$/, "")).join("\n").replace(/\s+$/, "").split("\n");
	return lines.slice(-TAIL_LINES);
}

export interface MergeHit {
	label: string;
	excerpt: string;
}

/** The merge sitting at the command's tail, if there is one. */
export function detectTailMerge(command: string): MergeHit | undefined {
	for (const line of tailLines(command)) {
		const from = Math.max(0, line.length - TAIL_CHARS);
		for (const { pattern, label } of MERGE_PATTERNS) {
			for (const match of line.matchAll(pattern)) {
				// Only the tail is judged, but the whole line says where stdout was going.
				if (match.index + match[0].length <= from) continue;
				if (label === "2>&1" && mergesIntoNull(line, match.index)) continue;
				return { label, excerpt: line.slice(from).trim() };
			}
		}
	}
	return undefined;
}

/**
 * A merge used to *look* at output rather than to read it as a view.
 *
 * The guard exists to stop a command whose only output is a merged, untagged stream. When
 * the model is searching — two or more merges, or a merge whose output is then piped or
 * redirected into something else — the merged stream is consumed inside the call and never
 * becomes the view, so the [err] tag was never going to be read. Three measured false
 * positives, all of this shape: `make 2>&1 | tee build.log`,
 * `pytest -q 2>&1 | grep -E "passed|failed"`, `state=$(git status 2>&1)`.
 */
export function isSearchPipeline(command: string): boolean {
	// Two or more merges: the model is uniting several streams to grep through them.
	const merges = command.match(/2>\s*&1|\|&|&>>?/g) ?? [];
	if (merges.length >= 2) return true;
	// A capture: the merged text goes into a variable or a substitution, not to the view.
	if (/\$\(|`|<\(/.test(command)) return true;
	// The merged stream never becomes the view: it is piped into another stage (tee, grep,
	// head, tail) or written somewhere by a redirect. Inspect the shell-level tail lines
	// (heredocs and quotes already stripped) so `python - <<'EOF' 2>&1 | head -20` is judged
	// on the command line rather than the closing `EOF` terminator.
	const lines = tailLines(command);
	const target = [...lines].reverse().find((line) => /2>\s*&1|\|&|&>>?/.test(line)) ?? lines[lines.length - 1] ?? "";
	const afterMerge = target.replace(/2>\s*&1|\|&|&>>?/g, " ");
	return /[|>]/.test(afterMerge);
}

/** One decision for both call paths: refuse, or leave the command alone. */
export function guardVerdict(command: string): MergeHit | undefined {
	if (hasOverride(command)) return undefined;
	if (isSearchPipeline(command)) return undefined;
	return detectTailMerge(command);
}

/**
 * Seconds of `sleep` at or above which the command is *waiting*, not working.
 *
 * Measured over 48 h of session logs: 508 bash calls contained `sleep >= 100 s` — median
 * 300 s, p90 1501 s, max 3304 s — and four of them are what a human pressed Esc on. A
 * blocking wait cannot be watched, cannot be interrupted cheaply, and holds the turn open;
 * `busybox_job` + `wait_for` and `waitfor -x` do the same job without any of that.
 */
export const BLOCKING_WAIT_SECONDS = 60;

export interface WaitHit {
	seconds: number;
	excerpt: string;
}

const SLEEP_ARG = /\bsleep\s+(\d+(?:\.\d+)?)([smhd]?)/g;

/**
 * A long `sleep` the command will actually execute, or undefined.
 *
 * Heredoc bodies, quoted text and comments are stripped first, so prose about sleeping and
 * a `sleep 300` inside a python snippet do not count. A backgrounded sleep (`sleep 5 &`) is
 * fine — it does not hold the call open, and short sleeps are ordinary.
 */
export function detectBlockingWait(command: string): WaitHit | undefined {
	const shell = maskQuotes(stripHeredocs(command)).replace(/(^|\s)#.*$/gm, " ");
	for (const match of shell.matchAll(SLEEP_ARG)) {
		const value = Number(match[1]) * (match[2] === "m" ? 60 : match[2] === "h" ? 3600 : match[2] === "d" ? 86400 : 1);
		if (!(value >= BLOCKING_WAIT_SECONDS)) continue;
		// `sleep 300 &` or `sleep 300 & wait` for something else: backgrounded, not blocking.
		const after = shell.slice((match.index ?? 0) + match[0].length);
		if (/^\s*&/.test(after)) continue;
		const excerpt = shell.slice(Math.max(0, (match.index ?? 0) - 12), (match.index ?? 0) + match[0].length + 12).split(/\s+/).join(" ").trim();
		return { seconds: Math.round(value), excerpt };
	}
	return undefined;
}

/** The refusal for a blocking wait: what it cost, and the three ways to wait properly. */
export function waitReason(hit: WaitHit): string {
	return [
		`Blocked before running: \`sleep ${hit.seconds}\` inside a bash call (\`${hit.excerpt}\`) is a blocking wait. Measured over 48 h: 508 such calls, median 300 s, the longest 3,304 s — the single thing a human most often presses Esc on, because nothing can watch or steer a turn that is asleep.`,
		"Wait properly instead: the `busybox_job` **tool** (`{\"action\":\"start\",\"shell\":\"<the long command>\"}` then `{\"action\":\"status\",\"job\":\"J1\",\"wait_for\":\"<a line it prints>\"}` — a tool call, not a shell command); or in bash `busybox waitfor -f PATH` / `busybox waitfor --file-match FILE --literal STR` / `busybox waitfor -x \"<check>\"` / `busybox waitfor -t host:port` / `busybox waitfor --http https://…`; or background it with its own log and check that log in a later call.",
		`If a real sleep is genuinely wanted — testing a timeout, say — use a value under ${BLOCKING_WAIT_SECONDS}s, or declare it with \`${OVERRIDE_MARKER}\`.`,
	].join("\n");
}

/**
 * Pi tools whose names read like shell commands.
 *
 * `busybox_job action=start shell=…` in prose looks exactly like a command line, so a model
 * told to "use busybox_job instead of sleep" types it into bash and gets
 * `busybox_job: command not found` — measured: six occurrences across three sessions, and
 * every one was preceded by wording that read this way. The tool names are caught here so a
 * wasted turn comes back with the call shape instead of a shell error.
 */
export const PI_TOOL_NAMES = [
	"busybox_job",
	"busybox_run",
	"busybox_peek",
	"busybox_replace",
	"busybox_writefile",
	"busybox_lua",
	"managed_tools",
	"docs_record",
	"docs_lookup",
	"handoff_check",
	"ralph_start",
	"ralph_done",
	"web_search",
	"generate_image",
	"edit_image",
	"upload_image",
	"convert_document",
	"subagent",
] as const;

export interface ToolAsCommandHit {
	name: string;
	excerpt: string;
}

/** The call shape for a tool that was typed as a command, when one is worth naming. */
function toolCallShape(name: string): string | undefined {
	switch (name) {
		case "busybox_job":
			return '{"action":"start","shell":"<the command>","wait_for":"<a line>","wait_s":30} — then {"action":"status","job":"J1"} or {"action":"stop","job":"J1"}';
		case "busybox_run":
			return '{"shell":"<the command>"} — and {"run_id":"R12"} to read a past capture';
		case "busybox_peek":
			return '{"path":"src/a.ts","lines":"120:180"}';
		case "busybox_replace":
			return '{"path":"src/a.ts","edits":[{"old":"…","new":"…"}]}';
		case "busybox_writefile":
			return '{"path":"src/new.ts","content":"…","must_not_exist":true}';
		case "busybox_lua":
			return '{"code":"local files = bb.glob(\'src/*.ts\'); print(#files)","effects":true} (or in bash: `busybox lua -e \'...\'`)';
		case "managed_tools":
			return '{"action":"status"}';
		default:
			return undefined;
	}
}

/**
 * A bash call that was wrapped but whose wrapper never ran.
 *
 * Measured once the hard way: a busybox binary replaced under a live session is SIGKILLed at
 * exec on macOS (no signature), and *every* command then returns `Killed: 9` with no header —
 * the session looks broken rather than mis-installed. Two of those in a row justify turning
 * the wrapper off for the session instead of failing every call.
 */
export function brokenWrapperNote(command: string, text: string, exitCode: number | undefined): string | undefined {
	const wrapped = /(?:^|\s)run\s+--timestamps\b/.test(command);
	if (!wrapped) return undefined;
	if (/^run=R\d+ /m.test(text)) return undefined; // the wrapper did run and spoke
	const killed = /Killed: 9|Bad CPU type|busybox: cannot execute/.test(text);
	if (!killed && !(exitCode === 137 && text.trim() === "")) return undefined;
	return (
		"the bash wrapper could not run: this looks like a damaged or unsigned `busybox` binary " +
		"(a local build needs `codesign -f -s - ~/.pi/agent/bin/busybox` on macOS). " +
		"Run `/managed-tools reinstall`, or `managed_tools` with action `reinstall`."
	);
}

/** A pi tool name typed where the shell expects a program. */
export function detectToolAsCommand(command: string): ToolAsCommandHit | undefined {
	const shell = maskQuotes(stripHeredocs(command));
	// Every simple-command position: start of line, after a separator, or after `sudo`.
	const segments = shell.split(/\n|;|&&|\|\||\|/);
	for (const segment of segments) {
		const words = segment.trim().split(/\s+/).filter(Boolean);
		let index = 0;
		while (index < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] as string) || (words[index] as string) === "sudo")) index++;
		const first = words[index];
		if (!first) continue;
		const name = PI_TOOL_NAMES.find((tool) => tool === first);
		if (name) return { name, excerpt: words.slice(0, 4).join(" ") };
	}
	return undefined;
}

/** The refusal: it is a tool, here is the call shape, and here is the shell equivalent. */
export function toolCommandReason(hit: ToolAsCommandHit): string {
	const shape = toolCallShape(hit.name);
	const lines = [
		`Blocked before running: \`${hit.name}\` is a **pi tool**, not a shell command (\`${hit.excerpt}\`), so bash would answer \`command not found\`.`,
		shape
			? `Call the tool instead: \`${hit.name}\` with ${shape}.`
			: `Call the \`${hit.name}\` tool instead of typing its name in bash.`,
		hit.name === "busybox_job"
			? "In bash, use `busybox run -- <cmd>` (or the `busybox job` CLI applet); a long background command belongs in the `busybox_job` tool."
			: "Tool names never have a shell form; only `busybox …` applets run in bash.",
	];
	return lines.join("\n");
}

/** Extract the payload of stderr-tagged lines from a timeline view. */
function stderrLinesOnly(text: string): string {
	const out: string[] = [];
	for (const line of text.split("\n")) {
		const stamped = /^(?:\[\+?\d+(?:\.\d+)?s\]\s+)?(?:\[\s*(?:\d+\.\d+s?|=)\s+err\]|\[err\]|err\|)\s?(.*)$/.exec(line);
		if (stamped) out.push(stamped[1] as string);
	}
	return out.join("\n");
}

/**
 * A `command not found` that this package can name the answer to.
 *
 * Measured over 24 h: `python: command not found` 13 times, `setsid: command not found`
 * once (from a script run with a stripped `PATH`, not from this shell), and pi tool names
 * six times across three sessions. A hint costs one line and saves the retry.
 *
 * When `exitCode === 0`, only stderr-tagged timeline lines are scanned for command/flag/bat
 * errors so scripts that print transcript or test strings on stdout do not trigger false hints.
 */
export function missingCommandNotes(text: string, options: { exitCode?: number } = {}): string[] {
	const surface = options.exitCode === 0 ? stderrLinesOnly(text) : text;
	const missing = new Set<string>();
	for (const match of surface.matchAll(/(?:^|\n|: )(?:bash: |sh: )?([A-Za-z][A-Za-z0-9_.-]*): command not found/g)) {
		missing.add(match[1] as string);
	}
	const notes: string[] = [];
	if (missing.has("python") || missing.has("python2")) {
		notes.push("`python` is not on PATH in this shell: use `python3`, or `uv run <tool>` inside a project environment.");
	}
	if (missing.has("pip") || missing.has("pip3")) {
		notes.push("`pip` is not on PATH: use `python3 -m pip …`, or `uv pip install …` in a project.");
	}
	const asTool = [...missing].find((name) => (PI_TOOL_NAMES as readonly string[]).includes(name));
	if (asTool) {
		notes.push(`\`${asTool}\` is a pi tool, not a program — call it as a tool (a script cannot run it either).`);
	}
	if (missing.size > 0 && notes.length === 0) {
		// The applet directory is only on this shell's PATH: a script started with a stripped
		// environment loses it, and `busybox <applet>` is the portable spelling.
		const applet = [...missing].some((name) => /^(setsid|timeout|nohup|xxd|hexdump|unzip|nproc|waitfor|sha256sum)$/.test(name));
		if (applet) {
			notes.push("that name is a busybox applet here: `busybox <applet> …` works even when a script runs with a stripped `PATH`.");
		} else {
			const managed = [...missing].some((name) =>
				/^(rg|fd|jq|yq|bat|scc|uv|gh|ruff|ast-grep|duckdb|mlr|sd|difft|just|ninja|gron|shellcheck|prek|fzf)$/.test(name),
			);
			if (managed) {
				notes.push("that managed binary lives in pi's bin directory: a subprocess started with a stripped `PATH` loses it — preserve `$PATH` or call it directly from bash.");
			}
		}
	}
	if (/\bcat: illegal option -- [A-Za-z]/.test(surface)) {
		notes.push("macOS BSD `cat` lacks GNU flags like `-A`: use `busybox cat -A`, `bat -A`, or `cat -vet`.");
	}
	if (/\[bat error\]: The binary caches\b[^\n]*not compatible/i.test(surface)) {
		notes.push("`bat`'s user syntax/theme cache is incompatible with the upgraded binary: run `bat cache --build` (or `bat cache --clear`).");
	}
	// Check both streams for `\x81` heredoc corruption (fixed in busybox-static 0.8.1+).
	if (/Non-UTF-8 code starting with '\\x81'|import \uFFFD\{|\uFFFD[,}]/.test(text)) {
		notes.push("`busybox sh` on <0.8.1 injected `\\x81` inside quoted heredocs: update busybox to 0.8.1+, run heredocs directly in bash, or write files with `write`/`busybox_writefile`.");
	}
	return notes;
}

/** Both tool-name guards, so a call site has one decision to make. */
export function toolCommandVerdict(command: string): ToolAsCommandHit | undefined {
	if (hasOverride(command)) return undefined;
	return detectToolAsCommand(command);
}

/** One decision for a blocking wait, exemptions included. */
export function waitVerdict(command: string): WaitHit | undefined {
	if (hasOverride(command)) return undefined;
	return detectBlockingWait(command);
}

/** The model's explicit declaration that a merge is intentional. */
export function hasOverride(command: string): boolean {
	return /(?:^|\s)#\s*pitime-safe\b/.test(maskQuotes(stripHeredocs(command)));
}

/** `PI_MANAGED_TOOLS_GUARD=off` disables the block; the notes are not affected. */
export function guardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.PI_MANAGED_TOOLS_GUARD ?? "").trim().toLowerCase();
	return !(raw === "0" || raw === "off" || raw === "false" || raw === "no");
}

/** The refusal the model receives, so a rewrite — not a retry of the same — follows. */
export function blockReason(hit: MergeHit): string {
	return [
		`Blocked before running: \`${hit.label}\` at the command's tail (\`${hit.excerpt}\`) merges stderr into stdout inside the child, so the timeline loses the [err] tag — the skills ban it.`,
		"Rewrite instead: silence one stream only (`cmd >/dev/null` keeps stderr tagged), read warnings from the [err] lines or `busybox log <R> --stream stderr --match <literal>`, and log a background server as `cmd >srv.log 2>srv.err &`.",
		`If the merge is genuinely intended and you will not read that output back as evidence, append \`${OVERRIDE_MARKER}\` to the command and say why in a comment.`,
	].join("\n");
}

/** What the guest shell left behind about how it ended (see `reportTrap` in wrap.ts). */
export interface RunFacts {
	/** Exit status of every stage of the last pipeline, in order. */
	pipestatus?: number[];
	/** Where the command started and where it was when it exited. */
	cwdStart?: string;
	cwdFinal?: string;
}

export interface NoteOptions {
	/** The whole call ran unwrapped: it ended with `# pitime-raw`. */
	escaped?: boolean;
	/**
	 * Notes already given in full this session. A note seen before comes back in a few
	 * words: the same two lines on every `| head` call are read once and then skimmed
	 * past, which is the opposite of what a caveat is for.
	 */
	seen?: Set<string>;
	/** What the run itself reported, when it did: a fact replaces a guess. */
	facts?: RunFacts;
	/** The header's exit code, so a note about a status is only made when it applies. */
	exitCode?: number;
}

/** One line for a pipeline's stage statuses, or undefined when they say nothing new. */
export function describePipestatus(pipestatus: number[], exitCode?: number): string | undefined {
	if (pipestatus.length < 2) return undefined;
	// The trap sees the *last* pipeline. If the script went on to exit with something
	// else (`a | b; exit 7`), these are not the statuses behind the header's code.
	if (exitCode !== undefined && pipestatus[pipestatus.length - 1] !== exitCode) return undefined;
	// All zero: nothing in the pipeline disagrees with the header.
	if (pipestatus.every((status) => status === 0)) return undefined;
	const earlier = pipestatus.slice(0, -1);
	const parts = [`pipeline stage statuses: ${pipestatus.join(" ")} — the exit_code shown is the last stage's`];
	if (earlier.includes(141)) parts.push("141 is a stage ended by SIGPIPE because the next stage stopped reading, not a failure of its own");
	const failed = earlier.filter((status) => status !== 0 && status !== 141);
	if (failed.length > 0) parts.push(`an earlier stage failed (${failed.join(", ")}) and the header does not show it`);
	return `${parts.join("; ")}.`;
}

/**
 * What the result should state about what the model *cannot* know from it.
 *
 * The timeline says what arrived; it cannot say what was thrown away. A discarded
 * stream, a backgrounded process and a declared merge each leave a hole in the picture,
 * and naming the hole is what makes the remaining view correct.
 *
 * Where the run reported a fact (`options.facts`), the fact is stated instead of the
 * caveat: "pipeline stage statuses: 1 141 0" replaces "its own status is unknown", and a
 * pipeline whose stages all exited 0 gets no note at all.
 */
export function resultNotes(command: string, options: NoteOptions = {}): string[] {
	const notes: string[] = [];
	const note = (key: string, full: string, short: string) => {
		const isRepeat = options.seen?.has(key) === true;
		options.seen?.add(key);
		notes.push(isRepeat ? short : full);
	};
	if (hasOverride(command)) {
		note(
			"override",
			`\`${OVERRIDE_MARKER}\` declared on this call: stream identity in this output was merged or discarded by design — do not read the [out]/[err] tags as evidence about the program.`,
			`\`${OVERRIDE_MARKER}\` declared: the [out]/[err] tags here are not evidence.`,
		);
	}
	const bare = maskQuotes(stripHeredocs(command));
	// Both streams thrown away together: `>/dev/null 2>&1`, `&>/dev/null`.
	const bothNull = /(?:^|[\s;&(])(?:1?>\s*\/dev\/null\s+2>\s*&1|&>>?\s*\/dev\/null)/.test(bare);
	if (bothNull) {
		note("both-null", "stdout and stderr were both discarded by this command (`>/dev/null 2>&1`): nothing it printed is known to you.", "both streams were discarded: unknown.");
	}
	if (!bothNull && /(?:^|[\s;&(])1?>\s*\/dev\/null/.test(bare)) {
		note("stdout", "stdout was discarded by this command (`>/dev/null`): its content is unknown to you.", "stdout was discarded (`>/dev/null`): unknown.");
	}
	if (/(?:^|[\s;&(])2>\s*\/dev\/null/.test(bare)) {
		note("stderr", "stderr was discarded by this command (`2>/dev/null`): its content is unknown to you.", "stderr was discarded (`2>/dev/null`): unknown.");
	}
	// A lone `&` anywhere (not `&&`, `&>`, `>&`, `|&`), unless the command itself waits for or
	// ends what it started: `sleep 30 & … kill $!` leaves nothing running, and
	// `sleep 2 & echo started` does although its `&` is not at the end of a line.
	if (/(?<![&>|<])&(?![&>])/.test(bare) && !/\b(?:waitfor|wait|kill|pkill|killall)\b/.test(bare)) {
		note(
			"background",
			"a process was left running in the background; the timeline stops at this call's exit — poll with `waitfor` before assuming it finished.",
			"a process was left in the background: poll with `waitfor`.",
		);
	}
	// A heredoc that rewrites files works, and measured 18 of 639 over five minutes with one
	// at eighty: the editor tools are atomic, version-guarded and immediate.
	if (
		/<<-?\s*['"]?(?:PY|EOF|NODE|JS)['"]?/.test(command) &&
		/\.open\([^)]*['"][wa]|\.writeFileSync\(|write_text\(|sed\s+-i\b/.test(command)
	) {
		note(
			"heredoc-edit",
			"this call edited files through a script: `edit` (one targeted change), `busybox_replace` (atomic, version-guarded, transactional multi-edit), or `busybox_writefile` (atomic create/overwrite with `must_not_exist` or `sha256`) are immediate and report what changed — a script is for generating content, not for patching it.",
			"edited through a script again: `edit`/`busybox_replace`/`busybox_writefile` are immediate and report the change.",
		);
	}
	if (options.escaped) {
		note(
			"escaped",
			"this call ran unwrapped (`# pitime-raw`): no timeline, no stream tags, no timing. What runs inside a command sees exact bytes anyway; leave the marker off unless this result itself must be unprefixed.",
			"ran unwrapped (`# pitime-raw`): no timeline.",
		);
	}
	// The exit code in the header is the *last pipeline stage's* — three stages make it
	// read wrong more often than right. `head` closes the pipe early (the first command
	// dies of SIGPIPE); `grep` makes exit 1 mean "no match"; and `|| true` replaces a
	// failure with success by design.
	const { stage, isPiped } = lastPipelineStage(bare);
	const stages = options.facts?.pipestatus;
	if (stages !== undefined) {
		// Known: say what each stage returned, and nothing when they all returned 0.
		const fact = describePipestatus(stages, options.exitCode);
		if (fact) notes.push(fact);
	} else if (isPiped && /^(?:head|tail)\b/.test(stage)) {
		note(
			"head",
			"the pipeline ends in `head`/`tail`: the exit_code shown is theirs, not the command's — the command is killed by SIGPIPE when it closes the pipe, so its own status is unknown.",
			"exit_code is `head`/`tail`'s, not the command's.",
		);
	}
	// Only when it applies: with the header's code known, a `grep` that matched (0) needs
	// no caveat at all.
	if (/^grep\b/.test(stage) && (options.exitCode === undefined || options.exitCode === 1)) {
		// "The pipeline ends in" only where there is a pipeline: a bare `grep -c "a|b" f` has none.
		note("grep", `${isPiped ? "the pipeline ends in `grep`" : "this is a `grep`"}: exit_code 1 means no match, not a failed command.`, "`grep` exit 1 = no match.");
	}
	if (/\|\|\s*(?:true\b|:(?=\s|;|$))/m.test(command)) {
		note(
			"or-true",
			"a segment's failure may be hidden by `|| true`: the exit_code shown is `true`'s, not that command's.",
			"`|| true` may hide a failure.",
		);
	}
	// `cd` is call-local (each bash call starts fresh at the session cwd — measured, and
	// pi's tool schema has no cwd parameter), so files written relative to it must be
	// findable from where the *next* call starts.
	const { cwdStart, cwdFinal } = options.facts ?? {};
	if (cwdStart !== undefined && cwdFinal !== undefined) {
		// Known: name the two directories once per session; after that, suppress when the
		// command explicitly started with `cd ...` (measured: 14,424 repeated notices in 5 d).
		if (cwdFinal !== cwdStart) {
			const isRepeat = options.seen?.has("cd") === true;
			options.seen?.add("cd");
			if (!isRepeat) {
				notes.push(`this command ended in ${cwdFinal}; the next bash call starts back in ${cwdStart} — \`cd\` does not carry.`);
			} else if (!/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*cd\s/.test((command.split("\n")[0] ?? "").trim())) {
				notes.push(`cwd ended in ${cwdFinal} (next call starts in ${cwdStart}).`);
			}
		}
	} else {
		// First line only: heredoc bodies and nested `sh -c` strings are not this call's shell.
		const firstLine = command.split("\n")[0] ?? "";
		if (/(?:^|[;&]\s)cd\s/.test(firstLine.trim())) {
			note(
				"cd",
				"`cd` affects this call only; the next bash call starts back at the session cwd — write files where a later call can find them (absolute, or relative to the session cwd).",
				"`cd` does not carry to the next call.",
			);
		}
	}
	return notes;
}

// =============================================================================
// Commands that cannot end
// =============================================================================

export interface EndlessHit {
	/** What kind of command it is, in a few words. */
	label: string;
	/** The statement that was recognised. */
	excerpt: string;
	/** What to write instead. */
	rewrite: string;
}

/** Words that run the next word as the command: skipped to find the real one. */
const PREFIX_WORDS = /^(?:sudo|exec|nohup|time|nice|env|stdbuf\s+\S+|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+/;

/** Remove heredoc bodies: they are data, not this call's shell (`cat > notes <<EOF … watch the logs … EOF`). */
function stripHeredocs(command: string): string {
	const out: string[] = [];
	let terminator: string | undefined;
	let stripTabs = false;
	for (const line of command.split("\n")) {
		if (terminator !== undefined) {
			if ((stripTabs ? line.replace(/^\t+/, "") : line) === terminator) terminator = undefined;
			continue;
		}
		out.push(line);
		const start = /(?<![<\w)$])<<(?!<)(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/.exec(line);
		if (start) {
			stripTabs = start[1] === "-";
			terminator = start[2] ?? start[3] ?? start[4];
		}
	}
	return out.join("\n");
}

/**
 * Blank out everything inside quotes, keeping the length and the line breaks.
 *
 * What is quoted is an argument, not syntax: a `|`, `;` or `&&` in there separates
 * nothing, and a word in there is not in command position. The state carries across
 * lines, so a multi-line `python3 -c '…'` body is blanked whole. A backslash escapes the
 * next character outside single quotes, as the shell has it.
 */
export function maskQuotes(command: string): string {
	let out = "";
	let quote: "'" | '"' | undefined;
	for (let i = 0; i < command.length; i++) {
		const char = command[i] as string;
		if (quote === undefined) {
			if (char === "#" && (i === 0 || /\s/.test(command[i - 1] as string))) {
				const end = command.indexOf("\n", i);
				const stop = end < 0 ? command.length : end;
				out += command.slice(i, stop);
				i = stop - 1;
			} else if (char === "\\" && i + 1 < command.length) {
				out += "__";
				i++;
			} else if (char === "'" || char === '"') {
				quote = char;
				out += "_";
			} else out += char;
			continue;
		}
		if (quote === '"' && char === "\\" && i + 1 < command.length) {
			out += command[i + 1] === "\n" ? "_\n" : "__";
			i++;
		} else if (char === quote) {
			quote = undefined;
			out += "_";
		} else out += char === "\n" ? "\n" : "_";
	}
	return out;
}

const SERVER_HINT =
	"start it with busybox_job (action 'start', `wait_for` its readiness line) and stop it when done; or background it with its output in files (`cmd >srv.log 2>srv.err &`) and poll with `waitfor`";

/** The rule for one pipeline stage, given whether it is the pipeline's last. */
function endlessStage(stage: string, isLast: boolean): Omit<EndlessHit, "excerpt"> | undefined {
	let words = stage.trim();
	while (PREFIX_WORDS.test(words)) words = words.replace(PREFIX_WORDS, "");
	// Bounded by construction.
	if (/^(?:busybox\s+)?timeout\s/.test(words)) return undefined;
	const [name = "", ...rest] = words.split(/\s+/);
	const args = rest.join(" ");
	const has = (pattern: RegExp) => pattern.test(` ${args} `);
	const base = name.replace(/^.*\//, "");
	if (/--(?:help|version)\b/.test(args)) return undefined;
	switch (base) {
		case "watch":
			return { label: "`watch` repeats until interrupted", rewrite: "run the command once; to wait for a condition use `busybox waitfor`" };
		case "vi":
		case "vim":
		case "nvim":
		case "nano":
		case "pico":
			// Ex mode and headless runs are scripts: they read their commands and exit.
			if (has(/\s(?:-[eE]s|--headless)\s/)) return undefined;
			return { label: "an editor waits for keys nobody can press", rewrite: "change files with the edit tool or `busybox replace`, and read them with the read tool" };
		case "emacs":
			if (has(/\s--?batch\s/)) return undefined;
			return { label: "an editor waits for keys nobody can press", rewrite: "change files with the edit tool or `busybox replace`; `emacs --batch` for a script" };
		case "less":
		case "more":
		case "most":
			if (!isLast) return undefined;
			return { label: "a pager waits for keys nobody can press", rewrite: "drop the pager: the output is captured whole (or read the file with the read tool)" };
		case "htop":
		case "btop":
			return { label: "a full-screen monitor never exits", rewrite: "`ps aux`, `procinfo --tree`, or `top -l 1` (macOS) / `top -b -n 1` (Linux) prints once" };
		case "top":
			if (has(/\s-(?:l|b|n)\b/)) return undefined;
			return { label: "`top` redraws until interrupted", rewrite: "`top -l 1` on macOS, `top -b -n 1` on Linux, `procinfo --tree`, or `ps aux` prints once" };
		case "tail":
			if (!isLast || !has(/\s(?:-[A-Za-z0-9]*[fF][A-Za-z0-9]*\b|--follow\b)/) || has(/\s--pid\b/)) return undefined;
			return { label: "`tail -f` follows until interrupted", rewrite: "read what is there now (`tail -n 50 FILE`), or wait for a line with `busybox waitfor --file-match FILE --literal STR`; inside a pipeline that ends (`tail -f FILE | grep -m1 ready`) it is fine" };
		case "fswatch":
			if (!isLast || has(/\s(?:--once|-T|--timeout)\b/)) return undefined;
			return { label: "`fswatch` watches until interrupted", rewrite: "bound it with `busybox fswatch --once -T 15 PATH`, or run it in `busybox_job`" };
		case "journalctl":
			if (!isLast || !has(/\s(?:-[A-Za-z]*f\b|--follow\b)/)) return undefined;
			return { label: "`journalctl -f` follows until interrupted", rewrite: "drop `-f` and bound it (`-n 100`, `--since`)" };
		case "yes":
			if (!isLast) return undefined;
			return { label: "`yes` prints for ever", rewrite: "pipe it into the command that needs the answers (`yes | cmd`), or give the answer once (`printf 'y\\n' | cmd`)" };
		case "sleep":
			if (!has(/\s(?:infinity|inf)\s/)) return undefined;
			return { label: "`sleep infinity` never returns", rewrite: "sleep for a number of seconds, or wait for a condition with `busybox waitfor`" };
		case "gh":
			if (isLast && has(/\srun\s+watch\b/)) {
				return {
					label: "`gh run watch` blocks until the remote workflow finishes",
					rewrite: 'start it with `busybox_job` (`{"action":"start","shell":"gh run watch …"}`), or check once with `gh run view`',
				};
			}
			return undefined;
		case "git":
			if (!/(?:^|\s)(?:GIT_SEQUENCE_EDITOR=|(?:-c\s+)?sequence\.editor=)/.test(stage) && has(/\srebase\s(?:.*\s)?(?:-i|--interactive)\s/)) {
				return { label: "an interactive rebase opens an editor", rewrite: "`git rebase <base>` without `-i`, or script the todo list with `GIT_SEQUENCE_EDITOR`" };
			}
			if (has(/\sadd\s(?:.*\s)?(?:-i|-p|--interactive|--patch)\s/)) {
				return { label: "`git add -p`/`-i` asks questions nobody can answer", rewrite: "`git add <paths>`, or apply a prepared patch with `git apply --cached`" };
			}
			return undefined;
		case "docker":
		case "podman":
			if (isLast && has(/\slogs\s(?:.*\s)?(?:-[A-Za-z]*f\b|--follow\b)/)) {
				return { label: "`logs -f` follows until interrupted", rewrite: "drop `-f` and bound it (`--tail 100`, `--since 5m`)" };
			}
			if (isLast && has(/\scompose\s(?:.*\s)?up\s/) && !has(/\s(?:-d|--detach|--wait|--abort-on-container-exit|--exit-code-from)\b/)) {
				return { label: "`compose up` stays attached to its containers", rewrite: `\`compose up -d\` (then \`compose logs --tail 50\`), or ${SERVER_HINT}` };
			}
			return undefined;
		case "kubectl":
			if (isLast && has(/\slogs\s(?:.*\s)?(?:-[A-Za-z]*f\b|--follow\b)/)) {
				return { label: "`logs -f` follows until interrupted", rewrite: "drop `-f` and bound it (`--tail=100`, `--since=5m`)" };
			}
			if (isLast && has(/\sport-forward\s/)) return { label: "`port-forward` runs until interrupted", rewrite: SERVER_HINT };
			return undefined;
		case "python":
		case "python3":
			if (isLast && has(/\s-m\s+http\.server\b/)) return { label: "a web server runs until stopped", rewrite: SERVER_HINT };
			return undefined;
		case "php":
			if (isLast && has(/\s-S\s/)) return { label: "a web server runs until stopped", rewrite: SERVER_HINT };
			return undefined;
		case "npm":
		case "yarn":
		case "pnpm":
		case "bun":
			if (isLast && has(/^\s(?:run\s+)?(?:dev|serve|start|watch)\s*$/)) {
				return { label: `\`${base} ${args.trim()}\` starts something that runs until stopped`, rewrite: SERVER_HINT };
			}
			return undefined;
		case "nodemon":
		case "uvicorn":
		case "gunicorn":
			return isLast ? { label: "a server runs until stopped", rewrite: SERVER_HINT } : undefined;
		case "flask":
		case "rails":
		case "hugo":
		case "jekyll":
		case "next":
		case "vite":
			if (isLast && has(/^\s(?:run|s|server|serve|dev)\s/)) return { label: "a development server runs until stopped", rewrite: SERVER_HINT };
			return undefined;
		default:
			return undefined;
	}
}

/**
 * A statement of this command that cannot end on its own here, if there is one.
 *
 * Nobody can press `q`, Ctrl-C or a key at a prompt, so a pager, an editor, `tail -f`, a
 * foreground server all run until the deadline and come back as a TIMEOUT two minutes
 * later — with nothing learned. Refusing first costs nothing and carries the rewrite.
 *
 * Deliberately narrow. Only the first word of a statement or pipeline stage is judged,
 * heredoc bodies are skipped, a backgrounded statement and anything under `timeout` are
 * left alone, and "last stage only" rules let `tail -f log | grep -m1 ready` through.
 * Quoted text is blanked before anything is split: the first real session refused
 * `grep -n "PIPESTATUS\|tail -f /dev/null" notes.md`, because the `|` inside the pattern
 * was read as a pipe and what followed it as a command. `# pitime-safe` overrides it.
 */
export function detectEndless(command: string): EndlessHit | undefined {
	const written = stripHeredocs(command);
	const original = written.split("\n");
	let inArray = false;
	for (const [number, line] of maskQuotes(written).split("\n").entries()) {
		const code = line.replace(/(?:^|\s)#.*$/, "").replace(/(?<![&>|<])&(?![&>])/g, "&;");
		// The lines of a multi-line array (`editors=(` … `)`) are its members, not commands.
		if (inArray) {
			if (code.includes(")")) inArray = false;
			continue;
		}
		if (/[A-Za-z_][A-Za-z0-9_]*\+?=\([^)]*$/.test(code)) {
			inArray = true;
			continue;
		}
		for (const statement of code.split(/&&|\|\||;/)) {
			// A `case` label (`vi|vim|nvim)`) is a pattern in front of the statement, not part of it.
			const trimmed = statement.trim().replace(/^[^\s()]+(?:\s*\|\s*[^\s()]+)*\)\s*/, "");
			// Backgrounded: the call returns, whatever the process does.
			if (trimmed === "" || /&\s*$/.test(trimmed)) continue;
			const stages = trimmed.split(/\|(?!\|)/);
			for (const [index, stage] of stages.entries()) {
				const hit = endlessStage(stage, index === stages.length - 1);
				if (hit) {
					// Masking keeps every character's place, so the statement can be read back as written.
					const at = line.indexOf(trimmed);
					const shown = at >= 0 && !code.includes("&;") ? (original[number] ?? trimmed).slice(at, at + trimmed.length) : (original[number] ?? trimmed).trim();
					return { ...hit, excerpt: shown.length > 60 ? `${shown.slice(0, 59)}…` : shown };
				}
			}
		}
	}
	return undefined;
}

/** The refusal for a command that cannot end, with what to write instead. */
export function endlessReason(hit: EndlessHit): string {
	return [
		`Blocked before running: \`${hit.excerpt}\` does not end on its own here (${hit.label}), and nobody can press a key or Ctrl-C — it would run until the deadline and come back as a TIMEOUT with nothing learned.`,
		`Instead: ${hit.rewrite}.`,
		`If this one does end by itself, append \`${OVERRIDE_MARKER}\` to the command.`,
	].join("\n");
}

/**
 * The final pipeline stage of the last line: the stage whose exit status the header shows.
 *
 * A trailing `&` and comment are stripped first; the split is naive about `|` inside
 * quotes, which only ever makes the note fire a little early, never lie about the stage
 * it names.
 */
/**
 * The last stage of the last line, and whether that line pipes into it at all.
 *
 * Given the command with quoted text masked: `grep -c "a|tail" f` has no pipe, and in
 * `make || tail -5 log` the `||` is not one either — both used to be told their exit
 * status was `tail`'s and the command had died of SIGPIPE.
 */
function lastPipelineStage(command: string): { stage: string; isPiped: boolean } {
	const last = command.trimEnd().split("\n").pop() ?? "";
	const stripped = last.replace(/\s*&\s*$/, "").replace(/(?:^|\s)#.*$/, "");
	const statement = stripped.split(/&&|\|\||;/).pop() ?? "";
	const segments = statement.split("|");
	return { stage: (segments[segments.length - 1] ?? "").trim(), isPiped: segments.length > 1 };
}
