/**
 * What has been going wrong in this session, carried into every turn.
 *
 * A small model over many turns has two failure modes a guideline cannot fix: it repeats a
 * mistake it was just refused for, and it loses the lesson when the context is compacted.
 * Both are answered the same way — the plugin counts the mistakes and puts a short, exact
 * instruction back into the prompt every single turn. The counts are per session, cheap, and
 * they only speak up once a kind of mistake has happened more than once, so a single slip
 * costs no prompt space.
 */

export type LedgerKind =
	| "blocked-wait"
	| "blocked-merge"
	| "blocked-tool-command"
	| "timeout"
	| "idle"
	| "missing-command"
	| "stale-code";

const counts = new Map<LedgerKind, number>();

/** Count one occurrence. Called from the refusal, notice and hint sites. */
export function noteLedger(kind: LedgerKind): void {
	counts.set(kind, (counts.get(kind) ?? 0) + 1);
}

/** A new session starts clean; a reload keeps the counts (the code, not the session, changed). */
export function resetLedger(): void {
	counts.clear();
}

export function ledgerCount(kind: LedgerKind): number {
	return counts.get(kind) ?? 0;
}

/**
 * At most three lines, most frequent first, each naming the exact next action.
 *
 * The wording is deliberately mechanical: "use this call", not "consider whether". A small
 * model follows a copyable instruction more reliably than a diagnosis, and the ledger is
 * where a repeated mistake turns into one.
 */
export function ledgerLines(options: { deadlineSeconds?: number } = {}): string[] {
	const lines: Array<{ count: number; text: string }> = [];
	const add = (kind: LedgerKind, text: (n: number) => string) => {
		const count = counts.get(kind) ?? 0;
		// One occurrence is a slip; two or more is a pattern worth prompt space.
		if (count >= 2) lines.push({ count, text: text(count) });
	};

	add("blocked-wait", (n) => `${n}× refused for waiting: never \`sleep\` to wait. Call the \`busybox_job\` tool with {"action":"start","shell":"<command>"}, then {"action":"status","job":"J1","wait_for":"<a line it prints>"}.`);
	add("blocked-merge", (n) => `${n}× refused for \`2>&1\`: keep the streams apart — send one to /dev/null, or read the \`[err]\` lines.`);
	add("blocked-tool-command", (n) => `${n}× a pi tool was typed as a shell command: \`busybox_job\`, \`busybox_run\`, \`busybox_peek\`, \`busybox_replace\`, \`busybox_writefile\`, \`busybox_lua\` are tools, never bash words.`);
	add("timeout", (n) => {
		const budget = options.deadlineSeconds ? ` (currently ${options.deadlineSeconds}s)` : "";
		return `${n}× killed by the deadline${budget}: for work longer than that, start it with the \`busybox_job\` tool instead of a blocking bash call.`;
	});
	add("idle", (n) => `${n}× killed for silence: the command printed nothing for the whole window — feed its stdin in the command, or run it with \`busybox_job\`.`);
	add("missing-command", (n) => `${n}× a command was missing: \`python\` is \`python3\` here, and an applet is \`busybox <applet>\`.`);
	if ((counts.get("stale-code") ?? 0) > 0) {
		lines.push({ count: 99, text: "this plugin's code changed on disk since the session started: `/reload` applies it." });
	}

	return lines
		.sort((a, b) => b.count - a.count)
		.slice(0, 3)
		.map((line) => line.text);
}
