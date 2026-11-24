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
 * What the model is sent of results it has already read: the `context` hook's two jobs.
 *
 * 1. **Old timelines lose their offsets, at compaction and only then.** Stamps were
 *    measured at a quarter of all bash-result bytes, and a result from forty turns ago is
 *    not read for its nanoseconds. But rewriting an old message changes the prompt's
 *    prefix, and with a caching provider one changed prefix costs more than every stamp
 *    in the session saves. Compaction is the one moment the prefix is rebuilt anyway — so
 *    the rule is stateless and free: a wrapped bash result older than the latest
 *    compaction summary is sent without its offsets, from that request on. The header,
 *    every stderr line's identity, the digest and the notes all stay; the session file is
 *    never touched.
 *
 * 2. **A `!` command reaches the model as a timeline.** The person sees the command's
 *    own bytes; what pi records, and would send, is that same plain text — both streams
 *    in one, no order, no timing. The capture took a timeline anyway, so the recorded
 *    message is swapped for it on the way out. The same swap every turn, so the prefix
 *    stays stable.
 *
 * Pure: the extension hands the messages in and keeps the views.
 */

const FULL_OR_DITTO = /^\[(?:\s*\d+\.\d{1,9}|=) (out|err)\] /;
/** The minimal form's tag, with or without a burst marker in front: `[out] x`, `[+0.5s] [err] x`. */
const MINIMAL_TAG = /^(?:\[\+?\d+\.\d{3}s\] )?\[(out|err)\] /;

/** How an aged result's marker begins; it stands where `--- timeline ---` stood. */
export const AGED_MARKER = "--- output, offsets aged out";

/** The marker line, naming the command that still has the offsets while the capture lasts. */
export function agedMarker(runId?: string): string {
	const where = runId ? `; \`busybox log ${runId} --stream timeline --lines 1:200\` has the offsets while the capture lasts` : "";
	return `${AGED_MARKER} (\`err|\` marks a stderr line${where}) ---`;
}

/**
 * A wrapped result without its offsets, or undefined when the text is not a wrapped
 * result or has been aged already.
 *
 * stdout lines become the command's own text and stderr lines keep an `err| ` mark, so
 * the one thing the tags existed for — a warning is not program output — survives.
 */
export function ageTimeline(text: string): string | undefined {
	if (!/^run=R\d+ /m.test(text) || !/^--- timeline ---$/m.test(text)) return undefined;
	const runId = /^run=(R\d+) /m.exec(text)?.[1];
	let isChanged = false;
	const lines = text.split("\n").map((line) => {
		if (line === "--- timeline ---") {
			isChanged = true;
			return agedMarker(runId);
		}
		const match = MINIMAL_TAG.exec(line) ?? FULL_OR_DITTO.exec(line);
		if (!match) return line;
		isChanged = true;
		const own = line.slice(match[0].length);
		return match[1] === "err" ? `err| ${own}` : own;
	});
	return isChanged ? lines.join("\n") : undefined;
}

interface TextPart {
	type: string;
	text?: string;
}

/** The fields of pi's messages this module reads; everything else is passed through. */
export interface ContextMessage {
	role: string;
	toolName?: string;
	content?: unknown;
	timestamp?: number;
	command?: string;
	output?: string;
}

/**
 * Age every wrapped bash result older than the latest compaction summary.
 *
 * Returns the same array when nothing changed, so the caller can tell pi "unchanged" and
 * keep mid-conversation system messages (and the cached prefix) where they are.
 */
export function ageOutMessages<T extends ContextMessage>(messages: readonly T[]): T[] {
	let cut = 0;
	for (const message of messages) {
		if (message.role === "compactionSummary" && typeof message.timestamp === "number") cut = Math.max(cut, message.timestamp);
	}
	if (cut === 0) return messages as T[];
	let isChanged = false;
	const out = messages.map((message) => {
		if (message.role !== "toolResult" || message.toolName !== "bash") return message;
		if (typeof message.timestamp !== "number" || message.timestamp >= cut) return message;
		if (!Array.isArray(message.content)) return message;
		let isAged = false;
		const content = (message.content as TextPart[]).map((part) => {
			if (part.type !== "text" || typeof part.text !== "string") return part;
			const aged = ageTimeline(part.text);
			if (aged === undefined) return part;
			isAged = true;
			return { ...part, text: aged };
		});
		if (!isAged) return message;
		isChanged = true;
		return { ...message, content };
	});
	return isChanged ? out : (messages as T[]);
}

/** One `!` command's timeline, kept for the model. */
export interface UserView {
	/** The command pi was asked to run (its own prefix, if any, in front). */
	command: string;
	/** When the command ended, ms since the epoch: pi records its message at that moment. */
	endedAt: number;
	/** What the model should read instead of the plain bytes. */
	view: string;
}

/** How far apart the end of the run and pi's record of it may be and still be the same command. */
const MATCH_WINDOW_MS = 5_000;

/**
 * Swap each recorded `!` command's plain output for its timeline, where one was kept.
 *
 * Matched by the moment it ended and by the command text: pi records the message as the
 * backend returns. Returns the same array when nothing matched.
 */
export function swapUserBash<T extends ContextMessage>(messages: readonly T[], views: readonly UserView[]): T[] {
	if (views.length === 0) return messages as T[];
	let isChanged = false;
	const out = messages.map((message) => {
		if (message.role !== "bashExecution" || typeof message.timestamp !== "number" || typeof message.command !== "string") return message;
		const stamp = message.timestamp;
		const command = message.command;
		let best: UserView | undefined;
		for (const view of views) {
			if (Math.abs(view.endedAt - stamp) > MATCH_WINDOW_MS || !view.command.endsWith(command)) continue;
			if (!best || Math.abs(view.endedAt - stamp) < Math.abs(best.endedAt - stamp)) best = view;
		}
		if (!best || best.view === message.output) return message;
		isChanged = true;
		return { ...message, output: best.view };
	});
	return isChanged ? out : (messages as T[]);
}
