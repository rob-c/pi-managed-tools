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
	parseExtraEnv,
	PTY_MODES,
	RAW_ESCAPE,
	RUBY_PRELUDE,
	RUN_RETENTION,
	shellValue,
	readPtyMode,
	readWrapSettings,
	shellQuote,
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
		// The escape for byte-exact output.
		assert.equal(wrapCommand("command jq -r .a f.json", BASE), undefined);
		assert.equal(wantsRaw("command jq -r .a f.json"), true);
		assert.equal(wantsRaw("jq -r .a f.json"), false);
	});

	test("isWrapped recognises both spellings the extension can produce", () => {
		assert.equal(isWrapped(`'/agent/bin/busybox' run --timestamps -- ls`), true);
		assert.equal(isWrapped("busybox peek f.ts"), true);
		assert.equal(isWrapped("ls -la"), false);
	});
});

describe("the wrapper itself", () => {
	test("timestamps, the view budget, the shell pi would have used, and the command", () => {
		const out = wrapCommand("ls -la", { ...BASE, noEnv: true });
		// --prune bounds the run directories every bash call would otherwise leave behind.
		assert.equal(out, `'/agent/bin/busybox' run --timestamps --stamp-ns --max-bytes 48000 --prune ${RUN_RETENTION} -- '/bin/bash' -c 'ls -la'`);
	});

	test("the child keeps bash, so [[ ]] and arrays still work", () => {
		// pi runs /bin/bash; substituting sh here would break commands that work today.
		const out = wrapCommand("if [[ -f x ]]; then echo yes; fi", BASE);
		assert.match(out ?? "", /-- '\/bin\/bash' -c /);
	});

	test("verbosity changes the view budget, and brief trades timing for volume", () => {
		assert.match(wrapCommand("x", { ...BASE, verbosity: "quiet", noEnv: true }) ?? "", /--max-bytes 6000/);
		assert.match(wrapCommand("x", { ...BASE, verbosity: "verbose", noEnv: true }) ?? "", /--max-bytes 200000/);
		const brief = wrapCommand("x", { ...BASE, verbosity: "brief", noEnv: true }) ?? "";
		assert.match(brief, /--brief both/);
		// This build takes the timeline branch first and silently ignores --brief, so the
		// brief mode must not claim to do both.
		assert.ok(!brief.includes("--timestamps"));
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

	test("passthrough mode is the human's view: quiet, no timeline, still pruned", () => {
		const wrapped = wrapCommand("ls -la", { ...BASE, passthrough: true, noEnv: true }) ?? "";
		assert.ok(wrapped.includes(" -q "), "the run header and sections are suppressed");
		assert.ok(!wrapped.includes("--timestamps"), "no timeline for a human reader");
		assert.ok(!wrapped.includes("--max-bytes"), "no view budget to argue with the TUI stream");
		assert.ok(wrapped.includes("--prune"), "the capture is still kept for busybox log");
		// The `command` escape must fall through for user commands too.
		assert.equal(wrapCommand("command jq -r .a f.json", { ...BASE, passthrough: true, noEnv: true }), undefined);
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
		assert.match(RAW_ESCAPE, /`command `/, "the escape must name the exact prefix");
	});
});

describe("runtime buffering", () => {
	test("the Ruby prelude is wired in only when the file is given", () => {
		const without = wrapCommand("ruby app.rb", { ...BASE }) ?? "";
		assert.ok(!without.includes("RUBYOPT"), "no prelude path, no RUBYOPT");
		const withPrelude = wrapCommand("ruby app.rb", { ...BASE, rubyPrelude: "/agent/pi-unbuffer.rb" }) ?? "";
		assert.match(withPrelude, /--env RUBYOPT=-r\/agent\/pi-unbuffer\.rb/);
		// The prelude itself must be valid Ruby and touch both streams.
		assert.match(RUBY_PRELUDE, /\$stdout\.sync = true/);
		assert.match(RUBY_PRELUDE, /\$stderr\.sync = true/);
	});

	test("build tools that draw progress bars are told not to", () => {
		const out = wrapCommand("mvn test", BASE) ?? "";
		// A value with a space must be quoted: unquoted, busybox would see -ntp as an option.
		assert.match(out, /--env 'MAVEN_ARGS=-B -ntp'/);
		assert.match(out, /--env 'GRADLE_OPTS=-Dorg\.gradle\.console=plain/);
	});
});

describe("the escape works where commands actually start", () => {
	test("a `command` segment anywhere opts the whole line out", () => {
		// The first live run showed the model writing `cd /repo && jq ...`: an escape that
		// only worked as the first word did nothing there.
		assert.equal(wantsRaw("command jq -r .a f.json"), true);
		assert.equal(wantsRaw("cd /repo && command jq -r .a f.json"), true);
		assert.equal(wantsRaw("true; command sha256sum f"), true);
		assert.equal(wantsRaw("ls | command sort"), true);
		// Not a builtin in command position: still wrapped.
		assert.equal(wantsRaw(`echo "command ls"`), false);
		assert.equal(wantsRaw("echo a && ls"), false);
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
