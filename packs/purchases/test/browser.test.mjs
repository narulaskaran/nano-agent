import assert from "node:assert/strict";
import { test } from "node:test";
import {
	awaitToolResponse,
	cardFields,
	deliverToolResponse,
	fillPlaceholders,
	formatAutoSnapshot,
	grepSnapshot,
	hasPlaceholders,
	interactiveOnly,
	parseArgs,
	parseBatchSteps,
	redact,
	resolveBatchStdin,
	resolveCardRequirement,
	runBatchSteps,
	settleMs,
} from "../lib/browser.mjs";

// Stripe's public test card.
const TEST_CARD = ["4242", "4242", "4242", "4242"].join("");

test("redact hides Luhn-valid card numbers, spaced or not, and keeps the last four", () => {
	assert.equal(redact(`card ${TEST_CARD} ok`), "card [card •••• 4242] ok");
	assert.equal(redact(`"${TEST_CARD.replace(/(\d{4})(?=\d)/g, "$1 ")}"`), '"[card •••• 4242]"');
});

test("redact leaves order numbers, phone numbers and prices alone", () => {
	const text = "Order 1234567890123456 total $100.00, call +15551234567";
	assert.equal(redact(text), text);
});

test("redact blanks security-code fields in snapshots and known secrets anywhere", () => {
	assert.equal(redact('  - textbox "Security code" [ref=f1e9]: 123'), '  - textbox "Security code" [ref=f1e9]: [redacted]');
	assert.equal(redact('  - textbox "CVC" [active] [ref=f2e4]: "456"'), '  - textbox "CVC" [active] [ref=f2e4]: [redacted]');
	assert.equal(redact("token lpt_abcdefghijkl here", ["lpt_abcdefghijkl"]), "token [redacted] here");
	assert.equal(redact("token lpt_abcdefghijkl here", new Set(["lpt_abcdefghijkl"])), "token [redacted] here");
});

test("redact hides security codes read out of the page by eval or text", () => {
	assert.equal(redact("cardExpiry=12 / 34 | cardCvc=123 | zip=10001"), "cardExpiry=12 / 34 | cardCvc=[redacted] | zip=10001");
	assert.equal(redact('{"cvv": "4321"}'), '{"cvv": "[redacted]"}');
	assert.equal(redact("Security code 987"), "Security code [redacted]");
	assert.equal(redact("CVC is the 3-digit code on the back"), "CVC is the 3-digit code on the back");
});

test("card placeholders resolve from a Link card and fail loudly on unknown names", () => {
	const fields = cardFields({
		number: TEST_CARD,
		cvc: "123",
		exp_month: 4,
		exp_year: 2031,
		billing_address: { name: "Jane Doe", postal_code: "12345" },
	});
	assert.equal(fillPlaceholders("{{card.exp}}", fields), "04/31");
	assert.equal(fillPlaceholders("{{ card.exp_month }}/{{card.exp_year}}", fields), "04/2031");
	assert.equal(fillPlaceholders('{"n":"{{card.number}}","c":"{{card.cvc}}"}', fields), `{"n":"${TEST_CARD}","c":"123"}`);
	assert.equal(fillPlaceholders("{{card.name}} {{card.postal_code}}", fields), "Jane Doe 12345");
	assert.throws(() => fillPlaceholders("{{card.pin}}", fields), /unknown placeholder/);
	assert.equal(hasPlaceholders("plain text"), false);
	assert.equal(hasPlaceholders("{{card.number}}"), true);
});

test("parseArgs separates flags from positionals", () => {
	assert.deepEqual(parseArgs(["e5", "hello", "world", "--slow", "--spend-request", "lsrq_1"], ["slow"]), {
		positional: ["e5", "hello", "world"],
		flags: { slow: true, "spend-request": "lsrq_1" },
	});
	assert.deepEqual(parseArgs(["-i", "--max", "500"]), { positional: [], flags: { interactive: true, max: "500" } });
});

