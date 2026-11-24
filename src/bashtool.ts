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
 * pi's built-in `bash` runner is reused unchanged — `createBashToolDefinition` with a
 * `spawnHook` — so command execution, output truncation, temp files, process-tree
 * killing and signal handling stay exactly as they were. Two things are added:
 *
 * 1. the spawn hook hands the command to the timeline wrapper (one place, at execute
 *    time, where pi's `timeout` parameter is known);
 * 2. `renderResult` draws the command's own lines, with the wrapper's decoration
 *    stripped, for the TUI and for HTML exports. The tool *result* is untouched, so the
 *    model still reads the offsets and the session still stores them.
 *
 * Reading this file, the split is: `execute`/result = model, `renderResult` = human.
 */
import { Text } from "@earendil-works/pi-tui";
import { createBashToolDefinition, type BashToolDetails, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasTimeline, stripTimeline } from "./display.ts";

export interface TimelineBashOptions {
	/** Registration-time cwd; pi overrides it per call with the session cwd. */
	cwd: string;
}

/**
 * Register the bash override. Returns false when the host does not expose the bash
 * tool factory, so a different harness still gets a working extension.
 */
export function registerTimelineBash(pi: ExtensionAPI, options: TimelineBashOptions): boolean {
	if (typeof createBashToolDefinition !== "function") return false;
	// No spawnHook: the command is already wrapped by the time the tool runs (the tool_call
	// hook does it, because that is where pi's per-call timeout is known). This override
	// exists for the renderer, and reuses pi's runner for everything else.
	const builtin = createBashToolDefinition(options.cwd);

	pi.registerTool({
		...builtin,
		// Execution is the built-in's; only the result rendering differs.
		renderResult(result, renderOptions, theme) {
			const text = result.content
				.map((part) => (part.type === "text" ? part.text : ""))
				.join("\n");
			const details = result.details as BashToolDetails | undefined;
			let body = hasTimeline(text) ? stripTimeline(text) : text;
			if (details?.fullOutputPath) {
				// pi keeps the full output in a temp file when it truncates; the human still
				// needs the way back to it.
				body += `\n${theme.fg("dim", `(full output: ${details.fullOutputPath})`)}`;
			}
			if (renderOptions.isPartial) return new Text(theme.fg("dim", body || "(running…)"), 0, 0);
			return new Text(body, 0, 0);
		},
	});
	return true;
}
