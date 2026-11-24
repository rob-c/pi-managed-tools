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
	{ pattern: /2>\s*&1/, label: "2>&1" },
	{ pattern: /\|&/, label: "|&" },
	{ pattern: /(?:^|\s)&>>?/, label: "&>" },
];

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
	const lines = command.replace(/\s+$/, "").split("\n");
	return lines.slice(-TAIL_LINES).map((line) => line.slice(-TAIL_CHARS));
}

export interface MergeHit {
	label: string;
	excerpt: string;
}

/** The merge sitting at the command's tail, if there is one. */
export function detectTailMerge(command: string): MergeHit | undefined {
	for (const zone of tailZone(command)) {
		for (const { pattern, label } of MERGE_PATTERNS) {
			const match = pattern.exec(zone);
			if (match) return { label, excerpt: zone.trim() };
		}
	}
	return undefined;
}

/** The model's explicit declaration that a merge is intentional. */
export function hasOverride(command: string): boolean {
	return /(?:^|\s)#\s*pitime-safe\b/.test(command);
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

export interface NoteOptions {
	/** The whole call ran unwrapped via the `command` prefix. */
	escaped?: boolean;
}

/**
 * What the result should state about what the model *cannot* know from it.
 *
 * The timeline says what arrived; it cannot say what was thrown away. A discarded
 * stream, a backgrounded process and a declared merge each leave a hole in the picture,
 * and naming the hole is what makes the remaining view correct.
 */
export function resultNotes(command: string, options: NoteOptions = {}): string[] {
	const notes: string[] = [];
	if (hasOverride(command)) {
		notes.push(
			`\`${OVERRIDE_MARKER}\` declared on this call: stream identity in this output was merged or discarded by design — do not read the [out]/[err] tags as evidence about the program.`,
		);
	}
	if (/(?:^|[\s;&(])1?>\s*\/dev\/null/.test(command)) {
		notes.push("stdout was discarded by this command (`>/dev/null`): its content is unknown to you.");
	}
	if (/(?:^|[\s;&(])2>\s*\/dev\/null/.test(command)) {
		notes.push("stderr was discarded by this command (`2>/dev/null`): its content is unknown to you.");
	}
	if (/(?:^|[\s;])&\s*(?:#.*)?$/m.test(command) && !/\bwaitfor\b|\bwait\b/.test(command)) {
		notes.push(
			"a process was left running in the background; the timeline stops at this call's exit — poll with `waitfor` before assuming it finished.",
		);
	}
	if (options.escaped) {
		notes.push(
			"this call ran unwrapped (the `command` prefix): no timeline, no stream tags, no timing — byte-exact is all you got.",
		);
	}
	// The exit code in the header is the *last pipeline stage's* — three stages make it
	// read wrong more often than right. `head` closes the pipe early (the first command
	// dies of SIGPIPE, its status unknowable); `grep` makes exit 1 mean "no match"; and
	// `|| true` replaces a failure with success by design.
	const stage = lastPipelineStage(command);
	if (/^(?:head|tail)\b/.test(stage)) {
		notes.push(
			"the pipeline ends in `head`/`tail`: the exit_code shown is theirs, not the command's — the command is killed by SIGPIPE when it closes the pipe, so its own status is unknown.",
		);
	}
	if (/^grep\b/.test(stage)) {
		notes.push("the pipeline ends in `grep`: exit_code 1 means no match, not a failed command.");
	}
	if (/\|\|\s*(?:true|:)\b/.test(command)) {
		notes.push(
			"a segment's failure may be hidden by `|| true`: the exit_code shown is `true`'s, not that command's.",
		);
	}
	// `cd` is call-local (each bash call starts fresh at the session cwd — measured, and
	// pi's tool schema has no cwd parameter), so files written relative to it must be
	// findable from where the *next* call starts. First line only: heredoc bodies and
	// nested `sh -c` strings are not this call's shell.
	const firstLine = command.split("\n")[0] ?? "";
	if (/(?:^|[;&]\s)cd\s/.test(firstLine.trim())) {
		notes.push(
			"`cd` affects this call only; the next bash call starts back at the session cwd — write files where a later call can find them (absolute, or relative to the session cwd).",
		);
	}
	return notes;
}

/**
 * The final pipeline stage of the last line: the stage whose exit status the header shows.
 *
 * A trailing `&` and comment are stripped first; the split is naive about `|` inside
 * quotes, which only ever makes the note fire a little early, never lie about the stage
 * it names.
 */
function lastPipelineStage(command: string): string {
	const last = command.trimEnd().split("\n").pop() ?? "";
	const stripped = last.replace(/\s*&\s*$/, "").replace(/\s*#.*$/, "");
	const segments = stripped.split("|");
	return (segments[segments.length - 1] ?? "").trim();
}