test("WebMCP responses resolve from the event and leave the map empty", async () => {
	const responses = new Map();
	deliverToolResponse(responses, { invocationId: "early", status: "success", output: { ok: true } });
	assert.equal((await awaitToolResponse(responses, "early", 1000)).status, "success");
	assert.equal(responses.size, 0);

	const first = awaitToolResponse(responses, "one", 1000);
	const second = awaitToolResponse(responses, "two", 1000);
	deliverToolResponse(responses, { invocationId: "two", status: "success" });
	assert.equal((await second).status, "success");
	assert.equal(responses.size, 1);
	deliverToolResponse(responses, { invocationId: "one", status: "success" });
	assert.equal((await first).status, "success");
	assert.equal(responses.size, 0);

	for (let i = 0; i < 25; i++) {
		const id = `call-${i}`;
		const pending = awaitToolResponse(responses, id, 1000);
		deliverToolResponse(responses, { invocationId: id, status: "success" });
		assert.equal((await pending).status, "success");
		const missed = await awaitToolResponse(responses, `timeout-${i}`, 0);
		assert.equal(missed, undefined);
		deliverToolResponse(responses, { invocationId: `timeout-${i}`, status: "late" });
	}
	assert.equal(responses.size, 0);
});

test("interactiveOnly keeps controls and headings and strips noisy cursor metadata", () => {
	const snapshot = [
		'- heading "Cart" [level=1] [ref=e1]',
		'- paragraph [ref=e2]: Free shipping',
		'- button "Checkout" [ref=e3] [cursor=pointer]',
		"- iframe [ref=e4]:",
		'  - textbox "Card number" [ref=f1e2]',
		'  - link "Terms" [cursor=pointer] [ref=f1e3]:',
	].join("\n");
	assert.equal(
		interactiveOnly(snapshot),
		[
			'- heading "Cart" [level=1] [ref=e1]',
			'- button "Checkout" [ref=e3]',
			"- iframe [ref=e4]:",
			'  - textbox "Card number" [ref=f1e2]',
			'  - link "Terms" [ref=f1e3]:',
		].join("\n"),
	);
});

test("grepSnapshot matches case-insensitively and preserves parent, heading and iframe context", () => {
	const snapshot = [
		'- heading "Store" [level=1] [ref=e1]',
		'- region "Shipping" [ref=e2]:',
		'  - heading "Shipping Address" [level=2] [ref=e3]',
		'  - textbox "Street" [ref=e4]',
		'- region "Payment" [ref=e5]:',
		'  - heading "Card Details" [level=2] [ref=e6]',
		"  - iframe [ref=e7]:",
		'    - textbox "Card Number" [ref=f1e2]',
		'    - button "Pay $42" [ref=f1e3]',
	].join("\n");
	assert.equal(
		grepSnapshot(snapshot, "card number"),
		[
			'- heading "Store" [level=1] [ref=e1]',
			'- region "Payment" [ref=e5]:',
			'  - heading "Card Details" [level=2] [ref=e6]',
			"  - iframe [ref=e7]:",
			'    - textbox "Card Number" [ref=f1e2]',
		].join("\n"),
	);
	assert.match(grepSnapshot(snapshot, "does-not-exist"), /no snapshot lines matched/);
	assert.equal(grepSnapshot(snapshot, ""), snapshot);
});

test("settleMs validates overrides and falls back cleanly", () => {
	assert.equal(settleMs({}, 1500), 1500);
	assert.equal(settleMs({ settle: "3500" }, 800), 3500);
	assert.equal(settleMs({ settle: "0" }, 800), 0);
	assert.equal(settleMs({ settle: "999999" }, 800), 60_000);
	assert.throws(() => settleMs({ settle: "-10" }, 800), /non-negative/);
	assert.throws(() => settleMs({ settle: "abc" }, 800), /non-negative/);
});

test("formatAutoSnapshot joins command output and snapshot with separator", () => {
	assert.equal(formatAutoSnapshot("clicked e5 | Shop https://shop.example", 'Shop | https://shop.example\n- button "Pay" [ref=e9]'), 'clicked e5 | Shop https://shop.example\n--- snapshot ---\nShop | https://shop.example\n- button "Pay" [ref=e9]');
});

