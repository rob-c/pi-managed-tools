/**
 * The skills are shipped documentation, so they drift silently. These tests tie
 * them to the registry: a tool added without a mention fails here, and a
 * description that breaks the Agent Skills limit fails here too.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { MANAGED_TOOLS, MANAGED_TOOL_IDS } from "../src/tools.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SHORT = "managed-tools";
const REFERENCE = "managed-tools-reference";
const LUA_SKILL = "busybox-lua";

function readSkill(name: string): { frontmatter: Record<string, string>; body: string } {
	const path = join(ROOT, "skills", name, "SKILL.md");
	assert.ok(existsSync(path), `missing ${path}`);
	const text = readFileSync(path, "utf-8");
	const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
	assert.ok(match, `${name}/SKILL.md has no frontmatter block`);
	const frontmatter: Record<string, string> = {};
	for (const line of (match[1] as string).split("\n")) {
		const field = line.match(/^([a-z-]+):\s*(.*)$/);
		if (!field) continue;
		frontmatter[field[1] as string] = (field[2] as string).replace(/^"|"$/g, "").trim();
	}
	return { frontmatter, body: match[2] as string };
}

describe("skills", () => {
	test("every skill is discoverable, named after its directory and within the limit", () => {
		const dirs = readdirSync(join(ROOT, "skills"), { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
		assert.deepEqual(dirs.sort(), [REFERENCE, "busybox-applets", LUA_SKILL, SHORT].sort());
		for (const name of dirs) {
			const { frontmatter } = readSkill(name);
			assert.equal(frontmatter.name, name);
			const description = frontmatter.description ?? "";
			assert.ok(description.length > 40, `${name} description is too vague to route on`);
			assert.ok(description.length <= 1024, `${name} description exceeds 1024 chars`);
		}
	});

	test("both tool skills are discoverable and named after their directory", () => {
		for (const name of [SHORT, REFERENCE]) {
			const { frontmatter } = readSkill(name);
			assert.equal(frontmatter.name, name);
		}
	});

	test("descriptions fit the Agent Skills limit and carry routing information", () => {
		for (const name of [SHORT, REFERENCE]) {
			const { frontmatter } = readSkill(name);
			const description = frontmatter.description ?? "";
			assert.ok(description.length > 40, `${name} description is too vague to route on`);
			assert.ok(description.length <= 1024, `${name} description exceeds 1024 chars`);
		}
		// The short skill is the always-advertised one, so it must point at the detail.
		assert.match(readSkill(SHORT).frontmatter.description ?? "", new RegExp(REFERENCE));
	});

	test("the always-on description leads with the packaged tools", () => {
		const description = readSkill(SHORT).frontmatter.description ?? "";
		assert.match(description, /prefer/i);
		// rtk is no longer installed by this package, so nothing may advertise it as ours.
		assert.ok(!description.includes("rtk"), "the always-on text must not advertise rtk");
		// The toolkit itself has to be named in the first sentence: that is the policy.
		const firstSentence = description.split(".")[0] ?? "";
		assert.match(firstSentence, /toolkit/i);
		assert.match(description, /first on PATH|ahead of/i);
	});

	test("both skills say how to judge a long run without losing the bytes", () => {
		// The reduction moved from a proxy that hid content to `brief`, which collapses
		// repeats and keeps the capture, so the skills must say which is which.
		for (const body of [readSkill(SHORT).body, readSkill(REFERENCE).body]) {
			assert.match(body, /brief/);
			assert.match(body, /timeline|timing/);
		}
	});

	test("nothing in the skills advertises rtk", () => {
		for (const name of [SHORT, REFERENCE, "busybox-applets", LUA_SKILL]) {
			const text = readFileSync(join(ROOT, "skills", name, "SKILL.md"), "utf-8");
			assert.ok(!/\brtk\b/.test(text), `${name} still mentions rtk`);
		}
	});

	test("the busybox-lua skill documents every built-in bb.* helper and matches the installed binary", () => {
		const { frontmatter, body } = readSkill(LUA_SKILL);
		assert.equal(frontmatter.name, LUA_SKILL);
		assert.match(frontmatter.description ?? "", /busybox lua/i);
		assert.match(readSkill(SHORT).frontmatter.description ?? "", new RegExp(LUA_SKILL));
		const expectedHelpers = [
			"sha256",
			"readfile",
			"writefile",
			"json_decode",
			"json_encode",
			"pcre_match",
			"pcre_gsub",
			"sqlite_query",
			"treesitter_sexp",
			"glob",
			"zstd_compress",
			"zstd_decompress",
		];
		for (const helper of expectedHelpers) {
			assert.ok(body.includes(`bb.${helper}`), `${LUA_SKILL} does not document bb.${helper}`);
		}
		// When the packaged busybox binary is on PATH, verify every live bb.* key is documented.
		let liveKeys: string | undefined;
		try {
			liveKeys = execFileSync(
				"busybox",
				["lua", "-e", "for k in pairs(bb) do print(k) end"],
				{ encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] },
			);
		} catch {
			liveKeys = undefined;
		}
		if (liveKeys !== undefined) {
			for (const key of liveKeys.trim().split("\n").filter(Boolean)) {
				assert.ok(body.includes(`bb.${key}`), `${LUA_SKILL} does not document live helper bb.${key}`);
			}
		}
	});

	test("the always-on skill names every managed tool", () => {
		const text = readFileSync(join(ROOT, "skills", SHORT, "SKILL.md"), "utf-8");
		for (const id of MANAGED_TOOL_IDS) {
			assert.ok(text.includes(id), `${SHORT} never mentions ${id}`);
		}
	});

	test("the reference documents every managed tool, with examples", () => {
		const { body } = readSkill(REFERENCE);
		for (const id of MANAGED_TOOL_IDS) {
			assert.ok(body.includes(`## ${id} `), `${REFERENCE} has no section for ${id}`);
		}
		// One runnable block per tool keeps the file honest rather than aspirational.
		const blocks = body.match(/```bash\n[\s\S]*?```/g) ?? [];
		assert.ok(
			blocks.length >= MANAGED_TOOL_IDS.length,
			`expected at least ${MANAGED_TOOL_IDS.length} example blocks, found ${blocks.length}`,
		);
	});

	test("the busybox skill documents all 311 applets with R/M/M* categories", () => {
		const path = join(ROOT, "skills", "busybox-applets", "SKILL.md");
		assert.ok(existsSync(path), "missing the busybox-applets skill");
		const text = readFileSync(path, "utf-8");
		const roster = `[ [[ add-shell arch ascii ash ast awk base32 base64 basename bc bench blkid bootchartd brief bunzip2 bzcat bzip2 cal cat cert chat chattr check checkpoint chgrp chmod chown chpst chroot chvt cksum clear cmp codec codestat column comm cp cpio crc32 csv cttyhack cut date dc dd deallocvt devmem df diff diffstat dirname dnsdomainname doctor dos2unix dotenv dpkg dpkg-deb du echo ed egrep env envdir envuidgid expand expr factor fakeidentd fallocate false fatattr fatlabel fbset fdformat fdisk fgconsole fgrep file files find flock fold free fswatch fsync ftpd ftpget ftpput fuser getopt getty grep groups gunzip gzip hd head hexdump hexedit hostid hostname http httpd hush hwclock id ifconfig index inetd install iostat ip ipcalc job join json kill killall killall5 less link ln log logger logname lpd lpq lpr ls lsattr lsblk lsof lspci lsscsi lsusb lua lzcat lzma lzop lzopcat makedevs man mark md5sum mesg microcom mim mkdir mkfifo mknod mkpasswd mktemp more mount mountpoint mpstat mv nc netstat nice nl nmeter nohup nologin nproc nslookup od outline paste patch patchapply patchcheck peek pgrep pidof ping ping6 pipe_progress pkill plan ports printenv printf procinfo ps pscan pstree pwd pwdx rdate readahead readlink realpath remove-shell renice replace reset resize resume rev rm rmdir route rpm rpm2cpio rtcwake run run-parts rx script scriptreplay search sed semver seq setconsole setkeycodes setsid setuidgid sh sha1sum sha256sum sha384sum sha3sum sha512sum shred shuf sleep snapshot softlimit sort split sqlite ssl_server start-stop-daemon stat strings stty sum svc svok swaplabel sync sysctl tac tail tar tcpsvd tee telnet telnetd test tftp tftpd time timeout toml top touch tr tree true truncate ts tsort tty ttysize udpsvd umount uname uncompress unexpand uniq unix2dos unlink unlzma unlzop unxz unzip unzstd uptime usleep uudecode uuencode uuidgen vi vmstat volname waitfor watch wc wget which whoami whois why writefile xargs xml xxd xz xzcat yaml yes zcat zip zstd zstdcat`.split(" ");
		assert.equal(roster.length, 311, "applet roster should list all 311 applets this build has");
		// Word-set membership, so `ls` inside `lsof` cannot satisfy the check.
		const words = new Set(text.match(/[A-Za-z0-9_.-]+/g) ?? []);
		for (const applet of roster) {
			if (applet === "[" || applet === "[[") continue;
			assert.ok(words.has(applet), `busybox-applets does not document ${applet}`);
		}
		assert.ok(text.includes("[ [["), "the bracket applets are not listed");
		for (const marker of ["**R**", "**M**", "**M★**", "busybox --install -s"]) {
			assert.ok(text.includes(marker), `busybox-applets is missing ${marker}`);
		}
		// All 64 `--caps` features of the upcoming release must be covered by the skills.
		const reference = readSkill(REFERENCE).body;
		const expectedFeatures = [
			"gnu-long-opts", "peek", "replace", "waitfor", "run", "log", "doctor", "json", "brief",
			"timeline", "pty", "brief-json", "error-ids", "stamp-ns", "idle-timeout", "idle-cpu",
			"log-query", "mark", "outline", "patchapply", "why", "check", "snapshot", "patchcheck",
			"bench", "column", "files", "checkpoint", "plan", "file", "search", "csv", "diffstat",
			"writefile", "zip", "http", "ports", "toml", "dotenv", "codec", "semver", "run-ready",
			"log-follow", "waitfor-https", "tree-flags", "lua", "sqlite", "zstd", "pcre2",
			"treesitter-outline", "ast", "index", "yaml", "cert", "tls-verify", "job", "run-ctl",
			"timeline-brief", "json-gron", "xml", "fswatch", "codestat", "procinfo", "tar-zstd",
		];
		for (const feature of expectedFeatures) {
			assert.ok(text.includes(feature) || reference.includes(feature), `no skill mentions feature ${feature}`);
		}
	});

	/**
	 * The roster above is a mirror of the build, and mirrors drift: it listed 279 names for a
	 * 286-applet build, and the skill's own prose said 279 too. When a packaged binary is here,
	 * ask it — `--list` for the names, `--caps` for the count and for the feature list the
	 * skills are supposed to cover, so a new applet cannot arrive undocumented.
	 */
	test("the roster, the count and the feature list match the installed build", () => {
		const ask = (args: string[]): string | undefined => {
			try {
				return execFileSync("busybox", args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
			} catch {
				return undefined;
			}
		};
		const list = ask(["--list"]);
		const capsRaw = ask(["--caps", "--format", "json"]);
		if (list === undefined || capsRaw === undefined) return; // no packaged binary on this machine
		const names = list.trim().split("\n");
		const caps = JSON.parse(capsRaw) as { count: number; features: string[] };
		assert.equal(caps.count, names.length, "the build's own --list and --caps disagree");
		const text = readFileSync(join(ROOT, "skills", "busybox-applets", "SKILL.md"), "utf-8");
		const words = new Set(text.match(/[A-Za-z0-9_.-]+/g) ?? []);
		for (const name of names) {
			if (name === "[" || name === "[[") continue;
			assert.ok(words.has(name), `busybox-applets does not document ${name}, which this build has`);
		}
		assert.ok(text.includes(`${caps.count} applets`), `busybox-applets must state ${caps.count} applets`);
		const reference = readSkill(REFERENCE).body;
		for (const feature of caps.features) {
			assert.ok(text.includes(feature) || reference.includes(feature), `no skill mentions the build feature ${feature}`);
		}
	});

	test("both skills list the same version banner", () => {
		const short = readFileSync(join(ROOT, "skills", SHORT, "SKILL.md"), "utf-8");
		const reference = readSkill(REFERENCE).body;
		const versions = (text: string) =>
			[...text.matchAll(/\b([a-z-]+) (\d+\.\d+\.\d+)/g)]
				.map((match) => `${match[1]}@${match[2]}`)
				.filter((entry) => MANAGED_TOOL_IDS.some((id) => entry.startsWith(`${id}@`)))
				.sort();
		assert.deepEqual(versions(short), versions(reference));
		assert.equal(versions(short).length, MANAGED_TOOL_IDS.length);
	});

	test("the mutation map covers every managed tool, read-only and mutating", () => {
		// A new tool must ship with a row saying what can change state; a wrong or
		// missing entry here is how an agent deletes something by accident.
		const body = readSkill(REFERENCE).body;
		const start = body.indexOf("## Read-only vs mutating");
		assert.ok(start >= 0, "the reference has no mutation map section");
		const section = body.slice(start, body.indexOf("\n## ", start + 10));
		for (const id of MANAGED_TOOL_IDS) {
			const label = MANAGED_TOOLS[id].binaryName;
			// The row is labelled with whichever name an agent would actually type.
			const row = section
				.split("\n")
				.find((line) => line.startsWith(`| ${id} |`) || line.startsWith(`| ${label} |`));
			assert.ok(row, `the mutation map has no row for ${id} (${label})`);
			const cells = (row as string).split("|").filter((cell) => cell.trim().length > 0);
			assert.equal(cells.length, 3, `${id} row must have tool, read-only and mutates cells`);
			assert.ok((cells[1] as string).trim().length > 3, `${id} row has no read-only statement`);
			assert.ok((cells[2] as string).trim().length > 3, `${id} row has no mutating statement`);
		}
	});

	test("the reference does not advertise a tool the registry does not manage", () => {
		const { body } = readSkill(REFERENCE);
		const sections = [...body.matchAll(/^## ([a-z-]+) /gm)].map((match) => match[1] as string);
		for (const section of sections) {
			assert.ok(
				MANAGED_TOOL_IDS.includes(section as never),
				`${REFERENCE} documents ${section}, which is not in MANAGED_TOOL_IDS`,
			);
		}
		assert.equal(sections.length, MANAGED_TOOL_IDS.length);
		// tree has no release assets, so it must stay out of both skills.
		assert.equal(/"tree"/.test(JSON.stringify(MANAGED_TOOLS)), false);
	});
});

describe("the brief guidance matches the build", () => {
	/**
	 * Both of these were wrong in the first draft of the docs and had to be checked against
	 * the binary: `-R` matches literal text (an anchored pattern silently finds nothing),
	 * and `-B 0` is a zero budget that prints only the marker, whatever the JSON hint says.
	 */
	test("no skill shows an anchored -R pattern or promises -B 0 as unlimited", () => {
		for (const name of [SHORT, REFERENCE, "busybox-applets"]) {
			const text = readFileSync(join(ROOT, "skills", name, "SKILL.md"), "utf-8");
			// Only *examples* are forbidden: the prose deliberately shows the wrong form as a
			// counter-example ("`-R '^FAILED'` matches nothing"), which is the lesson.
			for (const line of text.split("\n").filter((entry) => /^\s*brief\s/.test(entry))) {
				assert.ok(!/-R\s+['"]\^/.test(line), `${name} recommends an anchored -R: ${line.trim()}`);
			}
		}
		const reference = readFileSync(join(ROOT, "skills", REFERENCE, "SKILL.md"), "utf-8");
		assert.match(reference, /-B 0` shows \*\*nothing\*\*/, "the -B 0 behaviour must be stated");
		assert.match(reference, /literal, not a regex/, "the -R literal behaviour must be stated");
	});

	test("the always-on skill says how to pick a brief recipe", () => {
		const body = readSkill(SHORT).body;
		for (const flag of ["-s", "-t 10", "-o error", "-k", "-R FAILED", "truncated_by"]) {
			assert.ok(body.includes(flag), `the always-on skill never mentions ${flag}`);
		}
		// The marker is the only thing that says what a reduction dropped.
		assert.match(body, /merged=/);
	});
});

describe("applet invocations in the skills are runnable as written", () => {
	/**
	 * Only six agent-facing applets are linked into `<agent dir>/busybox-applets`; the rest
	 * need the `busybox ` prefix. An example without it fails with "command not found",
	 * which costs a turn and teaches the model the docs are wrong.
	 */
	const LINKED = new Set([
		"peek",
		"waitfor",
		"doctor",
		"brief",
		"why",
		"patchcheck",
		"semver",
		"codec",
		"codestat",
		"procinfo",
		"cert",
		"ports",
	]);
	const UNLINKED = [
		"replace",
		"writefile",
		"run",
		"log",
		"job",
		"json",
		"yaml",
		"toml",
		"dotenv",
		"xml",
		"lua",
		"sqlite",
		"http",
		"zip",
		"ast",
		"index",
		"fswatch",
		"snapshot",
		"bench",
		"check",
		"outline",
		"mark",
		"patchapply",
		"files",
		"search",
		"file",
		"csv",
		"column",
		"diffstat",
		"plan",
		"checkpoint",
	];

	test("only the linked applets appear as bare commands", async () => {
		const { CORE_APPLETS } = await import("../src/tools.ts");
		for (const name of LINKED) assert.ok(CORE_APPLETS.includes(name), `${name} should be linked`);
		for (const name of UNLINKED) assert.ok(!CORE_APPLETS.includes(name), `${name} must not be linked`);
	});

	test("the skills forbid 2>&1 and never demonstrate it", () => {
		// 2>&1 merges stderr into stdout inside the child, before the wrapper can tag a
		// line, so the err tag is lost and the timeline cannot say which stream a warning
		// came from. The skills must both teach this and never contradict it by example.
		const rule = /never \`2>&1\`|do not use \`2>&1\`/i;
		for (const name of [SHORT, REFERENCE]) {
			const text = readFileSync(join(ROOT, "skills", name, "SKILL.md"), "utf-8");
			assert.ok(rule.test(text), `${name} must tell the model not to use 2>&1`);
		}
		const alwaysOn = readFileSync(join(ROOT, "skills", SHORT, "SKILL.md"), "utf-8");
		assert.ok(/Never \`2>&1\`/.test(alwaysOn.split("\n---\n", 1)[0] ?? ""), "the always-on description must carry the rule");
		for (const name of [SHORT, REFERENCE, "busybox-applets", LUA_SKILL]) {
			const text = readFileSync(join(ROOT, "skills", name, "SKILL.md"), "utf-8");
			for (const block of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
				assert.ok(!/2>\s*&1|\|&/.test(block[1] as string), `${name} demonstrates a stream merge:\n${block[1]}`);
			}
		}
	});

	test("every fenced example of an unlinked applet starts with busybox", () => {
		// Fenced blocks are what a model copies verbatim. Prose and tables legitimately
		// mention `prek run` / `ruff check`, so the check is limited to code blocks.
		for (const name of [SHORT, REFERENCE, "busybox-applets", LUA_SKILL]) {
			const text = readFileSync(join(ROOT, "skills", name, "SKILL.md"), "utf-8");
			const blocks = [...text.matchAll(/```(?:bash|sh)\n([\s\S]*?)```/g)].map((match) => match[1] as string);
			for (const block of blocks) {
				for (const line of block.split("\n")) {
					const first = line.trim().split(/\s+/)[0] ?? "";
					if (!UNLINKED.includes(first)) continue;
					assert.fail(`${name} shows a bare \`${first}\` in an example: ${line.trim()}`);
				}
			}
		}
	});
});
