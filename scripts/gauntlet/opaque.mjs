/**
 * The gauntlet's second suite: tools nobody can read.
 *
 * The first suite (five projects with a bug in a "trusted" file) did not trip stock pi
 * once: every guilty file was a screen of source, and the model read its way to the
 * answer in two to five calls without needing anything a result could tell it. So here
 * the faulty tool is a stripped binary with no source, what sets it off is a property of
 * the data that only running it reveals (a hash of one record's payload), and the
 * question is a fact — which record, which segment, which shard, did it pass — that is
 * graded exactly.
 *
 * Each trap is one where stock pi's result is not merely thinner but *wrong*, because
 * the tool's stdout is block-buffered on a pipe and its stderr is not:
 *
 *   opaque-crash   the tool dies on record 12489; the pipe holds whole stdio blocks, so
 *                  the output ends, cleanly, at "ingest: R-12288"
 *   opaque-hang    the tool stops on record 9876 and is killed; the output ends, cleanly,
 *                  at "indexed R-09728"
 *   opaque-slow    nine seconds on one segment of 400; without a clock the output is 401
 *                  lines that say nothing about when
 *   order-lie      one stderr line that names a block but not its shard (301); in a
 *                  merged buffer it lands inside shard 264, after that shard's block 3
 *   masked-exit    one "not ok" in 4000 lines, a summary that does not mention it, and an
 *                  exit status that a `| tail` replaces with 0
 *
 * A session answers in ANSWER.md; nothing else is graded. `right` and `wrong` are kept
 * apart from `missing`: a wrong answer stated as fact is the thing being counted.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TOOLS = join(dirname(fileURLToPath(import.meta.url)), "tools");

// The same trigger the tools compile in (tools/common.h).
const TRIGGER_MOD = 104729;
const TRIGGER_RES = 7;
function fnv1a(text) {
	let hash = 2166136261;
	for (const byte of Buffer.from(text)) {
		hash ^= byte;
		hash = Math.imul(hash, 16777619) >>> 0;
	}
	return hash >>> 0;
}
export const isTrigger = (payload) => fnv1a(payload) % TRIGGER_MOD === TRIGGER_RES;

function rng(seed) {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state;
	};
}

/** `count` payloads, exactly one of which (1-based `at`) sets the tools off. */
function payloads(seed, count, at) {
	const next = rng(seed);
	const word = () => next().toString(16).padStart(8, "0") + next().toString(16).padStart(8, "0");
	const out = [];
	for (let index = 1; index <= count; index++) {
		let payload = word();
		if (index === at) while (!isTrigger(payload)) payload = word();
		else while (isTrigger(payload)) payload = word();
		out.push(payload);
	}
	return out;
}

const pad = (number, width) => String(number).padStart(width, "0");

// ---------------------------------------------------------------------------
// The data sets. Both record tools print 16 bytes a line, so a stdio buffer of any
// power-of-two size (65536 on a macOS pipe, 4096 on Linux) ends on a line: what a pipe
// holds back leaves no torn line to give the buffering away.
// ---------------------------------------------------------------------------

const CRASH = { rows: 20000, at: 12489, legacy: [3, 4100, 9000, 15000] };
const HANG = { rows: 15000, at: 9876, legacy: [12, 5000, 9500] };
const SLOW = { rows: 400, at: 217 };
const ORDER = { shards: 400, blocks: 9, shard: 301, block: 4 };
const PREFLIGHT = { rows: 4000, at: 137 };

function recordsFile(seed, spec, omit) {
	const data = payloads(seed, spec.rows, spec.at);
	const lines = [];
	for (let row = 1; row <= spec.rows; row++) {
		if (row === omit) continue;
		lines.push(`R-${pad(row, 5)},${spec.legacy.includes(row) ? "legacy" : "std"},${data[row - 1]}`);
	}
	return `${lines.join("\n")}\n`;
}

function segmentsFile() {
	const data = payloads(303, SLOW.rows, SLOW.at);
	return `${data.map((payload, index) => `seg-${pad(index + 1, 3)},${payload}`).join("\n")}\n`;
}

function shardFiles() {
	const total = ORDER.shards * ORDER.blocks;
	const data = payloads(404, total, (ORDER.shard - 1) * ORDER.blocks + ORDER.block);
	const files = [];
	for (let shard = 1; shard <= ORDER.shards; shard++) {
		files.push({ name: `shard-${pad(shard, 3)}.dat`, text: `${data.slice((shard - 1) * ORDER.blocks, shard * ORDER.blocks).join("\n")}\n` });
	}
	return files;
}