test("parseBatchSteps accepts allowed commands and rejects disallowed or malformed batches", () => {
	const steps = parseBatchSteps('[["type","e5","Jane"],["select","e7","CA"],["wait",500],["click","e8"]]');
	assert.deepEqual(steps, [
		["type", "e5", "Jane"],
		["select", "e7", "CA"],
		["wait", "500"],
		["click", "e8"],
	]);
	assert.throws(() => parseBatchSteps(""), /usage: browser batch/);
	assert.throws(() => parseBatchSteps("not json"), /valid JSON/);
	assert.throws(() => parseBatchSteps("[]"), /non-empty JSON array/);
	assert.throws(() => parseBatchSteps('[["batch","[]"]]'), /not allowed in batch/);
	assert.throws(() => parseBatchSteps('[["close"]]'), /not allowed in batch/);
	assert.throws(() => parseBatchSteps('[["eval","document.cookie"]]'), /not allowed in batch/);
	assert.throws(() => parseBatchSteps('[["type","e5",{"bad":1}]]'), /strings or numbers/);
});

test("resolveBatchStdin replaces positional dash with stdin payload", () => {
	const json = '[["click","e1"]]';
	assert.deepEqual(resolveBatchStdin(["batch", "-", "--snap"], json), ["batch", json, "--snap"]);
	assert.deepEqual(resolveBatchStdin(["batch", "--snap", "--spend-request", "lsrq_1", "-"], json), ["batch", "--snap", "--spend-request", "lsrq_1", json]);
	assert.deepEqual(resolveBatchStdin(["batch", json, "--snap"], "ignored"), ["batch", json, "--snap"]);
});

test("resolveCardRequirement detects placeholders inside batch JSON and validates spend-request ids", () => {
	const batchWithCard = '[["type","f1e3","{{card.number}}"],["type","f1e5","{{card.exp}}"],["click","e9"]]';
	assert.deepEqual(resolveCardRequirement(["batch", batchWithCard, "--spend-request", "lsrq_abc", "--snap"]), { kind: "card", id: "lsrq_abc" });
	assert.deepEqual(
		resolveCardRequirement(["batch", '[["type","f1e3","{{card.number}}","--spend-request","lsrq_step"]]', "--snap"]),
		{ kind: "card", id: "lsrq_step" },
	);
	assert.equal(resolveCardRequirement(["batch", '[["type","e5","Jane"],["click","e8"]]', "--snap"]), undefined);
	assert.throws(
		() =>
			resolveCardRequirement([
				"batch",
				'[["type","f1e3","{{card.number}}","--spend-request","lsrq_a"],["type","f1e5","{{card.exp}}","--spend-request","lsrq_b"]]',
			]),
		/at most one --spend-request/,
	);
});

test("runBatchSteps runs in order and stops on first error with prior completed steps", async () => {
	const ran = [];
	const okOut = await runBatchSteps(
		[
			["type", "e5", "Jane"],
			["type", "e6", "Doe"],
			["click", "e8"],
		],
		async (step) => {
			ran.push(step[0]);
			return `did ${step[0]}`;
		},
	);
	assert.deepEqual(ran, ["type", "type", "click"]);
	assert.equal(okOut, "[0] did type\n[1] did type\n[2] did click");

	const ranBeforeFail = [];
	await assert.rejects(
		runBatchSteps(
			[
				["type", "e5", "Jane"],
				["select", "e7", "CA"],
				["click", "e8"],
				["wait", "500"],
			],
			async (step, idx) => {
				ranBeforeFail.push(idx);
				if (idx === 2) throw new Error("element e8 detached");
				return `ok ${step[0]} ${step[1]}`;
			},
		),
		(error) => {
			assert.match(error.message, /batch failed at step 2 \(click\): element e8 detached/);
			assert.match(error.message, /\[0\] ok type e5/);
			assert.match(error.message, /\[1\] ok select e7/);
			assert.ok(!error.message.includes("[3]"));
			return true;
		},
	);
	assert.deepEqual(ranBeforeFail, [0, 1, 2]);
});
