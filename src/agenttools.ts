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
 * The three model tools over the packaged busybox's agent applets.
 *
 * They live in their own module so the extension's own concerns (update checks, PATH
 * and applet wiring) stay readable, and so a test can load the tools without the
 * session start machinery. Every guarantee they expose belongs to the binary; this
 * module only builds argv, parses JSON and renders text.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { blockReason, guardEnabled, guardVerdict, toolCommandReason, toolCommandVerdict, waitReason, waitVerdict } from "./guard.ts";
import { liveEnabled, liveHandshake, startLiveFeed } from "./live.ts";
import { DEFAULT_TIMEOUT_SECONDS, idleSecondsFor, isExternalWorkCommand, readIdleTimeout } from "./wrap.ts";
import { Type } from "typebox";
import {
	contentVersion,
	describeAppletFailure,
	formatLog,
	formatPeek,
	formatReplace,
	formatRun,
	formatWritefile,
	logArgs,
	type LogPayload,
	peekArgs,
	type PeekPayload,
	replaceAtomicRequestBody,
	replaceFilesRequestBody,
	replaceOneArgs,
	replaceRequestBody,
	replaceRequestArgs,
	replaceResults,
	type ReplaceEdit,
	type ReplaceFileBatch,
	type ReplacePayload,
	resolveVersion,
	runAppletJson,
	runArgs,
	type RunPayload,
	salvageRunPayload,
	writefileArgs,
	type WritefilePayload,
	writeRequestFile,
} from "./agentops.ts";

/** One result shape: the details payload differs per tool, so it is typed loosely. */
interface ToolOutcome {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown> | undefined;
	isError?: boolean;
}

/**
 * The candidate lines for an ambiguous replacement, read from the file.
 *
 * Measured over 24 h: twelve `AMBIGUOUS_MATCH` failures, each costing a turn — the applet
 * names the line numbers but not what is on them, so the model went and looked. Reading them
 * here turns that into one file read. Works off the message that is actually shown, because
 * the applet reports this error in text mode as well as in JSON.
 */
function ambiguousContexts(message: string, path: string | undefined, maxLines = 4): string {
	if (!path || !message.includes("AMBIGUOUS_MATCH") || !existsSync(path)) return "";
	const tail = message.slice(message.indexOf("candidate lines:")).split("\n")[0] ?? "";
	const lines = [...tail.matchAll(/\d{1,7}/g)].map((match) => Number(match[0])).filter((line) => line > 0).slice(0, maxLines);
	if (lines.length === 0) return "";
	try {
		const file = readFileSync(path, "utf-8").split("\n");
		const shown = lines.map((line) => `  ${line}: ${(file[line - 1] ?? "").trim().slice(0, 120)}`);
		return `\nThe candidates, so you can widen \`old\` without a search:\n${shown.join("\n")}\nPass \`expect: ${lines.length}\` to replace all of them, or include more context to pick one.`;
	} catch {
		return "";
	}
}

interface CachedCaps {
	idleCpu: boolean;
	runReady: boolean;
	writefile: boolean;
	logFollow: boolean;
	lua: boolean;
}

