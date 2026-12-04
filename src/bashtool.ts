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
 * `bash`, re-registered so the timeline reaches the model but not the screen.
 *
 * pi's built-in `bash` runner is reused unchanged — `createBashToolDefinition` — so
 * command execution, output truncation, temp files, process-tree killing and signal
 * handling stay exactly as they were. Three things are added:
 *
 * 1. `execute` hands the command to the timeline wrapper and passes the *wrapped* text to
 *    pi's runner. Here, and not in the `tool_call` hook: a hook that rewrites
 *    `event.input.command` shows every later extension's `tool_call` handler the wrapper
 *    instead of what the model wrote — a permission or safety extension would be matching
 *    its rules against `busybox run … -c '…'`. In `execute` the call id, the command and
 *    pi's `timeout` are all at hand, and nobody else's view of the call changes.
 * 2. `renderResult` draws the command's own lines, with the wrapper's decoration
 *    stripped, for the TUI and for HTML exports — by handing the stripped text to pi's
 *    own renderer, so the collapsed preview, the expand key, the truncation warning and
 *    the timer are pi's. The tool *result* is untouched, so the model still reads the
 *    offsets and the session still stores them.
 *
 * 3. While the command runs, the person sees its output as it arrives. `run` prints its
 *    view only at exit, so without this a running call is blank for as long as the command
 *    takes; the running view is read from the capture instead (live.ts) and sent through
 *    pi’s `onUpdate`. The model is sent none of it — only the final result.
 *
 * Reading this file, the split is: `execute`/result = model, `renderResult` and the live
 * view = human.
 */
import { Text } from "@earendil-works/pi-tui";
import { createBashToolDefinition, type BashToolDetails, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasTimeline, stripTimeline } from "./display.ts";
import { liveEnabled, liveHandshake, startLiveFeed } from "./live.ts";

export interface TimelineBashOptions {
	/** Registration-time cwd; pi overrides it per call with the session cwd. */
	cwd: string;
	/**
	 * The wrapped form of a command, or undefined to run it as written (the wrapper is
	 * off, the binary is missing, a direct capture call, the `command` escape).
	 */
	wrap?: (command: string, timeoutSeconds: unknown, livePrelude?: string, readyFile?: string) => string | undefined;
	/** True when the installed busybox supports `run --ready-file` (no shell prelude needed). */
	useReadyFile?: () => boolean;
}

/**
 * The last command handed to pi's runner, as written and as run.
 *
 * For the testbench and for status output: with the wrapping done inside `execute`,
 * nothing outside this module would otherwise see the wrapped text.
 */
export const lastRun: { original?: string; wrapped?: string } = {};

/**
 * Register the bash override. Returns false when the host does not expose the bash
 * tool factory, so a different harness still gets a working extension.
 */
export function registerTimelineBash(pi: ExtensionAPI, options: TimelineBashOptions): boolean {
	if (typeof createBashToolDefinition !== "function") return false;
	const builtin = createBashToolDefinition(options.cwd);
	const builtinRender = (builtin as { renderResult?: (...args: unknown[]) => unknown }).renderResult;

	pi.registerTool({
		...builtin,
		// Execution is the built-in's; only the command text it is given differs.
		async execute(toolCallId, params, signal, onUpdate, ...rest) {
			const input = params as { command: string; timeout?: number };
			// A person is watching only when pi gave us somewhere to draw; `run` prints
			// nothing until the command exits, so the running view is read from its capture.
			const useReady = options.useReadyFile?.() === true;
			const live = onUpdate && liveEnabled() ? liveHandshake(process.platform, { readyFile: useReady }) : undefined;
			const wrapped = options.wrap?.(input.command, input.timeout, live?.prelude || undefined, live?.readyFile);
			lastRun.original = input.command;
			lastRun.wrapped = wrapped;
			if (!wrapped || !live || !onUpdate) {
				live?.cleanup();
				return builtin.execute(toolCallId, (wrapped ? { ...input, command: wrapped } : params) as typeof params, signal, onUpdate, ...rest);
			}
			// What pi's own runner sends first: an empty update, which is what puts the call
			// into its running state (the timer) before there is any output to show.
			onUpdate({ content: [], details: undefined });
			const feed = startLiveFeed({
				handshake: live,
				onText: (text) => onUpdate({ content: [{ type: "text", text }], details: undefined }),
			});
			try {
				// pi's own partial updates are withheld: all it could show is `run`'s exit-time
				// view, timeline and all, flashing by an instant before the result replaces it.
				return await builtin.execute(toolCallId, { ...input, command: wrapped } as typeof params, signal, undefined, ...rest);
			} finally {
				feed.stop();
			}
		},
		renderResult(result, renderOptions, theme, ...rest) {
			const text = result.content
				.map((part) => (part.type === "text" ? part.text : ""))
				.join("\n");
			const details = result.details as BashToolDetails | undefined;
			// The running view is the command's own bytes, read from the capture: nothing in it is
			// the wrapper's, so nothing is stripped (a line that merely looked like `[0.5 out] …`,
			// `timing: …` or `run=R9 …` used to vanish from it).
			const body = !renderOptions.isPartial && hasTimeline(text) ? stripTimeline(text) : text;
			if (typeof builtinRender === "function" && rest.length > 0) {
				// pi's renderer, on the command's own lines: its preview, its expand hint, its
				// "Full output" warning. It needs the render context pi passes as a fourth
				// argument; without one (an older host, a test) the plain fallback below draws.
				return builtinRender.call(builtin, { ...result, content: [{ type: "text", text: body }] }, renderOptions, theme, ...rest) as ReturnType<
					NonNullable<typeof builtin.renderResult>
				>;
			}
			let shown = body;
			if (details?.fullOutputPath) {
				// pi keeps the full output in a temp file when it truncates; the human still
				// needs the way back to it.
				shown += `\n${theme.fg("dim", `(full output: ${details.fullOutputPath})`)}`;
			}
			if (renderOptions.isPartial) return new Text(theme.fg("dim", shown || "(running…)"), 0, 0);
			return new Text(shown, 0, 0);
		},
	});
	return true;
}
