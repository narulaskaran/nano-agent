import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig } from "../../../src/config.ts";
import type { PackServiceContext } from "../../../src/packs.ts";
import { ChatDenylist } from "../denylist.ts";
import { REMINDER_HINT } from "../remind.ts";
import appleMessages from "../service.ts";
import { controlChat, openInbox, transaction } from "../state.ts";

const NY = "America/New_York";
const CHAT = "iMessage;+;chat123";
const OTHER = "iMessage;+;chat456";

test("only reminder wording opens the reminder parser without a pending question", () => {
	for (const text of ["Nano remind Sam to call", "Nano, set a reminder", "nano ping me at 5", "Nano don’t let me forget the tickets"]) {
		assert.match(text, REMINDER_HINT, text);
	}
	for (const text of ["Nano what is the weather", "Nano is the remainder zero?", "Nano grab me a ping pong table"]) {
		assert.doesNotMatch(text, REMINDER_HINT, text);
	}
});

test("side-chat reminders use images, default to 10am, and use the same chat after restart", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "nano-messages-remind-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await writeFile(join(dir, "settings.json"), JSON.stringify({ timezone: NY }));
	const capturedAt = new Date();
	const day = (offset: number) => new Intl.DateTimeFormat("en-CA", { timeZone: NY }).format(capturedAt.getTime() + offset * 86_400_000);
	const tomorrow = day(1);
	const messages: [text: string, fromMe: boolean, chat?: string][] = [
		["Launch info", true],
		["Nano remind us about this when it drops", true],
		["Nano remind me at 11am tomorrow to wire money", false],
		["Nano remind me what we said about dinner", true],
		["Nano remind me to call at 11am on the delivery day", true],
		["Nano tomorrow", true, OTHER],
		["Nano tomorrow", false],
		["Nano tomorrow", true],
		["Nano remind me yesterday to call", true],
		["Nano remind me every Monday at 9 to call", true],
		["Nano remind me about the garbled one", true],
		["Nano remind me about the impossible date", true],
		["Nano remind me about user@example.com tomorrow", true],
		["Nano remind me in my private chat tomorrow", true],
		["Nano remind me about a declined topic tomorrow", true],
		["Nano remind me about a withdrawn topic tomorrow", true],
		["Too late to be the screenshot", false],
	];
	const setup = {
		PATH: `${dir}:${process.env.PATH}`,
		NANO_APPLE_MESSAGES_SSH_CONFIG: join(dir, "unused"),
		NANO_APPLE_MESSAGES_WATCH: "on",
		NANO_APPLE_MESSAGES_REPLY: "on",
		NANO_APPLE_MESSAGES_CHATS: `${CHAT},${OTHER}`,
		NANO_APPLE_MESSAGES_WEB: "off",
		NANO_TEST_EVENTS: join(dir, "events.jsonl"),
		NANO_TEST_MESSAGES: JSON.stringify(messages.map(([text, is_from_me, chat = CHAT], i) => ({
			id: i + 1, chat_id: chat === CHAT ? 7 : 8, chat_guid: chat, is_from_me, text, created_at: capturedAt.toISOString(),
			attachments: i === 0 || i === 16 ? [{ mime_type: "image/heic" }] : [],
		}))),
	};
	const previous = Object.fromEntries(Object.keys(setup).map((key) => [key, process.env[key]]));
	Object.assign(process.env, setup);
	t.after(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	await writeFile(join(dir, "ssh"), `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
createInterface({ input: process.stdin }).once("line", (line) => {
  const request = JSON.parse(line);
  const messages = JSON.parse(process.env.NANO_TEST_MESSAGES);
  if (request.op === "send" || request.op === "image") appendFileSync(process.env.NANO_TEST_EVENTS, line + "\\n");
  if (request.op === "send") return;
  if (request.op === "image") {
    console.log(JSON.stringify({ mime_type: "image/jpeg", size: 3 }));
    return process.stdout.write("jpg");
  }
  if (request.op === "chat") return console.log(JSON.stringify({ chat: { id: request.chat_guid === ${JSON.stringify(CHAT)} ? 7 : 8 } }));
  if (request.op === "history") {
    const indexed = JSON.parse(process.env.NANO_TEST_INDEXED ?? "[]");
    return console.log(JSON.stringify({ messages: [...messages, ...indexed].filter(m => m.chat_id === request.id) }));
  }
  console.log(JSON.stringify({ kind: "ready", generation: "guest-1", cursor: request.start?.cursor ?? 0 }));
  if (request.start) return;
  for (const message of messages) console.log(JSON.stringify({ kind: "message", message }));
  process.stdin.unref();
});
`, { mode: 0o700 });

	const config = loadConfig({ NANO_CHANNEL: "stdin", NANO_DATA_DIR: dir, NANO_OWNER: "owner" });
	const decisions: string[] = [];
	const decider: PackServiceContext["decider"] = {
		allow() {},
		async decide(request) {
			const body = String((request.state as Record<string, unknown>).draft_reply);
			decisions.push(body);
			return { model: "test-model", answers: { verdict: { type: "choice", choice: body.includes("declined topic") ? "block" : "send", confidence: 0.97 } } };
		},
	};
	using denylist = new ChatDenylist(dir);
	using db = openInbox(dir);
	const parses: string[] = [];
	const notices: string[] = [];
	const set = (task: string, date: string | null, time: string | null) => JSON.stringify({ kind: "set", date, time, task });
	const ctx = {
		config,
		decider,
		remindOwner: () => assert.fail("Side-chat requests never use the private scheduler"),
		notifyOwner: async (text: string) => void notices.push(text),
		compose: async (system, user, _signal, options) => {
			const input = JSON.parse(user);
			if (system.startsWith("Describe the images")) {
				assert.notEqual(input.message, "Nano remind me at 11am tomorrow to wire money", "participant requests do not invoke vision");
				assert.deepEqual(options?.images?.map((image) => image.data), [Buffer.from("jpg").toString("base64")]);
				return `The launch is on ${tomorrow}.`;
			}
			if (!system.startsWith("You read the latest message")) return "An ordinary reply.";
			assert.equal(options, undefined);
			assert.equal(input.timezone, NY);
			const message = input.message as string;
			parses.push(message);
			if (message.includes("when it drops")) {
				assert.equal(input.shared_images, `The launch is on ${tomorrow}.`);
				return set("launch day", tomorrow, null);
			}
			if (message.includes("delivery day")) return set("call", null, "11:00");
			if (message === "Nano tomorrow") {
				assert.deepEqual(input.pending_task, { task: "call", time: "11:00" });
				return set("call", tomorrow, "11:00");
			}
			if (message.includes("yesterday")) return set("call", day(-1), "09:00");
			if (message.includes("every Monday")) return '{"kind":"repeat"}';
			if (message.includes("what we said")) return '{"kind":"none"}';
			if (message.includes("garbled")) return "Sure, I will!";
			if (message.includes("impossible date")) return set("call", "2027-02-30", "09:00");
			if (message.includes("user@example.com")) return set("email user@example.com", tomorrow, null);
			if (message.includes("my private chat")) return '{"kind":"other_chat"}';
			if (message.includes("declined topic")) return set("declined topic", tomorrow, null);
			if (message.includes("withdrawn topic")) {
				denylist.set(CHAT, true);
				return set("withdrawn topic", tomorrow, null);
			}
			assert.fail(message);
		},
	} satisfies Omit<PackServiceContext, "signal">;

	const events = async () => (await readFile(setup.NANO_TEST_EVENTS, "utf8").catch(() => "")).trim().split("\n").filter(Boolean)
		.map((line) => JSON.parse(line) as { op: string; id?: number; chat_guid?: string; text?: string });
	const sent = async () => (await events()).filter((request) => request.op === "send");
	const until = async (done: () => boolean | Promise<boolean>) => {
		const deadline = Date.now() + 15_000;
		while (!await done()) {
			assert.ok(Date.now() < deadline, "the watcher did not finish");
			await sleep(25);
		}
	};

	const first = new AbortController();
	const service = appleMessages({ ...ctx, signal: first.signal });
	try {
		await until(async () => parses.at(-1)?.includes("withdrawn topic") === true && (await sent()).length === 14);
		const jobs = db.prepare("SELECT id, chat, body, at FROM side_reminders ORDER BY id").all();
		assert.deepEqual(jobs.map(({ id, chat, body }) => ({ id, chat, body })), [
			{ id: 2, chat: CHAT, body: "Reminder: launch day" },
			{ id: 8, chat: CHAT, body: "Reminder: call" },
		]);
		const time = (at: unknown) => new Intl.DateTimeFormat("sv-SE", { timeZone: NY, dateStyle: "short", timeStyle: "short" }).format(Number(at));
		assert.deepEqual(jobs.map((job) => time(job.at)), [`${tomorrow} 10:00`, `${tomorrow} 11:00`]);
		assert.ok(!(await events()).some((event) => event.op === "image" && event.id !== 1), "future and other-chat images are never fetched");
		assert.deepEqual(parses.filter((text) => text === "Nano tomorrow"), ["Nano tomorrow"], "only the owner in the pending chat can finish it");
		assert.ok(!parses.some((text) => text.includes("wire money")));
		assert.deepEqual(decisions.filter((text) => text.startsWith("Reminder:")), [
			"Reminder: launch day", "Reminder: call", "Reminder: declined topic",
		]);
		const confirmations = (await sent()).map((send) => send.text);
		assert.ok(confirmations.some((text) => /post the reminder here.*10:00/.test(text ?? "")));
		assert.ok(confirmations.some((text) => /What day/.test(text ?? "")));
		assert.ok(confirmations.some((text) => /passed/.test(text ?? "")));
		assert.ok(confirmations.some((text) => /I can’t post a reminder with those details here/.test(text ?? "")));
		assert.ok(confirmations.some((text) => /I can post the reminder in this chat/.test(text ?? "")));
	} finally {
		first.abort();
		await service;
	}

	denylist.set(CHAT, false);
	const attempt = Date.now();
	t.after(() => delete process.env.NANO_TEST_INDEXED);
	process.env.NANO_TEST_INDEXED = JSON.stringify([{
		id: 30, chat_id: 7, is_from_me: true, text: "🤖 Reminder: indexed", created_at: new Date(attempt).toISOString(),
	}]);
	const attempted = db.prepare("INSERT INTO side_reminders (id, chat, body, at, due_at, outgoing, attempt_at) VALUES (?, ?, '', ?, ?, ?, ?)");
	attempted.run(18, CHAT, attempt, attempt, "🤖 Reminder: indexed", attempt);
	attempted.run(19, CHAT, attempt, attempt, "🤖 Reminder: uncertain", attempt);
	const second = new AbortController();
	const restarted = appleMessages({ ...ctx, signal: second.signal });
	try {
		assert.equal((await sent()).length, 14);
		db.prepare("UPDATE side_reminders SET due_at = ? WHERE id = 2").run(Date.now() - 1);
		await until(async () => (await sent()).length === 15);
		assert.deepEqual((await sent()).at(-1), { op: "send", chat_guid: CHAT, text: "🤖 Reminder: launch day" });
		transaction(db, () => controlChat(db, CHAT, "pause"));
		db.prepare("UPDATE side_reminders SET due_at = ? WHERE id = 8").run(Date.now() - 1);
		await until(() => db.prepare("SELECT count(*) AS n FROM side_reminders").get()?.n === 0);
		assert.equal((await sent()).length, 15, "a paused chat receives no reminder, and previously attempted sends are never retried");
		assert.deepEqual(notices, ["I couldn’t confirm side-chat reminder delivery for Messages message 19."]);
	} finally {
		second.abort();
		await restarted;
	}
});