export function registerAgentTools(pi: ExtensionAPI, binDir: string): void {
	// Capabilities of the installed binary (`--caps --format json`), cached for ten minutes
	// in case the binary is updated mid-session.
	let capsCache: { at: number; answer: Promise<CachedCaps> } | undefined;
	const getCaps = (): Promise<CachedCaps> => {
		if (!capsCache || Date.now() - capsCache.at > 600_000) {
			capsCache = {
				at: Date.now(),
				answer: runAppletJson<{ features?: unknown }>({ binDir, applet: "--caps", args: ["--format", "json"], timeoutMs: 10_000 }).then(
					(caps) => {
						const list = Array.isArray(caps.json?.features) ? (caps.json.features as unknown[]) : [];
						return {
							idleCpu: list.includes("idle-cpu"),
							runReady: list.includes("run-ready"),
							writefile: list.includes("writefile"),
							logFollow: list.includes("log-follow"),
							lua: list.includes("lua"),
						};
					},
					() => ({ idleCpu: false, runReady: false, writefile: false, logFollow: false, lua: false }),
				),
			};
		}
		return capsCache.answer;
	};
	pi.registerTool({
		name: "busybox_peek",
		label: "BusyBox Peek",
		description:
			"Read a file through the packaged `busybox peek`: numbered lines, an explicit byte budget, and the file's sha256 version " +
			"taken from the same bytes that were printed. " +
			"'lines' takes a 1-based inclusive range (120:180, 120:+40 relative span, 7, :40); 'around' takes a literal string (or a regex with regex=true) with optional 'context' or asymmetric 'before'/'after' and merges overlapping windows; " +
			"'max_bytes' caps the returned bytes and a truncated answer carries a 'next' byte offset to continue from, so nothing is skipped. " +
			"Binary files are reported, not dumped. Use it instead of read when the version must guard a later busybox_replace, or when the answer must fit a byte budget.",
		promptSnippet: "Read a file with a version hash, line range and byte budget (busybox peek)",
		promptGuidelines: [
			"Use busybox_peek when you need a file's sha256 version to guard an edit, when you want lines around a literal match, or when output must stay inside a byte budget; plain reading is fine with read.",
		],
		parameters: Type.Object({
			path: Type.String({ description: "File to read." }),
			lines: Type.Optional(Type.String({ description: "1-based range: 'A:B', 'A:+N' (relative span), 'A' or ':B'." })),
			around: Type.Optional(Type.String({ description: "Show windows around each match of this literal string." })),
			context: Type.Optional(Type.Number({ description: "Symmetric context lines for around (default 10)." })),
			before: Type.Optional(Type.Number({ description: "Lines before each around match (overrides context before)." })),
			after: Type.Optional(Type.Number({ description: "Lines after each around match (overrides context after)." })),
			regex: Type.Optional(Type.Boolean({ description: "Treat 'around' as a POSIX extended regex." })),
			from_byte: Type.Optional(
				Type.Number({ description: "Continue at this byte offset (the 'next' value of a truncated read)." }),
			),
			max_bytes: Type.Optional(Type.Number({ description: "Byte budget for the printed content (default 16384)." })),
		}),
		async execute(_toolCallId, params, signal): Promise<ToolOutcome> {
			if (params.from_byte !== undefined && (params.lines !== undefined || params.around !== undefined)) {
				// With `lines` the applet refuses; with `around` it answered a blank line and the same
				// `next` offset again, for ever.
				return {
					content: [{ type: "text", text: "from_byte cannot be combined with 'lines' or 'around': to continue a truncated read, pass from_byte alone" }],
					details: undefined,
					isError: true,
				};
			}
			const result = await runAppletJson<PeekPayload>({
				binDir,
				applet: "peek",
				args: peekArgs(params),
				signal,
				timeoutMs: 30_000,
			});
			const failure = describeAppletFailure(result);
			const payload = result.json;
			return {
				content: [{ type: "text", text: failure ?? (payload ? formatPeek(payload) : "peek printed no result") }],
				details: { paths: [params.path], peek: payload ?? undefined, exit: result.status },
				isError: failure !== undefined || (result.status ?? 0) !== 0 || payload?.error !== undefined,
			};
		},
	});

	pi.registerTool({
		name: "busybox_replace",
		label: "BusyBox Replace",
		description:
			"Replace exact text (or POSIX ERE regex with `regex: true` and `\\1`–`\\9`/`$1`–`$9` capture-group expansion on 0.8.2+) in one file — or across several files atomically with `files` — through `busybox replace`: each write is atomic, and several edits are applied together transactionally so an edit that would not apply leaves files untouched. " +
			"A mismatched 'sha256' (from busybox_peek: the full hash or the short prefix it printed) is refused as STALE_INPUT rather than applied. " +
			"Each item in 'edits' uses keys `old` and `new` (NOT `oldText`/`newText`), optional `expect` (default 1) or `all: true` (>= 1 match), and optional `regex: true`. " +
			"'dry_run' prints a bounded diff and writes nothing. " +
			"Use it over edit when you have a version hash to guard against, when applying regex/all/multi-file edits atomically, or when several edits must succeed or fail together.",
		promptSnippet: "Guarded, transactional literal/regex replacement across one or multiple files (busybox replace)",
		promptGuidelines: [
			"Prefer busybox_replace over edit (or python3 scripts) when a sha256 version from busybox_peek is available, when using all:true or regex:true ($1/\\1 backrefs), or when applying multiple edits atomically across one file (path+edits) or several files (files:[{path,edits}]): pass edits:[{old, new}] (not oldText/newText); dry_run gives a diff without writing.",
		],
		parameters: Type.Object({
			path: Type.Optional(Type.String({ description: "File to edit (single-file form; mutually exclusive with 'files')." })),
			edits: Type.Optional(
				Type.Array(
					Type.Object({
						old: Type.String({ description: "Exact text to replace, or POSIX ERE regex when regex=true (key is 'old', not 'oldText')." }),
						new: Type.String({ description: "Replacement text (key is 'new', not 'newText'; supports \\1–\\9 and $1–$9 when regex=true; empty deletes)." }),
						expect: Type.Optional(Type.Number({ description: "Required match count (default 1; -1 replaces all)." })),
						all: Type.Optional(Type.Boolean({ description: "Replace all occurrences (requires >= 1 match)." })),
						regex: Type.Optional(Type.Boolean({ description: "Treat 'old' as a POSIX extended regex and expand \\1–\\9 / $1–$9 in 'new'." })),
					}),
					{ description: "Edits validated against the file before any write; each item has keys `old` and `new`." },
				),
			),
			files: Type.Optional(
				Type.Array(
					Type.Object({
						path: Type.String({ description: "File path in this multi-file atomic batch." }),
						sha256: Type.Optional(Type.String({ description: "Optional per-file content version from busybox_peek (full or short prefix)." })),
						edits: Type.Array(
							Type.Object({
								old: Type.String({ description: "Text or POSIX ERE regex (when regex=true) to replace." }),
								new: Type.String({ description: "Replacement text (supports \\1–\\9 / $1–$9 when regex=true)." }),
								expect: Type.Optional(Type.Number({ description: "Required match count (default 1; -1 replaces all)." })),
								all: Type.Optional(Type.Boolean({ description: "Replace all occurrences (requires >= 1 match)." })),
								regex: Type.Optional(Type.Boolean({ description: "Treat 'old' as a POSIX extended regex." })),
							}),
						),
					}),
					{ description: "Multi-file preflight-all-then-commit batch (0.8.2+; mutually exclusive with top-level 'path'/'edits')." },
				),
			),
			sha256: Type.Optional(
				Type.String({
					description:
						"Content version from busybox_peek: the full hash or the short prefix it printed. A mismatch is STALE_INPUT and nothing is written.",
				}),
			),
			dry_run: Type.Optional(Type.Boolean({ description: "Print the diff, change nothing." })),
			follow: Type.Optional(Type.Boolean({ description: "Allow editing through a symlink (refused by default)." })),
			max_diff_bytes: Type.Optional(Type.Number({ description: "Cap the printed diff (default 4096)." })),
		}),
		async execute(_toolCallId, params, signal): Promise<ToolOutcome> {
			// Multi-file atomic batch form (busybox 0.8.2+ `{"files":[...]}`).
			if (params.files !== undefined) {
				if (params.path !== undefined || params.edits !== undefined) {
					return { content: [{ type: "text", text: "give either 'files' (multi-file batch) or 'path' + 'edits' (single file), not both" }], details: undefined, isError: true };
				}
				if (params.files.length === 0 || params.files.some((f) => f.edits.length === 0)) {
					return { content: [{ type: "text", text: "files batch requires at least one file and at least one edit per file" }], details: undefined, isError: true };
				}
				const resolvedFiles: ReplaceFileBatch[] = [];
				const allPaths = params.files.map((f) => f.path);
				for (const entry of params.files) {
					let wanted = entry.sha256?.replace(/^sha256:/, "");
					if (wanted && wanted.length < 64) {
						const current = await contentVersion({ binDir, path: entry.path, signal });
						if (current.error) {
							return { content: [{ type: "text", text: `${entry.path}: ${current.error}\nNo files changed.` }], details: { paths: allPaths, changed: false }, isError: true };
						}
						const resolved = resolveVersion(wanted, current.version);
						if (!resolved.ok) {
							return {
								content: [
									{
										type: "text",
										text: `${entry.path}: STALE_INPUT: content version is ${current.version ?? "unknown"}\nNo files changed. Re-read it with busybox_peek (not read/sed) to refresh sha256, or omit sha256 if you already verified the target lines.`,
									},
								],
								details: { paths: allPaths, changed: false, currentVersion: current.version },
								isError: true,
							};
						}
						wanted = resolved.full;
					}
					resolvedFiles.push({ path: entry.path, ...(wanted ? { sha256: wanted } : {}), edits: entry.edits as ReplaceEdit[] });
				}
				const result = await runAppletJson<ReplacePayload>({
					binDir,
					applet: "replace",
					args: replaceRequestArgs({ dry_run: params.dry_run, follow: params.follow, max_diff_bytes: params.max_diff_bytes, requestPath: "-" }),
					stdin: replaceFilesRequestBody(resolvedFiles),
					signal,
					timeoutMs: 60_000,
				});
				const failure = describeAppletFailure(result);
				const payload = result.json;
				const isError = failure !== undefined || (result.status ?? 0) !== 0 || payload?.error !== undefined;
				const changed = !isError && params.dry_run !== true && replaceResults(payload ?? { schema: 1 }).some((r) => r.changed !== false && r.status === "ok");
				return {
					content: [{ type: "text", text: failure ?? (payload ? formatReplace(payload, { dryRun: params.dry_run === true, atomic: true }) : "replace printed no result") }],
					details: { paths: allPaths, changed, atomic: true, replace: payload ?? undefined, exit: result.status },
					isError,
				};
			}

			if (!params.path) {
				return { content: [{ type: "text", text: "replace needs 'path' + 'edits' (or 'files')" }], details: undefined, isError: true };
			}
			const targetPath = params.path;
			const edits = params.edits ?? [];
			if (edits.length === 0) {
				return { content: [{ type: "text", text: "replace needs at least one edit" }], details: undefined, isError: true };
			}
			let wanted = params.sha256?.replace(/^sha256:/, "");
			// `peek` prints a shortened version, so a copied prefix has to work: it is
			// resolved against the file as it stands now, and the applet then compares the
			// full value under its own lock.
			if (wanted && wanted.length < 64) {
				const current = await contentVersion({ binDir, path: targetPath, signal });
				if (current.error) {
					return {
						content: [{ type: "text", text: `${targetPath}: ${current.error}\nNo files changed.` }],
						details: undefined,
						isError: true,
					};
				}
				const resolved = resolveVersion(wanted, current.version);
				if (!resolved.ok) {
					return {
						content: [
							{
								type: "text",
								text:
									`${targetPath}: STALE_INPUT: content version is ${current.version ?? "unknown"}` +
									"\nNo files changed. Re-read it with busybox_peek (not read/sed) to refresh sha256, or omit sha256 if you already verified the target lines.",
							},
						],
						details: { paths: [targetPath], changed: false, currentVersion: current.version },
						isError: true,
					};
				}
				wanted = resolved.full;
			}
			let request: { path: string; cleanup: () => void } | undefined;
			let atomicTx = false;
			let requestStdin: string | undefined;
			try {
				let argsOut: string[];
				if (edits.length === 1) {
					argsOut = replaceOneArgs({ ...params, path: targetPath, edit: edits[0] as ReplaceEdit, sha256: wanted });
				} else {
					const caps = await getCaps();
					if (caps.runReady) {
						// Native transactional multi-edit: checks `sha256` and every edit under one
						// `flock`, rolling back completely if any edit fails — one spawn, no temp file.
						atomicTx = true;
						requestStdin = replaceAtomicRequestBody(targetPath, edits as ReplaceEdit[], wanted);
						argsOut = replaceRequestArgs({ ...params, requestPath: "-" });
					} else {
						// Older build (<= 0.7.0): several edits go through a temp --request file,
						// which re-reads the file per edit; check sha256 and dry-run first.
						if (wanted) {
							const current = await contentVersion({ binDir, path: targetPath, signal });
							if (current.error) {
								return {
									content: [{ type: "text", text: `${targetPath}: ${current.error}\nNo files changed.` }],
									details: undefined,
									isError: true,
								};
							}
							if (current.version?.replace(/^sha256:/, "") !== wanted) {
								return {
									content: [
										{
											type: "text",
											text:
												`${targetPath}: STALE_INPUT: content version is ${current.version}` +
												"\nNo files changed. Re-read it with busybox_peek (not read/sed) to refresh sha256, or omit sha256 if you already verified the target lines.",
										},
									],
									details: { paths: [targetPath], changed: false, currentVersion: current.version },
									isError: true,
								};
							}
						}
						request = writeRequestFile(replaceRequestBody(targetPath, edits as ReplaceEdit[]));
						argsOut = replaceRequestArgs({ ...params, requestPath: request.path });
						if (params.dry_run !== true) {
							// The applet applies a batch one edit at a time. Checked first as a dry run: if any
							// edit would not apply, none is written. (Edits that depend on one another can
							// still pass here and fail for real — the description says so.)
							const check = await runAppletJson<ReplacePayload>({
								binDir,
								applet: "replace",
								args: replaceRequestArgs({ ...params, dry_run: true, requestPath: request.path }),
								signal,
								timeoutMs: 60_000,
							});
							const checkFailure = describeAppletFailure(check);
							const wouldFail = check.json ? replaceResults(check.json).some((each) => each.status !== "ok") : false;
							if (checkFailure !== undefined || check.json?.error !== undefined || wouldFail) {
								const rendered = checkFailure ?? (check.json ? formatReplace(check.json, { dryRun: true }) : "replace printed no result");
								const suffix = rendered.includes("The candidates, so you can widen") ? "" : ambiguousContexts(rendered, targetPath);
								return {
									content: [
										{
											type: "text",
											text: `${rendered}${suffix}\nNo files changed: the edits were checked together before any was written.`,
										},
									],
									details: { paths: [targetPath], changed: false, replace: check.json ?? undefined, exit: check.status, preflight: true },
									isError: true,
								};
							}
						}
					}
				}
				const result = await runAppletJson<ReplacePayload>({
					binDir,
					applet: "replace",
					args: argsOut,
					...(requestStdin !== undefined ? { stdin: requestStdin } : {}),
					signal,
					timeoutMs: 60_000,
				});
				const failure = describeAppletFailure(result);
				const payload = result.json;
				const isError = failure !== undefined || (result.status ?? 0) !== 0 || payload?.error !== undefined;
				const changed = !isError && params.dry_run !== true && payload?.changed !== false;
				return {
					content: [{ type: "text", text: (() => {
						const shown = failure ?? (payload ? formatReplace(payload, { dryRun: params.dry_run === true, atomic: atomicTx }) : "replace printed no result");
						// Newer builds embed `candidate_lines` in JSON, already rendered by formatReplace().
						return shown.includes("The candidates, so you can widen") ? shown : shown + ambiguousContexts(shown, targetPath);
					})() }],
					details: { paths: [targetPath], changed, replace: payload ?? undefined, exit: result.status, ...(atomicTx ? { atomic: true } : {}) },
					isError,
				};
			} finally {
				request?.cleanup();
			}
		},
	});

	pi.registerTool({
		name: "busybox_writefile",
		label: "BusyBox WriteFile",
		description:
			"Atomically create or overwrite a file through `busybox writefile` with precondition guards: " +
			"`must_not_exist: true` refuses if the file already exists (`ALREADY_EXISTS`), `sha256` refuses unless the current file still matches that version (`STALE_INPUT`, full hash or short prefix from `busybox_peek`), " +
			"`mkdir: true` creates parent directories, and `dry_run: true` validates preconditions and returns the hash without writing. " +
			"Writes via temp+rename and returns the new file's sha256 version. " +
			"Use it over `write` when creating a file without clobbering an existing one, or overwriting a whole file guarded by its version hash.",
		promptSnippet: "Atomic file creation/overwrite with must_not_exist and sha256 version guards (busybox writefile)",
		promptGuidelines: [
			"Use busybox_writefile over write when you must not clobber an existing file (must_not_exist: true) or when overwriting a whole file guarded by a sha256 version from busybox_peek.",
		],
		parameters: Type.Object({
			path: Type.String({ description: "Destination file path." }),
			content: Type.String({ description: "Full content to write." }),
			must_not_exist: Type.Optional(Type.Boolean({ description: "Refuse with ALREADY_EXISTS if path already exists." })),
			sha256: Type.Optional(
				Type.String({ description: "Require current file to match this sha256 (full or short prefix from busybox_peek)." }),
			),
			mkdir: Type.Optional(Type.Boolean({ description: "Create parent directories if missing." })),
			mode: Type.Optional(Type.String({ description: "Octal file mode, e.g. '0644' or '0755'." })),
			dry_run: Type.Optional(Type.Boolean({ description: "Validate preconditions and return hash without writing." })),
			follow: Type.Optional(Type.Boolean({ description: "Allow writing through a symlink (refused by default)." })),
		}),
		async execute(_toolCallId, params, signal): Promise<ToolOutcome> {
			if (params.must_not_exist && params.sha256) {
				return {
					content: [{ type: "text", text: "give either must_not_exist or sha256, not both" }],
					details: undefined,
					isError: true,
				};
			}
			const caps = await getCaps();
			if (!caps.writefile) {
				return {
					content: [
						{
							type: "text",
							text: "installed busybox does not include `writefile` - run managed_tools with action 'update' once the new release is available",
						},
					],
					details: undefined,
					isError: true,
				};
			}
			let wanted = params.sha256?.replace(/^sha256:/, "");
			if (wanted && wanted.length < 64) {
				const current = await contentVersion({ binDir, path: params.path, signal });
				if (current.error) {
					return {
						content: [{ type: "text", text: `${params.path}: ${current.error}\nThe file was not modified.` }],
						details: undefined,
						isError: true,
					};
				}
				const resolved = resolveVersion(wanted, current.version);
				if (!resolved.ok) {
					return {
						content: [
							{
								type: "text",
								text:
									`${params.path}: STALE_INPUT: content version is ${current.version ?? "unknown"}` +
									"\nThe file was not modified. Re-read it with busybox_peek to get the current version.",
							},
						],
						details: { paths: [params.path], changed: false, currentVersion: current.version },
						isError: true,
					};
				}
				wanted = resolved.full;
			}
			const result = await runAppletJson<WritefilePayload>({
				binDir,
				applet: "writefile",
				args: writefileArgs({
					path: params.path,
					must_not_exist: params.must_not_exist,
					sha256: wanted,
					mkdir: params.mkdir,
					mode: params.mode,
					dry_run: params.dry_run,
					follow: params.follow,
				}),
				stdin: params.content,
				signal,
				timeoutMs: 30_000,
			});
			const failure = describeAppletFailure(result);
			const payload = result.json;
			const isError = failure !== undefined || (result.status ?? 0) !== 0 || payload?.status !== "ok" || payload?.error !== undefined;
			const changed = !isError && params.dry_run !== true;
			return {
				content: [{ type: "text", text: failure ?? (payload ? formatWritefile(payload) : "writefile printed no result") }],
				details: { paths: [params.path], changed, writefile: payload ?? undefined, exit: result.status },
				isError,
			};
		},
	});

	pi.registerTool({
		name: "busybox_run",
		label: "BusyBox Run",
		description:
			"Run a command through `busybox run` and keep the evidence, or read that evidence back with 'run_id'. " +
			"stdout and stderr are captured separately into artifacts and only a bounded head-and-tail view is returned; " +
			"'view_truncated' means the view was cut while the capture is complete, so busybox_run run_id=... lines=\"200:280\" or match=<literal> retrieves the rest. " +
			"Exit codes: the command's own status when it finished, 3 when this wrapper timed out or was cancelled, 1 when it could not start - check timed_out/cancelled in the text rather than the number alone. " +
			"Give 'argv' to exec directly, or 'shell' for pipelines and shell syntax, never both. " +
			"A command that asks a question gets its answer from 'stdin'; nobody can type one. " +
			"bash calls are already wrapped in a timestamped `busybox run`, so use this tool when you need the structured record instead of the timeline. The child gets the same split pseudo-terminal (stdout line-buffered, stderr piped), so a program that buffers on a pipe still reports when each line happened. " +
			"Set 'effects' to get what the command created, changed or removed under its cwd.",
		promptSnippet: "Run a command with captured artifacts, or retrieve part of an earlier run's output (busybox run/log)",
		promptGuidelines: [
			"Use busybox_run when a command's output may need re-reading after truncation, or when stdout and stderr must be inspected separately: the capture is kept, so a second call with run_id retrieves lines the view left out. A nonzero exit_code is the command's status, not a failure of the tool.",
		],
		parameters: Type.Object({
			argv: Type.Optional(Type.Array(Type.String(), { description: "Program and arguments, exec'd verbatim." })),
			shell: Type.Optional(Type.String({ description: "Command line run through sh -c, for pipelines and redirection." })),
			cwd: Type.Optional(Type.String({ description: "Working directory for the child." })),
			stdin: Type.Optional(
				Type.String({
					description:
						"Text fed to the command's standard input, followed by end-of-file: the answers to its prompts, one per line (\"y\\n\"). Without it stdin is empty and a read returns end-of-file at once.",
				}),
			),
			timeout_s: Type.Optional(Type.Number({ description: "Kill the process group after this many seconds." })),
			max_bytes: Type.Optional(Type.Number({ description: "Byte budget for the returned view (default 12000)." })),
			run_id: Type.Optional(Type.String({ description: "Retrieve part of this earlier run instead of executing anything." })),
			lines: Type.Optional(Type.String({ description: "For run_id: 1-based inclusive line range of the artifact." })),
			match: Type.Optional(Type.String({ description: "For run_id: show artifact lines containing this literal string." })),
			context: Type.Optional(Type.Number({ description: "For match: context lines (default 3)." })),
			stream: Type.Optional(
				Type.Union([Type.Literal("stdout"), Type.Literal("stderr"), Type.Literal("both"), Type.Literal("timeline")], {
					description: "For run_id: which captured stream to read (default stdout). timeline interleaves both by timestamp.",
				}),
			),
			meta: Type.Optional(Type.Boolean({ description: "For run_id: print the run's metadata only." })),
			effects: Type.Optional(
				Type.Boolean({
					description:
						"Report what the command created, changed or removed under its cwd, as an `effects:` section. Costs a bounded tree scan, so ask for it when the command may have written files you care about.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate): Promise<ToolOutcome> {
			const retrieving = params.run_id !== undefined;
			if (retrieving && (params.argv !== undefined || params.shell !== undefined)) {
				return {
					content: [{ type: "text", text: "give either run_id (retrieve) or argv/shell (execute), not both" }],
					details: undefined,
					isError: true,
				};
			}
			if (!retrieving && params.argv !== undefined && params.argv.length === 0) {
			return { content: [{ type: "text", text: "argv is empty: give the program and its arguments, or use 'shell'" }], details: undefined, isError: true };
		}
		if (!retrieving && params.argv === undefined && params.shell === undefined) {
				return { content: [{ type: "text", text: "run needs argv, shell or run_id" }], details: undefined, isError: true };
			}
			if (!retrieving && params.argv !== undefined && params.shell !== undefined) {
				return {
					content: [{ type: "text", text: "give either argv (exec) or shell (sh -c), not both" }],
					details: undefined,
					isError: true,
				};
			}

			if (retrieving) {
				const query = { ...params, run_id: params.run_id as string };
				const run = (stream?: string) =>
					runAppletJson<LogPayload>({
						binDir,
						applet: "log",
						// `--stream both` emits two JSON objects rather than one, so the streams are
						// asked for one at a time and the answer that matched is the one shown.
						args: logArgs(stream ? { ...query, stream } : query),
						signal,
						timeoutMs: 60_000,
					});

				let result = await run();
				// A literal match with no stream named means "find this line": stderr is where
				// most diagnostics live, and answering NOT_FOUND on stdout alone costs a call.
				if (params.match !== undefined && params.stream === undefined && result.json?.code === "NOT_FOUND") {
					const onErr = await run("stderr");
					if (onErr.json?.code !== "NOT_FOUND") result = onErr;
				}
				const failure = describeAppletFailure(result);
				const payload = result.json;
				return {
					content: [{ type: "text", text: failure ?? (payload ? formatLog(payload) : "log printed no result") }],
					details: { paths: [], log: payload ?? undefined, exit: result.status },
					isError: failure !== undefined || (result.status ?? 0) !== 0 || payload?.error !== undefined,
				};
			}

			// The same view-correctness guard as bash calls: a stream merge at the tail of
			// the `shell` script is refused before running, so the capture never lies.
			if (guardEnabled() && params.shell !== undefined) {
				const asCommand = toolCommandVerdict(params.shell);
				if (asCommand) {
					return {
						content: [{ type: "text", text: toolCommandReason(asCommand) }],
						details: { blocked: `${asCommand.name} typed as a command` },
						isError: true,
					};
				}
				const wait = waitVerdict(params.shell);
				if (wait) {
					return {
						content: [{ type: "text", text: waitReason(wait) }],
						details: { blocked: `sleep ${wait.seconds}` },
						isError: true,
					};
				}
				const merge = guardVerdict(params.shell);
				if (merge) {
					return {
						content: [{ type: "text", text: blockReason(merge) }],
						details: { blocked: merge.label },
						isError: true,
					};
				}
			}
			// Always give the applet a deadline: it kills the child process group, and this
			// wrapper only sends a single signal to the applet itself.
			// `run --timeout 0` fires before the command starts, and a negative one is refused.
			const budget = params.timeout_s !== undefined && params.timeout_s > 0 ? Math.max(1, Math.ceil(params.timeout_s)) : DEFAULT_TIMEOUT_SECONDS;
			// The same silence watchdog as bash calls: `idle=true` is a hang signature.
			// Only where it cannot kill a command that is working: see `idleSecondsFor`.
			const caps = await getCaps();
			const idle = idleSecondsFor({
				idleSeconds: readIdleTimeout(),
				askedSeconds: params.timeout_s !== undefined && params.timeout_s > 0 ? budget : undefined,
				isCpuAware: caps.idleCpu,
				isExternalWork: params.shell !== undefined && isExternalWorkCommand(params.shell),
			});
			// `run` prints its JSON at exit and nothing before: the person watching gets the
			// command’s output as it arrives from the capture instead (live.ts). Newer builds
			// support `--ready-file`, so no shell prelude or `sh -c` wrapper is needed at all.
			const live = onUpdate && liveEnabled() ? liveHandshake(process.platform, { readyFile: caps.runReady }) : undefined;
			const guest = !live || live.readyFile
				? { argv: params.argv, shell: params.shell }
				: params.shell !== undefined
					? { argv: undefined, shell: live.prelude + params.shell }
					: { argv: ["sh", "-c", `${live.prelude}exec -- "$@"`, "sh", ...(params.argv ?? [])], shell: undefined };
			const feed = live && onUpdate
				? startLiveFeed({ handshake: live, onText: (text) => onUpdate({ content: [{ type: "text", text }], details: { live: true } }) })
				: undefined;
			const result = await runAppletJson<RunPayload>({
				binDir,
				applet: "run",
				args: runArgs({
					...params,
					...guest,
					timeout_s: budget,
					idle_s: idle,
					effects: params.effects === true,
					...(live?.readyFile ? { ready_file: live.readyFile } : {}),
				}),
				// Forward cwd to the spawned `run` process too so `-x/--effects` scans the target cwd.
				...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
				// `run` passes its own stdin on to the child, through the pty or not, and ends
				// it with end-of-file; with nothing given the child reads end-of-file at once.
				...(params.stdin !== undefined ? { stdin: params.stdin } : {}),
				signal,
				// The applet owns the real deadline; this one is only a backstop so a wedged
				// wrapper cannot hold the tool open forever.
				timeoutMs: (budget + 15) * 1000,
			}).finally(() => feed?.stop());
			// A truncated view is emitted as two adjacent quoted strings by this build, so
			// the payload has to be recovered from the text rather than re-run.
			const payload = result.json ?? salvageRunPayload(result.stdout);
			const failure = payload ? undefined : describeAppletFailure(result);
			// A nonzero child exit is the command's result, not a tool failure: the whole
			// point is that a failing test suite still reports its output and status.
			const wrapperFailed =
				failure !== undefined ||
				payload?.status === "error" ||
				payload?.timed_out === true ||
				payload?.cancelled === true ||
				payload?.error !== undefined ||
				// An idle kill stopped the command. Reaching this clause already means the
				// timeout and cancellation clauses were false: no exit code is the tell.
				payload?.exit_code === -1;
			const touchedPaths = Array.isArray(payload?.effects)
				? payload.effects.map((entry) => entry.path).filter((path): path is string => typeof path === "string")
				: [];
			return {
				content: [{ type: "text", text: failure ?? (payload ? formatRun(payload, { idleSeconds: idle, cwd: params.cwd }) : "run printed no result") }],
				details: { paths: touchedPaths, run: payload ?? undefined, exit: result.status, salvaged: result.json === undefined && payload !== undefined },
				isError: wrapperFailed,
			};
		},
	});

	pi.registerTool({
		name: "busybox_lua",
		label: "BusyBox Lua",
		description:
			"Run an embedded Lua 5.4 script (with 12 native C `bb.*` helpers) to collapse multi-stage tasks into a single ~10ms call instead of chaining multiple tool calls or ad-hoc python3/node scripts. " +
			"Built-in `bb` table: `bb.glob(pat)`, `bb.readfile(path)`, `bb.writefile(path, str)` (atomic temp+rename), `bb.sha256(str)`, `bb.json_decode(s)`, `bb.json_encode(v)`, `bb.pcre_match(pat, s [, icase])`, `bb.pcre_gsub(pat, s, repl [, icase])`, `bb.sqlite_query(db, sql)`, `bb.treesitter_sexp(lang, code)` (14 languages), `bb.zstd_compress(s [, lvl])`, `bb.zstd_decompress(s)`. " +
			"Standard `io.popen` / `os.execute` inherit the managed PATH (`rg`, `fd`, `jq`, `yq`, `busybox`, etc.). " +
			"Executes inside `busybox run` so stdout/stderr stay separate, oversized output is retrievable via `busybox_run` `run_id`, and `effects: true` reports all files created/changed/removed under `cwd`.",
		promptSnippet: "Run multi-stage Lua 5.4 scripts with native bb.* JSON/PCRE2/SQLite/tree-sitter/zstd/atomic-write helpers",
		promptGuidelines: [
			"Use busybox_lua to collapse 2+ stage tasks (glob/scan -> read -> parse JSON/PCRE2/SQLite/tree-sitter -> transform/aggregate -> atomic bb.writefile or io.popen orchestration) into one fast call instead of chaining multiple tool calls or ad-hoc python3/node scripts (load the busybox-lua skill for bb.* recipes).",
		],
		parameters: Type.Object({
			code: Type.Optional(Type.String({ description: "Inline Lua 5.4 source to execute (mutually exclusive with 'file'). No shell escaping required." })),
			file: Type.Optional(Type.String({ description: "Path to a .lua script file to execute (mutually exclusive with 'code')." })),
			args: Type.Optional(Type.Array(Type.String(), { description: "Positional arguments exposed to Lua as `arg[1..N]`." })),
			stdin: Type.Optional(Type.String({ description: "Optional text piped into Lua's stdin (`io.read('*a')`)." })),
			cwd: Type.Optional(Type.String({ description: "Working directory for the script." })),
			timeout_s: Type.Optional(Type.Number({ description: "Wall-clock timeout in seconds (default 30, max 300)." })),
			max_bytes: Type.Optional(Type.Number({ description: "Byte budget for the returned view (default 16384); full capture stays retrievable via busybox_run run_id." })),
			effects: Type.Optional(Type.Boolean({ description: "Report files created, changed, or removed under `cwd` (default false)." })),
		}),
		async execute(_toolCallId, params, signal): Promise<ToolOutcome> {
			if (params.code !== undefined && params.file !== undefined) {
				return { content: [{ type: "text", text: "give either 'code' or 'file', not both" }], details: undefined, isError: true };
			}
			if (params.code === undefined && params.file === undefined) {
				return { content: [{ type: "text", text: "busybox_lua requires 'code' (inline Lua source) or 'file' (path to a .lua script)" }], details: undefined, isError: true };
			}
			if (params.code !== undefined && params.code.trim().length === 0) {
				return { content: [{ type: "text", text: "'code' is empty" }], details: undefined, isError: true };
			}
			const caps = await getCaps();
			if (!caps.lua) {
				return {
					content: [{ type: "text", text: "installed busybox does not include `lua` - run managed_tools with action 'update'" }],
					details: undefined,
					isError: true,
				};
			}
			const scriptArgs = Array.isArray(params.args) ? params.args.map(String) : [];
			const requestedTimeout = typeof params.timeout_s === "number" && Number.isFinite(params.timeout_s) && params.timeout_s > 0 ? params.timeout_s : 30;
			const timeoutS = Math.min(300, Math.max(1, Math.ceil(requestedTimeout)));
			const maxBytes = typeof params.max_bytes === "number" && Number.isFinite(params.max_bytes) && params.max_bytes > 0 ? Math.floor(params.max_bytes) : 16_384;
			const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd : undefined;
			const idle = idleSecondsFor({
				idleSeconds: readIdleTimeout(),
				askedSeconds: timeoutS,
				isCpuAware: caps.idleCpu,
			});

			let tempDir: string | undefined;
			try {
				let scriptPath = params.file as string;
				if (params.code !== undefined) {
					tempDir = mkdtempSync(join(tmpdir(), "pi-lua-"));
					scriptPath = join(tempDir, "script.lua");
					writeFileSync(scriptPath, params.code, { encoding: "utf-8", mode: 0o600 });
				}
				const result = await runAppletJson<RunPayload>({
					binDir,
					applet: "run",
					args: runArgs({
						argv: [busyboxBinaryPath(binDir), "lua", scriptPath, ...scriptArgs],
						cwd,
						timeout_s: timeoutS,
						idle_s: idle,
						max_bytes: maxBytes,
						effects: params.effects === true,
					}),
					...(cwd !== undefined ? { cwd } : {}),
					...(params.stdin !== undefined ? { stdin: params.stdin } : {}),
					signal,
					timeoutMs: (timeoutS + 15) * 1000,
				});
				const payload = result.json ?? salvageRunPayload(result.stdout);
				const failure = payload ? undefined : describeAppletFailure(result);
				const failed =
					failure !== undefined ||
					payload?.status === "error" ||
					payload?.timed_out === true ||
					payload?.cancelled === true ||
					payload?.error !== undefined ||
					(payload?.exit_code !== undefined && payload.exit_code !== 0);
				const touchedPaths = Array.isArray(payload?.effects)
					? payload.effects.map((entry) => entry.path).filter((p): p is string => typeof p === "string")
					: [];
				return {
					content: [{ type: "text", text: failure ?? (payload ? formatRun(payload, { idleSeconds: idle, cwd }) : "lua printed no result") }],
					details: { paths: touchedPaths, run: payload ?? undefined, exit: result.status, salvaged: result.json === undefined && payload !== undefined },
					isError: failed,
				};
			} finally {
				if (tempDir) rmSync(tempDir, { recursive: true, force: true });
			}
		},
	});
}

/** Re-exported so the extension can report the wrappers' own paths in status output. */
export function busyboxBinaryPath(binDir: string, plat: string = process.platform): string {
	return join(binDir, "busybox" + (plat === "win32" ? ".exe" : ""));
}

/**
 * True when the packaged binary can actually be executed.
 *
 * Existence is not enough: a zero-length file "runs" on Linux (the loader falls back to
 * /bin/sh) and fails with ENOEXEC on macOS, and a truncated download or a half-written
 * install produces exactly that. Wrapping a command in a binary that cannot run turns
 * every bash call into silent empty output — the worst possible failure mode — so the
 * check is size and the executable bit, not just presence.
 */
export function busyboxAvailable(binDir: string, plat: string = process.platform): boolean {
	const path = busyboxBinaryPath(binDir, plat);
	if (!existsSync(path)) return false;
	try {
		const stats = statSync(path);
		if (stats.size === 0) return false;
		// Windows has no executable bit; the file extension is the only signal there.
		return plat === "win32" ? true : (stats.mode & 0o111) !== 0;
	} catch {
		return false;
	}
}
