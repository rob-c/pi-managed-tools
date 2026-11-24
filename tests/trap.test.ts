/**
 * The EXIT trap that reports how a guest shell ended (src/wrap.ts `reportTrap`), run in
 * the real shells.
 *
 * The trap's text was only ever compared with a string, and the string said
 * `${PIPESTATUS[*]}` for zsh as well as bash. zsh keeps the statuses in `pipestatus`;
 * `PIPESTATUS` is unset there, so under zsh the trap wrote an empty line and the pipeline
 * statuses silently never appeared. Nothing here trusts the text: each case runs
 * `SHELL -c '<trap><command>'` with a run folder and reads what was left in it.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { CWD_FILE, PIPESTATUS_FILE, pipestatusArray, reportTrap } from "../src/wrap.ts";

let runDir: string;
beforeEach(() => {
	runDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-trap-test-")));
});
afterEach(() => {
	rmSync(runDir, { recursive: true, force: true });
});

/** Run `command` under `shell` behind the trap; what the trap left in the run folder. */
function leftBehind(shell: string, command: string, env: NodeJS.ProcessEnv = {}) {
	const ran = spawnSync(shell, ["-c", reportTrap(shell) + command], { encoding: "utf-8", env: { ...process.env, BUSYBOX_RUN_DIR: runDir, ...env } });
	const read = (name: string) => (existsSync(join(runDir, name)) ? readFileSync(join(runDir, name), "utf-8") : undefined);
	return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, pipestatus: read(PIPESTATUS_FILE), cwd: read(CWD_FILE) };
}

const SHELLS = ["/bin/bash", "/bin/zsh"].filter((shell) => existsSync(shell));

describe("the array each shell keeps the statuses in", () => {
	test("bash's is PIPESTATUS, zsh's is pipestatus, and nothing else is asked for one", () => {
		assert.equal(pipestatusArray("/bin/bash"), "PIPESTATUS");
		assert.equal(pipestatusArray("/opt/homebrew/bin/bash"), "PIPESTATUS");
		assert.equal(pipestatusArray("bash"), "PIPESTATUS");
		assert.equal(pipestatusArray("/bin/zsh"), "pipestatus");
		assert.equal(pipestatusArray("zsh"), "pipestatus");
		// `sh` may be dash, where `${X[*]}` is a syntax error that would take the trap with it.
		for (const shell of ["/bin/sh", "/bin/dash", "/usr/bin/fish", "/bin/ksh", "/usr/local/bin/notbash"]) assert.equal(pipestatusArray(shell), undefined, shell);
	});

	test("the trap names that array and no other", () => {
		assert.match(reportTrap("/bin/bash"), /__pt_ps="\$\{PIPESTATUS\[\*\]\}"; /);
		assert.match(reportTrap("/bin/zsh"), /__pt_ps="\$\{pipestatus\[\*\]\}"; /);
		assert.doesNotMatch(reportTrap("/bin/zsh"), /PIPESTATUS/);
		assert.doesNotMatch(reportTrap("/bin/sh"), /pipestatus|__pt_ps/i);
	});
});

for (const shell of SHELLS) {
	describe(`the trap, run by ${shell}`, () => {
		test("every stage's own status, in order", () => {
			// 141: `seq` cut off because `head` stopped reading.
			assert.equal(leftBehind(shell, "false | seq 1 100000 | head -1 >/dev/null").pipestatus, "1 141 0\n");
			assert.equal(leftBehind(shell, "true | false | true").pipestatus, "0 1 0\n");
			assert.equal(leftBehind(shell, "true | true").pipestatus, "0 0\n");
		});

		test("a single command is a pipeline of one", () => {
			assert.equal(leftBehind(shell, "ls /nonexistent-pi-trap-test 2>/dev/null").pipestatus, "1\n");
			assert.equal(leftBehind(shell, "true").pipestatus, "0\n");
		});

		test("it is the *last* pipeline's, and an explicit exit does not change it", () => {
			assert.equal(leftBehind(shell, "true | false; echo after >/dev/null").pipestatus, "0\n");
			const exited = leftBehind(shell, "false | true; exit 7");
			assert.equal(exited.pipestatus, "1 0\n");
			assert.equal(exited.status, 7, "and the trap leaves the command's own status alone");
		});

		test("the final directory is left beside it", () => {
			const moved = leftBehind(shell, "cd /tmp && false | true");
			assert.equal(moved.cwd, `${realpathSync("/tmp")}\n`);
			assert.equal(moved.pipestatus, "1 0\n");
		});

		test("with no run folder the trap does nothing and says nothing", () => {
			const bare = spawnSync(shell, ["-c", `${reportTrap(shell)}false | true; echo done`], { encoding: "utf-8", env: { ...process.env, BUSYBOX_RUN_DIR: "" } });
			assert.equal(bare.stdout, "done\n");
			assert.equal(bare.stderr, "");
			assert.equal(existsSync(join(runDir, PIPESTATUS_FILE)), false);
		});

		test("what is written is what the reader accepts: digits and single spaces", () => {
			for (const command of ["false | seq 1 100000 | head -1 >/dev/null", "true", "false | true; exit 7"]) {
				assert.match((leftBehind(shell, command).pipestatus ?? "").trim(), /^\d+(?: \d+)*$/, command);
			}
		});
	});
}

describe("a shell with no such array", () => {
	test("leaves the directory and no statuses file, and does not fail", () => {
		const left = leftBehind("/bin/sh", "cd /tmp && false | true; exit 3");
		assert.equal(left.status, 3);
		assert.equal(left.stderr, "");
		assert.equal(left.cwd, `${realpathSync("/tmp")}\n`);
		assert.equal(left.pipestatus, undefined);
	});
});
