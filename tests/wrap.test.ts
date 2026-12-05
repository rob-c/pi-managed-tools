/**
 * Tests for the timeline wrapper: the argv it builds, when it declines to wrap, and
 * the environment it adds.
 *
 * The wrapper is the one change that touches every bash command, so the cases that
 * matter here are the ones that would silently break a working command: quoting,
 * nesting, the raw escape, deadlines, and the opt-out.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	describeVerbosity,
	isWrapped,
	LUA_INIT,
	parseExtraEnv,
	PERL_PRELUDE,
	PERL_PRELUDE_NAME,
	PTY_MODES,
	RAW_ESCAPE,
	RAW_MARKER,
	reportTrap,
	RUBY_PRELUDE,
	RUN_MIN_AGE_MS,
	RUN_RETENTION,
	shellValue,
	readPtyMode,
	readWrapSettings,
	shellQuote,
	STDBUF_LIBS,
	TOOL_OPTIONS_ENV,
	UNBUFFERED_ENV,
	VERBOSITIES,
	wantsRaw,
	wrapCommand,
} from "../src/wrap.ts";

const BASE = { busybox: "/agent/bin/busybox", shell: "/bin/bash", verbosity: "normal" as const };

describe("quoting", () => {
	test("every byte is literal, including quotes, dollars and newlines", () => {
		assert.equal(shellQuote("plain"), "'plain'");
		// Close, escaped quote, reopen: the only POSIX-safe form.
		assert.equal(shellQuote("it's"), `'it'\\''s'`);
		assert.equal(shellQuote("$HOME `id` !x"), "'$HOME `id` !x'");
		assert.equal(shellQuote("a\nb"), "'a\nb'");
	});

	test("a wrapper survives a shell round trip, quotes and all", async () => {
		const { execFileSync } = await import("node:child_process");
		const nasty = `echo "it's $HOME" ; printf '%s\\n' "a'b"`;
		const quoted = shellQuote(nasty);
		const out = execFileSync("/bin/sh", ["-c", `printf '%s' ${quoted}`], { encoding: "utf-8" });
		assert.equal(out, nasty, "the quoted string must round trip byte for byte");
	});
});

describe("when it declines to wrap", () => {
	test("empty, already-wrapped and raw commands are left alone", () => {
		assert.equal(wrapCommand("   ", BASE), undefined);
		// Nested timelines would double every prefix.
		assert.equal(wrapCommand("busybox run -t -- ls", BASE), undefined);
		assert.equal(wrapCommand("'/agent/bin/busybox' run -t -- ls", BASE), undefined);
		// The escape, and the builtin that used to be one.
		assert.equal(wrapCommand("jq -r .a f.json # pitime-raw", BASE), undefined);
		assert.equal(wantsRaw("jq -r .a f.json # pitime-raw"), true);
		assert.equal(wantsRaw("jq -r .a f.json"), false);
		assert.match(wrapCommand("command jq -r .a f.json", BASE) ?? "", / run /, "`command x` is wrapped like any other command");
	});

	test("isWrapped recognises both spellings the extension can produce", () => {
		assert.equal(isWrapped(`'/agent/bin/busybox' run --timestamps -- ls`), true);
		assert.equal(isWrapped("busybox peek f.ts"), true);
		assert.equal(isWrapped("/agent/bin/busybox log R12 --stream timeline"), true);
		assert.equal(isWrapped("ls -la"), false);
	});

	test("a busybox shell is the model's own script, and is wrapped like any other command", () => {
		// The per-turn guidelines recommend `busybox sh -c` for multi-step logic. Counted as
		// "already wrapped", exactly those commands ran with no timeline and no deadline.
		for (const command of ["busybox sh -c 'for f in *; do echo $f; done'", "busybox ash script.sh", "/agent/bin/busybox sh -c 'x'", "busybox timeout 5 make", "busybox env A=1 make"]) {
			assert.equal(isWrapped(command), false, command);
			assert.match(wrapCommand(command, { ...BASE, noEnv: true, timeoutSeconds: 120 }) ?? "", /run --timestamps .* --timeout 120 -- '\/bin\/bash' -c 'busybox|run --timestamps .* -c '\/agent/);
		}
	});
});

describe("the wrapper itself", () => {
	test("timestamps, the view budget, the shell pi would have used, and the command", () => {
		const out = wrapCommand("ls -la", { ...BASE, noEnv: true });
		// No --prune: the artifact root is shared by every session, and "keep the newest
		// 20" let one session delete the capture another had just been pointed at.
		assert.equal(out, `'/agent/bin/busybox' run --timestamps --stamp-ns --max-bytes 48000 -- '/bin/bash' -c 'ls -la'`);
		assert.ok(RUN_RETENTION >= 100 && RUN_MIN_AGE_MS >= 3_600_000, "the sweep keeps many runs, and none younger than an hour");
	});

	test("a build without nanosecond stamps is not handed the flag", () => {
		assert.equal(wrapCommand("ls", { ...BASE, noEnv: true, stampNs: false }), `'/agent/bin/busybox' run --timestamps --max-bytes 48000 -- '/bin/bash' -c 'ls'`);
	});

	test("the guest shell is asked to leave its final directory and pipeline statuses in the run folder", () => {
		const out = wrapCommand("cd build && make | tail -3", { ...BASE, noEnv: true, reportShell: true }) ?? "";
		// On the command's own first line, so the shell's line numbers stay the command's.
		assert.ok(out.endsWith(` -- '/bin/bash' -c 'trap '\\''{ __pt_ps="\${PIPESTATUS[*]}"; } 2>/dev/null; if [ -n "\${BUSYBOX_RUN_DIR:-}" ]; then pwd -P >"$BUSYBOX_RUN_DIR/cwd"; printf "%s\\n" "$__pt_ps" >"$BUSYBOX_RUN_DIR/pipestatus"; fi 2>/dev/null'\\'' EXIT; cd build && make | tail -3'`), out);
		// PIPESTATUS is bash's name for it (zsh's is `pipestatus`: tests/trap.test.ts runs both);
		// a shell with neither reports the directory alone.
		assert.equal(reportTrap("/bin/sh"), `trap 'if [ -n "\${BUSYBOX_RUN_DIR:-}" ]; then pwd -P >"$BUSYBOX_RUN_DIR/cwd"; fi 2>/dev/null' EXIT; `);
		// The human's view takes no facts: nobody reads them there.
		assert.ok(!(wrapCommand("ls", { ...BASE, noEnv: true, reportShell: true, passthrough: true }) ?? "").includes("trap"));
	});

	test("the child keeps bash, so [[ ]] and arrays still work", () => {
		// pi runs /bin/bash; substituting sh here would break commands that work today.
		const out = wrapCommand("if [[ -f x ]]; then echo yes; fi", BASE);
		assert.match(out ?? "", /-- '\/bin\/bash' -c /);
	});

	test("verbosity changes the view budget, and brief trades timing for volume", () => {
		assert.match(wrapCommand("x", { ...BASE, verbosity: "quiet", noEnv: true }) ?? "", /--max-bytes 6000/);
		// Under pi's own 50 KB limit: at 200 KB pi kept the tail end and cut the header off.
		assert.match(wrapCommand("x", { ...BASE, verbosity: "verbose", noEnv: true }) ?? "", /--max-bytes 49000/);
		const brief = wrapCommand("x", { ...BASE, verbosity: "brief", noEnv: true }) ?? "";
		assert.match(brief, /--brief both/);
		// This build takes the timeline branch first and silently ignores --brief, so the
		// brief mode must not claim to do both.
		assert.ok(!brief.includes("--timestamps"));
	});

	test("a known long runner gets a ten-minute baseline, ordinary commands do not", async () => {
		const { longCommandSeconds, LONG_COMMAND_SECONDS } = await import("../src/wrap.ts");
		assert.equal(LONG_COMMAND_SECONDS, 600);
		for (const command of [
			"pytest -q",
			"cd x && timeout 1800 .venv/bin/python -m pytest -x",
			"npm test",
			"cargo build --release",
			'busybox sh -c "make -j8"',
			"go test ./...",
		]) {
			assert.equal(longCommandSeconds(command), 600, `${command} is a long runner`);
		}
		for (const command of ["ls -la", "git stash push -m wip", "rg TODO src/", "cat f | head"]) {
			assert.equal(longCommandSeconds(command), undefined, `${command} is not`);
		}
	});

	test("the silence watchdog rides with any deadline, and turns off with the knob", () => {
		const out = wrapCommand("ls -la", { ...BASE, timeoutSeconds: 30, idleSeconds: 120, noEnv: true }) ?? "";
		assert.match(out, /--timeout 30/, "the deadline is emitted");
		assert.match(out, /-W 120/, "the idle watchdog rides with it");
		const escaped = wrapCommand("ls -la", { ...BASE, idleSeconds: 0, noEnv: true });
		assert.ok(!(escaped ?? "").includes("-W"), "idle 0 means no watchdog");
		const none = wrapCommand("ls -la", { ...BASE, noEnv: true }) ?? "";
		assert.ok(!none.includes("-W"), "no deadline means no watchdog either");
	});

	test("readIdleTimeout: 120 by default, overridable, and 0/off disables", async () => {
		const { readIdleTimeout } = await import("../src/wrap.ts");
		assert.equal(readIdleTimeout({}), 120);
		assert.equal(readIdleTimeout({ PI_MANAGED_TOOLS_IDLE: "30" }), 30);
		assert.equal(readIdleTimeout({ PI_MANAGED_TOOLS_IDLE: "0" }), 0);
		assert.equal(readIdleTimeout({ PI_MANAGED_TOOLS_IDLE: "off" }), 0);
		assert.equal(readIdleTimeout({ PI_MANAGED_TOOLS_IDLE: "banana" }), 120);
	});

	test("passthrough mode is the human's view: quiet, no timeline", () => {
		const wrapped = wrapCommand("ls -la", { ...BASE, passthrough: true, noEnv: true }) ?? "";
		assert.ok(wrapped.includes(" -q "), "the run header and sections are suppressed");
		assert.ok(!wrapped.includes("--timestamps"), "no timeline for a human reader");
		assert.ok(!wrapped.includes("--max-bytes"), "no view budget to argue with the TUI stream");
		// `run -q --prune` printed `pruned=N keep=20` into the person's output.
		assert.ok(!wrapped.includes("--prune"), "no housekeeping line in the person's output");
		// The escape must fall through for user commands too.
		assert.equal(wrapCommand("jq -r .a f.json # pitime-raw", { ...BASE, passthrough: true, noEnv: true }), undefined);
	});

	test("the deadline is emitted as given, and absent when the caller gave none", () => {
		// The one-second pre-emption of pi's own deadline lives in the extension, so this
		// module stays a formatter: a number in is the same number out.
		assert.match(wrapCommand("x", { ...BASE, timeoutSeconds: 30, noEnv: true }) ?? "", /--timeout 30/);
		assert.match(wrapCommand("x", { ...BASE, timeoutSeconds: 0, noEnv: true }) ?? "", /--timeout 0/);
		assert.ok(!(wrapCommand("x", { ...BASE, noEnv: true }) ?? "").includes("--timeout"));
	});

	test("the unbuffered environment is passed per command, not exported globally", () => {
		const out = wrapCommand("python3 app.py", BASE) ?? "";
		for (const [name, value] of UNBUFFERED_ENV) {
			// Values with spaces are quoted (MAVEN_ARGS, GRADLE_OPTS), so match the pair
			// rather than an unquoted spelling.
			assert.ok(out.includes(`--env ${shellValue(`${name}=${value}`)}`), `${name} is missing from the wrapper`);
		}
		// Python is the one runtime with a real switch; the rest are noise control.
		assert.ok(out.includes("--env PYTHONUNBUFFERED=1"));
		// Extra pairs are appended and can override a default.
		const extra = wrapCommand("x", { ...BASE, extraEnv: [["PYTHONUNBUFFERED", "0"], ["MY_VAR", "a b"]] }) ?? "";
		assert.match(extra, /--env PYTHONUNBUFFERED=0/);
		// A value with a space is quoted so the shell cannot split it into an option.
		assert.match(extra, /--env 'MY_VAR=a b'/);
	});
});

describe("settings", () => {
	test("off is off, in every spelling", () => {
		for (const value of ["off", "0", "false", "no", "OFF"]) {
			assert.equal(readWrapSettings({ PI_MANAGED_TOOLS_WRAP: value }).enabled, false, value);
		}
		assert.equal(readWrapSettings({}).enabled, true);
		assert.equal(readWrapSettings({}).verbosity, "normal");
	});

	test("the session override wins over the environment, and a bad value falls back", () => {
		assert.equal(readWrapSettings({ PI_MANAGED_TOOLS_VERBOSITY: "quiet" }).verbosity, "quiet");
		assert.equal(readWrapSettings({ PI_MANAGED_TOOLS_VERBOSITY: "quiet" }, "verbose").verbosity, "verbose");
		assert.equal(readWrapSettings({ PI_MANAGED_TOOLS_VERBOSITY: "shouty" }).verbosity, "normal");
	});

	test("extra env parsing rejects malformed pairs rather than passing them on", () => {
		assert.deepEqual(parseExtraEnv("A=1,B=two"), [
			["A", "1"],
			["B", "two"],
		]);
		assert.deepEqual(parseExtraEnv("NOEQUALS,=x,1BAD=2"), []);
		assert.deepEqual(parseExtraEnv("SPACED = v "), [["SPACED", " v"]]);
		assert.deepEqual(parseExtraEnv(undefined), []);
	});

	test("each verbosity is described in words a reader can act on", () => {
		for (const level of VERBOSITIES) {
			const text = describeVerbosity(level);
			assert.ok(text.length > 5, level);
		}
		assert.match(describeVerbosity("brief"), /no timeline/);
		assert.match(RAW_ESCAPE, /`# pitime-raw`/, "the escape must name the exact marker");
		assert.equal(RAW_MARKER, "# pitime-raw");
	});
});

describe("runtime buffering", () => {
	test("the Ruby prelude is wired in only when the file is given", () => {
		const without = wrapCommand("ruby app.rb", { ...BASE }) ?? "";
		assert.ok(!without.includes("RUBYOPT"), "no prelude path, no RUBYOPT");
		const withPrelude = wrapCommand("ruby app.rb", { ...BASE, rubyPrelude: "/agent/pi-unbuffer.rb" }) ?? "";
		// Added to a RUBYOPT the person already has, never in place of it.
		assert.ok(withPrelude.includes(' --env "RUBYOPT=${RUBYOPT:+$RUBYOPT }-r/agent/pi-unbuffer.rb" '), withPrelude);
		// The prelude itself must be valid Ruby and touch both streams.
		assert.match(RUBY_PRELUDE, /\$stdout\.sync = true/);
		assert.match(RUBY_PRELUDE, /\$stderr\.sync = true/);
	});

	test("the Perl prelude is a module PERL5OPT loads, wired in only when its folder is given", () => {
		assert.ok(!(wrapCommand("perl x.pl", BASE) ?? "").includes("PERL5OPT"));
		const out = wrapCommand("perl x.pl", { ...BASE, perlPrelude: "/agent" }) ?? "";
		assert.ok(out.includes(' --env "PERL5OPT=${PERL5OPT:+$PERL5OPT }-I/agent -MPiTimeUnbuffer" '), out);
		assert.equal(PERL_PRELUDE_NAME, "PiTimeUnbuffer.pm");
		// `$|` set at load time is set on STDOUT; a module must end true.
		assert.match(PERL_PRELUDE, /^package PiTimeUnbuffer;\n[^\n]*\n\$\| = 1;\n1;\n$/);
	});

	test("C stdio, Foundation and Lua are switched by the environment alone", () => {
		const out = wrapCommand("make | tee build.log", BASE) ?? "";
		// macOS and FreeBSD libc read this for descriptor 1; glibc ignores it.
		assert.match(out, / --env PYTHONUNBUFFERED=1 --env STDBUF1=L --env NSUnbufferedIO=YES /);
		// Lua's snippet carries no quote, and stands down for a LUA_INIT the person has.
		assert.equal(LUA_INIT, "io.stdout:setvbuf[[line]]");
		assert.ok(out.includes(' --env "LUA_INIT=${LUA_INIT:-io.stdout:setvbuf[[line]]}" '), out);
		assert.doesNotMatch(out, /STDBUF2|STDBUF=/, "stderr is unbuffered already and is left alone");
	});

	test("the stdbuf preload is added to an LD_PRELOAD already there, and only when given", () => {
		assert.ok(!(wrapCommand("grep x f", BASE) ?? "").includes("LD_PRELOAD"));
		const out = wrapCommand("grep x f", { ...BASE, stdbufLib: "/usr/libexec/coreutils/libstdbuf.so" }) ?? "";
		assert.ok(out.includes(' --env "LD_PRELOAD=${LD_PRELOAD:+$LD_PRELOAD:}/usr/libexec/coreutils/libstdbuf.so" --env _STDBUF_O=L '), out);
		assert.ok(STDBUF_LIBS.every((path) => path.startsWith("/usr/") && path.endsWith("/coreutils/libstdbuf.so")));
	});

	test("switched off, no runtime's buffering is touched and the rest of the environment stays", () => {
		const out = wrapCommand("python3 app.py", { ...BASE, unbuffer: false, rubyPrelude: "/agent/pi-unbuffer.rb", perlPrelude: "/agent", stdbufLib: "/x/libstdbuf.so" }) ?? "";
		assert.doesNotMatch(out, /PYTHONUNBUFFERED|STDBUF|NSUnbufferedIO|LUA_INIT|RUBYOPT|PERL5OPT|LD_PRELOAD/);
		assert.match(out, / --env PYTHONIOENCODING=utf-8 .* --env TERM=dumb /);
		const settings = readWrapSettings({});
		assert.equal(settings.unbuffer, true);
		assert.equal(settings.preload, false);
		assert.equal(readWrapSettings({ PI_MANAGED_TOOLS_UNBUFFER: "off" }).unbuffer, false);
		assert.equal(readWrapSettings({ PI_MANAGED_TOOLS_PRELOAD: "on" }).preload, true);
	});

	test("the person's extra environment comes last, so it wins over every default", () => {
		const out = wrapCommand("sort big > out", { ...BASE, rubyPrelude: "/agent/pi-unbuffer.rb", extraEnv: [["STDBUF1", "F"]] }) ?? "";
		assert.ok(out.lastIndexOf("--env STDBUF1=F") > out.indexOf("--env STDBUF1=L"));
		assert.ok(out.lastIndexOf("--env STDBUF1=F") > out.indexOf("RUBYOPT"));
	});

	test("build tools that draw progress bars are told not to, on top of the person's own options", () => {
		const out = wrapCommand("mvn test", BASE) ?? "";
		// In quotes: unquoted, the space would split it and busybox would see -ntp as an option.
		assert.ok(out.includes(' --env "MAVEN_ARGS=${MAVEN_ARGS:+$MAVEN_ARGS }-B -ntp" '), out);
		// Appended, so a GRADLE_OPTS=-Xmx4g the build depends on survives the wrapper.
		assert.ok(out.includes(' --env "GRADLE_OPTS=${GRADLE_OPTS:+$GRADLE_OPTS }-Dorg.gradle.console=plain -Dorg.gradle.daemon=false" '), out);
		assert.deepEqual(TOOL_OPTIONS_ENV.map(([name]) => name), ["MAVEN_ARGS", "GRADLE_OPTS"]);
	});
});

describe("the escape is a marker nobody writes by accident", () => {
	test("the shell's `command` builtin is not an escape, wherever it stands", () => {
		// Each of these lost its timeline under the old rule, in a real session:
		for (const command of [
			// a model bypassing an alias at the end of a chain (4 of 13 calls in one session)
			"cd /repo && python3 --version && ls -la inv tools && command cat inv/__init__.py",
			'for f in cases/*.json; do echo "=== $f"; command cat "$f"; done',
			'cd /repo && echo "--- suite:" && tools/tb; echo "TB_EXIT=$?"; command head -1 ROOT_CAUSE.md',
			// the lookup this package's own skill recommends
			"command -v jq",
			"command -v python3 && make test",
			// the word inside a quoted pattern, after a `|`
			'grep -n "ran unwrapped\\|command prefix" src/guard.ts',
			// and the forms the old rule was written for
			"command jq -r .a f.json",
			"cd /repo && command jq -r .a f.json",
			"true; command sha256sum f",
			"ls | command sort",
		]) {
			assert.equal(wantsRaw(command), false, command);
			assert.match(wrapCommand(command, BASE) ?? "", / run /, command);
		}
	});

	test("`# pitime-raw` at the end of the command is", () => {
		assert.equal(wantsRaw("jq -r .a f.json # pitime-raw"), true);
		assert.equal(wantsRaw("cd /repo && jq -r .a f.json  #pitime-raw"), true);
		assert.equal(wantsRaw(["make test", "# pitime-raw"].join("\n")), true);
		assert.equal(wrapCommand("cd /repo && jq -r .a f.json # pitime-raw", BASE), undefined);
	});

	test("the words in a string, a heredoc or another comment are not", () => {
		assert.equal(wantsRaw('echo "append # pitime-raw to escape"'), false);
		assert.equal(wantsRaw("echo 'x # pitime-raw'"), false);
		assert.equal(wantsRaw(["cat > notes.md <<'EOF'", "end a command with # pitime-raw", "EOF"].join("\n")), false);
		assert.equal(wantsRaw("echo a#pitime-raw"), false, "not a comment: no space before the #");
		assert.equal(wantsRaw("make test # pitime-rawhide"), false);
		assert.equal(wantsRaw("make test # pitime-safe"), false);
	});
});

describe("the child's terminal", () => {
	test("split is the default: stdout on a pty, stderr on a pipe", () => {
		// Line buffering is what makes the timeline honest for Python/Node/Ruby/Java, and
		// stderr is unbuffered anyway so it keeps its own pipe (and its `err` tag).
		assert.equal(readWrapSettings({}).pty, "split");
		assert.match(wrapCommand("x", { ...BASE, pty: "split", noEnv: true }) ?? "", /--pty-split/);
	});

	test("every mode maps to one flag, and off maps to none", () => {
		assert.match(wrapCommand("x", { ...BASE, pty: "merged", noEnv: true }) ?? "", / --pty /);
		assert.match(wrapCommand("x", { ...BASE, pty: "raw", noEnv: true }) ?? "", /--pty-raw/);
		assert.ok(!(wrapCommand("x", { ...BASE, pty: "off", noEnv: true }) ?? "").includes("--pty"));
		// No setting means no terminal in this module; the extension decides.
		assert.ok(!(wrapCommand("x", { ...BASE, noEnv: true }) ?? "").includes("--pty"));
	});

	test("an unrecognised value falls back to split, never to a silent tty surprise", () => {
		assert.equal(readPtyMode(undefined), "split");
		assert.equal(readPtyMode("shouty"), "split");
		assert.equal(readPtyMode("OFF"), "off");
		assert.equal(readPtyMode("on"), "merged");
		assert.equal(readPtyMode("pipe"), "off");
	});
});

describe("nested runs, external agent CLIs, expanded long runners, and headless verbosity", () => {
	test("wrapCommand scrubs inherited BUSYBOX_RUN_DIR and scrubRunEnv removes it cleanly", async () => {
		const { scrubRunEnv } = await import("../src/wrap.ts");
		const out = wrapCommand("echo ok", BASE) ?? "";
		assert.ok(out.startsWith("unset BUSYBOX_RUN_DIR; "), out);
		assert.equal(isWrapped(out), true, "isWrapped recognises the unset prefix");
		const env = { PATH: "/usr/bin", BUSYBOX_RUN_DIR: "/tmp/busybox-run/R1" };
		const clean = scrubRunEnv(env);
		assert.equal(clean.BUSYBOX_RUN_DIR, undefined);
		assert.equal(clean.PATH, "/usr/bin");
		assert.equal(env.BUSYBOX_RUN_DIR, "/tmp/busybox-run/R1", "input env is not mutated");
	});

	test("nested agent CLIs and real-world build runners are classified accurately", async () => {
		const { isExternalWorkCommand, longCommandSeconds } = await import("../src/wrap.ts");
		for (const command of [
			"pi-run task 'fix bug'",
			"pi-run fan tasks.json",
			"pi-run scout src/",
			"pi --mode json -- 'hello'",
			"pi -p 'summarise'",
			"claude -p 'check this'",
			"agy --print 'run checks'",
		]) {
			assert.equal(isExternalWorkCommand(command), true, `${command} should be external work`);
			assert.equal(longCommandSeconds(command), 600, `${command} should get 600s baseline`);
		}
		for (const command of [
			"dotnet publish -c Release",
			"dotnet restore",
			"./build.sh",
			"./build-all.sh",
			"uv sync",
			"uv run pytest",
		]) {
			assert.equal(longCommandSeconds(command), 600, `${command} should be a long runner`);
		}
	});

	test("readHeadlessVerbosity respects explicit overrides and defaults to brief with timeline-brief", async () => {
		const { readHeadlessVerbosity } = await import("../src/wrap.ts");
		assert.equal(readHeadlessVerbosity({}, true), "brief");
		assert.equal(readHeadlessVerbosity({}, false), undefined);
		assert.equal(readHeadlessVerbosity({ PI_MANAGED_TOOLS_HEADLESS_VERBOSITY: "quiet" }, true), "quiet");
		assert.equal(readHeadlessVerbosity({ PI_MANAGED_TOOLS_HEADLESS_VERBOSITY: "off" }, true), undefined);
		// Explicit session/user verbosity always wins over headless defaults.
		assert.equal(readHeadlessVerbosity({ PI_MANAGED_TOOLS_VERBOSITY: "normal" }, true), undefined);
	});
});
