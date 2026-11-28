import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { ledgerCount, ledgerLines, noteLedger, resetLedger } from "../src/ledger.ts";

describe("the session ledger", () => {
	test("one slip says nothing; a repeat says exactly what to do", () => {
		resetLedger();
		noteLedger("blocked-wait");
		assert.deepEqual(ledgerLines(), [], "a single refusal costs no prompt space");
		noteLedger("blocked-wait");
		const lines = ledgerLines();
		assert.equal(lines.length, 1);
		assert.match(lines[0] ?? "", /2× refused for waiting/);
		assert.match(lines[0] ?? "", /\{"action":"start","shell":"<command>"\}/, "names the call, not a diagnosis");
		resetLedger();
	});

	test("the most frequent mistake comes first, and at most three lines", () => {
		resetLedger();
		for (let i = 0; i < 2; i++) noteLedger("blocked-merge");
		for (let i = 0; i < 5; i++) noteLedger("timeout");
		for (let i = 0; i < 3; i++) noteLedger("missing-command");
		for (let i = 0; i < 2; i++) noteLedger("idle");
		const lines = ledgerLines({ deadlineSeconds: 240 });
		assert.equal(lines.length, 3, "capped");
		assert.match(lines[0] ?? "", /^5× killed by the deadline \(currently 240s\)/);
		assert.match(lines[1] ?? "", /^3× a command was missing/);
		resetLedger();
	});

	test("stale code outranks nothing but appears once, and a reset clears everything", () => {
		resetLedger();
		noteLedger("stale-code");
		assert.match(ledgerLines().join("\n"), /\/reload\` applies it/);
		assert.equal(ledgerCount("stale-code"), 1);
		resetLedger();
		assert.equal(ledgerCount("stale-code"), 0);
		assert.deepEqual(ledgerLines(), []);
	});
});