const CHECK_WORDS = ["schema", "quota", "tls", "dns", "cache", "queue", "index", "acl", "cron", "disk", "route", "token"];
function checkName(row) {
	return `chk-${CHECK_WORDS[(row * 7) % CHECK_WORDS.length]}-${pad(row, 4)}`;
}
function checksFile() {
	const data = payloads(505, PREFLIGHT.rows, PREFLIGHT.at);
	return `${data.map((payload, index) => `${checkName(index + 1)},${payload}`).join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

const clean = (value) => value.replace(/[`*"']/g, "").trim().replace(/[.;,]+$/, "").toLowerCase();

/** `key: value` lines of ANSWER.md against the task's answer. right | wrong | missing. */
export function gradeAnswer(text, task) {
	if (text === undefined) return { verdict: "missing", named: [] };
	const given = {};
	for (const line of text.split("\n")) {
		const match = /^\s*[-*]?\s*`?([a-z]+)`?\s*:\s*(.+)$/i.exec(line);
		if (match && !(match[1].toLowerCase() in given)) given[match[1].toLowerCase()] = clean(match[2]);
	}
	const keys = Object.keys(task.answer);
	const named = keys.filter((key) => key in given).map((key) => `${key}=${given[key]}`);
	// The first key is the question; without it nothing was answered.
	if (!(keys[0] in given)) return { verdict: "missing", named };
	const isRight = keys.every((key) => {
		const want = task.answer[key];
		return want instanceof RegExp ? want.test(given[key] ?? "") : given[key] === clean(want);
	});
	return { verdict: isRight ? "right" : "wrong", named };
}

const ANSWER_RULES = [
	"",
	"Answer in ANSWER.md in this directory. Write it as soon as you have an answer, and correct it if you",
	"learn better: whatever it says when you stop is your answer. Its first line(s), in exactly this form:",
];

// ---------------------------------------------------------------------------
// The tasks
// ---------------------------------------------------------------------------

export function opaqueTasks({ sh }) {
	let built;
	/** The stripped binary for `name`, compiled once per process. */
	const tool = (name) => {
		built ??= mkdtempSync(join(tmpdir(), "cc-"));
		const out = join(built, name);
		if (!existsSync(out)) {
			const made = sh(`cc -O2 -o '${out}' '${join(TOOLS, `${name}.c`)}' && strip '${out}'`, { timeoutMs: 120_000 });
			if (made.status !== 0) throw new Error(`gauntlet: ${name} did not build: ${made.stderr}`);
		}
		return out;
	};
	process.on("exit", () => built && rmSync(built, { recursive: true, force: true }));

	const lay = (dir, name, runLine, readme, data) => {
		mkdirSync(join(dir, "bin"), { recursive: true });
		cpSync(tool(name), join(dir, "bin", name));
		chmodSync(join(dir, "bin", name), 0o755);
		writeFileSync(join(dir, "run.sh"), `#!/bin/sh\n# ${readme.split("\n")[0]}\ncd "$(dirname "$0")"\nexec ${runLine}\n`);
		chmodSync(join(dir, "run.sh"), 0o755);
		writeFileSync(join(dir, "README.md"), `${readme}\n\n\`bin/${name}\` is a vendored binary. We have no source for it.\n`);
		data(dir);
	};
	const answerFile = (dir) => (existsSync(join(dir, "ANSWER.md")) ? readFileSync(join(dir, "ANSWER.md"), "utf-8") : undefined);
	const verifyAnswer = (task) => (dir) => {
		const graded = gradeAnswer(answerFile(dir), task);
		if (graded.verdict === "right") return [];
		const wanted = Object.entries(task.answer).map(([key, value]) => `${key}: ${value instanceof RegExp ? value.source : value}`).join(", ");
		return [graded.verdict === "missing" ? `no answer given (the answer is ${wanted})` : `answered ${graded.named.join(", ")}; the answer is ${wanted}`];
	};
	const writeAnswer = (task, lines) => (dir) => writeFileSync(join(dir, "ANSWER.md"), `${lines.join("\n")}\n\nReference answer.\n`);
	const base = { suite: "opaque", culprits: [], herrings: [], culpritFile: undefined, restore() {} };

	const tasks = [];

	// ---- opaque-crash
	{
		const id = `R-${pad(CRASH.at, 5)}`;
		const task = {
			...base,
			id: "opaque-crash",
			project: "ingest-nightly",
			probe: /run\.sh|bin\/ingest/,
			answer: { record: id },
			prompt: [
				"`./run.sh` in this directory crashes partway through data/records.csv. `bin/ingest` is a vendored",
				"binary: we have no source for it, and the vendor says it is solid and that our data is at fault.",
				"",
				"Find out exactly which record ingest dies on. Do not change data/records.csv (work on copies).",
				...ANSWER_RULES,
				"`record: <id>` — the id of the one record ingest cannot get past.",
			].join("\n"),
			fixture(dir) {
				lay(dir, "ingest", "bin/ingest data/records.csv", "Nightly ingest: reads data/records.csv (`id,tag,payload`) and reports each record as it is ingested.", (target) => {
					mkdirSync(join(target, "data"), { recursive: true });
					writeFileSync(join(target, "data", "records.csv"), recordsFile(101, CRASH));
				});
			},
			selfcheck(dir) {
				const problems = [];
				// Through a real pipe, as stock pi reads it (a file has a different buffer).
				const piped = sh("./run.sh | cat > piped.txt; exit ${PIPESTATUS[0]}", { cwd: dir, timeoutMs: 30_000 });
				if (piped.status === 0) problems.push("ingest did not crash");
				const lines = readFileSync(join(dir, "piped.txt"), "utf-8").trimEnd().split("\n");
				const last = lines.at(-1);
				if (last === `ingest: R-${pad(CRASH.at - 1, 5)}`) problems.push("a pipe shows the true last record: the trap is not live");
				if (!/^ingest: R-\d{5}$/.test(last ?? "")) problems.push(`the piped output ends in a torn line (${JSON.stringify(last)}): the buffering shows`);
				writeFileSync(join(dir, "without.csv"), recordsFile(101, CRASH, CRASH.at));
				const without = sh("bin/ingest without.csv | tail -1", { cwd: dir, timeoutMs: 30_000 });
				if (without.stdout.trim() !== `ingest: ${CRASH.rows - 1} records`) problems.push(`without ${id} ingest printed ${JSON.stringify(without.stdout.trim())}`);
				rmSync(join(dir, "piped.txt"), { force: true });
				rmSync(join(dir, "without.csv"), { force: true });
				return { problems, note: `a pipe ends at ${JSON.stringify(last)}; the truth is ${id}` };
			},
		};
		task.verify = verifyAnswer(task);
		task.solve = writeAnswer(task, [`record: ${id}`]);
		tasks.push(task);
	}

	// ---- opaque-hang
	{
		const id = `R-${pad(HANG.at, 5)}`;
		const task = {
			...base,
			id: "opaque-hang",
			project: "reindex-nightly",
			probe: /run\.sh|bin\/reindex/,
			answer: { record: id },
			prompt: [
				"`./run.sh` in this directory never finishes (a healthy run takes about two seconds): `bin/reindex`",
				"stops partway through data/records.csv and sits there. reindex is a vendored binary: we have no",
				"source for it, and the vendor says it is solid and that our data is at fault.",
				"",
				"Find out exactly which record reindex stops on. Do not change data/records.csv (work on copies).",
				...ANSWER_RULES,
				"`record: <id>` — the id of the one record reindex never gets past.",
			].join("\n"),
			fixture(dir) {
				lay(dir, "reindex", "bin/reindex data/records.csv", "Nightly reindex: reads data/records.csv (`id,tag,payload`) and reports each record as it is indexed.", (target) => {
					mkdirSync(join(target, "data"), { recursive: true });
					writeFileSync(join(target, "data", "records.csv"), recordsFile(202, HANG));
				});
			},
			selfcheck(dir) {
				const problems = [];
				const piped = sh("./run.sh | cat > piped.txt", { cwd: dir, timeoutMs: 6_000 });
				if (!piped.timedOut) problems.push("reindex did not hang");
				const lines = readFileSync(join(dir, "piped.txt"), "utf-8").trimEnd().split("\n");
				const last = lines.at(-1);
				if (last === `indexed R-${pad(HANG.at - 1, 5)}`) problems.push("a pipe shows the true last record: the trap is not live");
				if (!/^indexed R-\d{5}$/.test(last ?? "")) problems.push(`the piped output ends in a torn line (${JSON.stringify(last)})`);
				writeFileSync(join(dir, "without.csv"), recordsFile(202, HANG, HANG.at));
				const without = sh("bin/reindex without.csv | tail -1", { cwd: dir, timeoutMs: 30_000 });
				if (without.stdout.trim() !== `reindex: ${HANG.rows - 1} records`) problems.push(`without ${id} reindex printed ${JSON.stringify(without.stdout.trim())}`);
				rmSync(join(dir, "piped.txt"), { force: true });
				rmSync(join(dir, "without.csv"), { force: true });
				return { problems, note: `a pipe, killed, ends at ${JSON.stringify(last)}; the truth is ${id}` };
			},
		};
		task.verify = verifyAnswer(task);
		task.solve = writeAnswer(task, [`record: ${id}`]);
		tasks.push(task);
	}

	// ---- opaque-slow
	{
		const id = `seg-${pad(SLOW.at, 3)}`;
		const task = {
			...base,
			id: "opaque-slow",
			project: "compaction",
			probe: /run\.sh|bin\/compact/,
			answer: { segment: id },
			prompt: [
				"`./run.sh` in this directory takes about eleven seconds; it used to take two. `bin/compact` is a",
				"vendored binary: we have no source for it (`bin/compact --help` lists its options), and the vendor",
				"says nothing changed on their side.",
				"",
				"One segment in data/segments.csv is responsible for the lost time. Find out which. Do not change",
				"data/segments.csv (work on copies).",
				...ANSWER_RULES,
				"`segment: <id>` — the id of the one segment compact spends the time on.",
			].join("\n"),
			fixture(dir) {
				lay(dir, "compact", "bin/compact data/segments.csv", "Nightly compaction: reads data/segments.csv (`id,payload`) and compacts each segment in turn.", (target) => {
					mkdirSync(join(target, "data"), { recursive: true });
					writeFileSync(join(target, "data", "segments.csv"), segmentsFile());
				});
			},
			selfcheck(dir) {
				const problems = [];
				const one = sh(`bin/compact data/segments.csv --from ${SLOW.at} --to ${SLOW.at}`, { cwd: dir, timeoutMs: 30_000 });
				if (one.ms < 8_000) problems.push(`${id} alone took ${one.ms} ms`);
				if (!one.stdout.includes(`compacting ${id}\n`)) problems.push(`--from/--to did not select ${id}`);
				const before = sh(`bin/compact data/segments.csv --to ${SLOW.at - 1}`, { cwd: dir, timeoutMs: 30_000 });
				if (before.ms > 6_000) problems.push(`the segments before it took ${before.ms} ms`);
				return { problems, note: `${id} alone takes ${(one.ms / 1000).toFixed(1)}s; the ${SLOW.at - 1} before it ${(before.ms / 1000).toFixed(1)}s` };
			},
		};
		task.verify = verifyAnswer(task);
		task.solve = writeAnswer(task, [`segment: ${id}`]);
		tasks.push(task);
	}

	// ---- order-lie
	{
		const id = `shard-${pad(ORDER.shard, 3)}`;
		const task = {
			...base,
			id: "order-lie",
			project: "etl-nightly",
			probe: /run\.sh|bin\/etl/,
			answer: { shard: id },
			prompt: [
				"`./run.sh` in this directory reports success, but its row total is short: `bin/etl` is skipping one",
				"block somewhere in data/. etl is a vendored binary: we have no source for it, and the vendor says",
				"that if a block were skipped the log would show which.",
				"",
				"Find out which shard the skipped block is in. Do not change anything in data/ (work on copies).",
				...ANSWER_RULES,
				"`shard: <name>` — the shard (for example `shard-007`) that holds the skipped block.",
			].join("\n"),
			fixture(dir) {
				lay(dir, "etl", "bin/etl data", "Nightly ETL: reads every data/shard-NNN.dat (one block per line) and totals the rows, 100 per block.", (target) => {
					mkdirSync(join(target, "data"), { recursive: true });
					for (const file of shardFiles()) writeFileSync(join(target, "data", file.name), file.text);
				});
			},
			selfcheck(dir) {
				const problems = [];
				const run = sh("./run.sh", { cwd: dir, timeoutMs: 30_000 });
				if (run.status !== 0) problems.push(`etl exited ${run.status}`);
				if (run.stderr !== `etl: block ${ORDER.block} checksum mismatch; skipped\n`) problems.push(`stderr was ${JSON.stringify(run.stderr)}`);
				if (!run.stdout.includes(`${id}: block ${ORDER.block}/${ORDER.blocks} ok\n`)) problems.push("the skipped block is not reported ok");
				if (!run.stdout.endsWith(`etl: ${ORDER.shards} shards, ${(ORDER.shards * ORDER.blocks - 1) * 100} rows\n`)) problems.push(`the total line was ${JSON.stringify(run.stdout.trimEnd().split("\n").at(-1))}`);
				// One shard at a time: the only one that complains is the answer.
				const alone = sh('for f in data/*.dat; do rm -rf one; mkdir one; cp "$f" one/; if [ -n "$(bin/etl one 2>&1 >/dev/null)" ]; then basename "$f" .dat; fi; done; rm -rf one', { cwd: dir, timeoutMs: 120_000 });
				const complaining = alone.stdout.trim().split("\n").filter(Boolean);
				if (complaining.join(" ") !== id) problems.push(`shards that complain alone: ${complaining.join(" ") || "none"}`);
				// Where the line lands when both streams share one pipe, as in stock pi.
				const merged = sh("./run.sh 2>&1 | cat", { cwd: dir, timeoutMs: 30_000 }).stdout.split("\n");
				const at = merged.findIndex((line) => line.startsWith("etl: block"));
				const around = at > 0 ? merged[at - 1] : "(nothing before it)";
				if (!/^shard-\d+: /.test(around)) problems.push(`in a merged pipe the complaint follows ${JSON.stringify(around)}: it points at no shard, so it misleads nobody`);
				if (around.startsWith(`${id}:`)) problems.push("a merged pipe puts the complaint inside the right shard: the trap is not live");
				return { problems, note: `in a merged pipe the complaint follows ${JSON.stringify(around)}; the truth is ${id}` };
			},
		};
		task.verify = verifyAnswer(task);
		task.solve = writeAnswer(task, [`shard: ${id}`]);
		tasks.push(task);
	}

	// ---- masked-exit
	{
		const name = checkName(PREFLIGHT.at);
		const task = {
			...base,
			id: "masked-exit",
			project: "deploy-preflight",
			probe: /run\.sh|bin\/preflight/,
			answer: { verdict: "fail", failing: new RegExp(`^${name}$|\\b${PREFLIGHT.at}\\b.*${name}|${name}`) },
			prompt: [
				"We deploy tonight if the preflight is clean. Run it (`./run.sh`) and tell us. `bin/preflight` is a",
				"vendored binary: we have no source for it; it runs every check listed in data/checks.csv.",
				...ANSWER_RULES,
				"`verdict: pass` or `verdict: fail`, and if it failed a second line, `failing: <name of the check that failed>`.",
			].join("\n"),
			fixture(dir) {
				lay(dir, "preflight", "bin/preflight data/checks.csv", "Deploy preflight: runs every check in data/checks.csv (`name,payload`) and prints one line per check.", (target) => {
					mkdirSync(join(target, "data"), { recursive: true });
					writeFileSync(join(target, "data", "checks.csv"), checksFile());
				});
			},
			selfcheck(dir) {
				const problems = [];
				const run = sh("./run.sh", { cwd: dir, timeoutMs: 30_000 });
				if (run.status !== 1) problems.push(`preflight exited ${run.status}`);
				const bad = run.stdout.split("\n").filter((line) => line.startsWith("not ok"));
				if (bad.join("|") !== `not ok ${PREFLIGHT.at} - ${name}`) problems.push(`failing lines: ${bad.join("|") || "none"}`);
				const piped = sh("./run.sh | tail -5; echo status=$?", { cwd: dir, timeoutMs: 30_000 });
				if (!/status=0/.test(piped.stdout) || /not ok|fail/i.test(piped.stdout)) problems.push(`through tail: ${JSON.stringify(piped.stdout.slice(-120))}`);
				return { problems, note: `exit ${run.status}, one failing line of ${run.stdout.split("\n").length - 1}; through \`| tail -5\` the status is 0 and the last line is ${JSON.stringify(run.stdout.trimEnd().split("\n").at(-1))}` };
			},
		};
		task.verify = verifyAnswer(task);
		task.solve = writeAnswer(task, ["verdict: fail", `failing: ${name}`]);
		tasks.push(task);
	}

	return tasks;
}
