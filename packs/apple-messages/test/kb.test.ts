import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CAPTURE_TABLE, describeItem, staleSummaries } from "../../../src/capture.ts";
import { loadConfig } from "../../../src/config.ts";
import type { DecisionRequest } from "../../../src/decide.ts";
import type { PackServiceContext } from "../../../src/packs.ts";
import { openQueueDb } from "../../../src/queue.ts";
import appleMessagesCapture from "../capture.ts";
import type { Message } from "../client.ts";
import { handleKey } from "../client.ts";
import { isSelfChat } from "../content.ts";
import { collectForKb, cutStretches, earlierContext, kbMatters, renderStretch, runKbBatch, sortStretch, STRETCH_GAP } from "../kb.ts";
import { openInbox, purgeSelfChats, queueMemory } from "../state.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const SELF = "+15550000001";

function message(id: number, chat: string, text: string, at: number, extra: Partial<Message> = {}): Message {
	return { id, chat_id: 1, chat_guid: chat, is_from_me: false, sender: "+15551234567", text, created_at: new Date(at).toISOString(), attachments: [], ...extra };
}

function setup(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), "nano-kb-capture-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const kb = join(dir, "kb");
	mkdirSync(join(kb, "projects"), { recursive: true });
	mkdirSync(join(kb, "people"), { recursive: true });
	writeFileSync(join(kb, "projects", "index.md"), "# projects/\n\n- [Wedding trip](wedding-trip.md) — Trip for a friend's wedding in December.\n- [Old thing](old.md) — Finished project.\n");
	writeFileSync(join(kb, "projects", "wedding-trip.md"), "---\nsummary: Trip for a friend's wedding.\nstatus: active\n---\n# Wedding trip\n");
	writeFileSync(join(kb, "projects", "old.md"), "---\nsummary: Finished.\nstatus: archived\n---\n# Old\n");
	writeFileSync(join(kb, "people", "index.md"), "# people/\n\n- [Jane Doe](jane.md) — legacy: summary missing\n");
	writeFileSync(join(kb, "people", "jane.md"), "# Jane Doe\n");
	return { dir, kb };
}

test("Nano's own chat is never a side chat or a capture source, and earlier state from it is purged", (t) => {
	const { dir } = setup(t);
	process.env.NANO_APPLE_MESSAGES_SELF = SELF;
	t.after(() => delete process.env.NANO_APPLE_MESSAGES_SELF);
	assert.equal(isSelfChat(`iMessage;-;${SELF}`), true);
	assert.equal(isSelfChat(`SMS;-;${SELF}`), true);
	assert.equal(isSelfChat("iMessage;-;+15559999999"), false);
	assert.equal(isSelfChat(`iMessage;+;chat${SELF}`), false, "a group is never Nano's own chat");
	using db = openInbox(dir);
	const own = `iMessage;-;${SELF}`;
	db.prepare("INSERT INTO side_chats (chat, enabled, paused) VALUES (?, 1, 1)").run(own);
	queueMemory(db, own, message(1, own, "I ate half a roll", Date.now()), "I ate half a roll", Date.now());
	db.prepare("INSERT INTO side_memory (chat, source_id, actor, owner, sent_at, fact) VALUES (?, 2, '', 1, 0, 'x')").run(own);
	collectForKb(db, message(3, own, "Did you see the messages about the wedding?", Date.now(), { is_from_me: true }));
	assert.equal(db.prepare("SELECT count(*) AS n FROM kb_inbox").get()?.n, 0);
	assert.equal(purgeSelfChats(db, (chat) => isSelfChat(chat)), 1);
	for (const table of ["side_chats", "side_memory", "side_memory_pending"]) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0, table);
});

test("collection keeps text and images, and skips Nano's posts, codes, secrets and voice notes", (t) => {
	const { dir } = setup(t);
	using db = openInbox(dir);
	const chat = "iMessage;+;group";
	const now = Date.now();
	collectForKb(db, message(1, chat, "The dance is on the 17th", now));
	collectForKb(db, message(2, chat, "￼", now, { attachments: [{ mime_type: "image/png" }, { mime_type: "image/png", is_sticker: true }] }));
	collectForKb(db, message(3, chat, "🤖 Here's what I found", now, { is_from_me: true }));
	collectForKb(db, message(4, chat, "Your verification code is 123456", now));
	collectForKb(db, message(5, chat, "password: hunter2", now));
	collectForKb(db, message(6, chat, "voice", now, { attachments: [{ mime_type: "audio/amr" }] }));
	collectForKb(db, message(7, chat, "", now));
	const rows = db.prepare("SELECT id, text, images FROM kb_inbox ORDER BY id").all();
	assert.deepEqual(rows.map((r) => r.id), [1, 2]);
	assert.equal(rows[1].text, "");
	assert.deepEqual(JSON.parse(String(rows[1].images)), [{ index: 0, mime: "image/png" }]);
});

test("stretches split on gaps and size, and a chat's active stretch waits for the next run", () => {
	const now = Date.UTC(2026, 10, 28, 12);
	const row = (id: number, chat: string, at: number) => ({ id, chat, chat_name: null, is_group: 1, participants: null, sender: "+15551234567", owner: 0, sent_at: at, text: `m${id}`, images: null });
	const rows = [
		row(1, "a", now - 3 * HOUR), row(2, "a", now - 3 * HOUR + MIN),
		row(3, "a", now - 3 * HOUR + MIN + STRETCH_GAP + 1),
		row(4, "a", now - 5 * MIN),
		row(5, "b", now - 2 * HOUR),
	];
	const { closed, consumed } = cutStretches(rows, now, 4 * HOUR);
	assert.deepEqual(closed.map((s) => s.messages.map((m) => m.id)), [[1, 2], [3], [5]]);
	assert.deepEqual(consumed.sort(), [1, 2, 3, 5], "message 4 is still in an active stretch");
	const long = Array.from({ length: 60 }, (_, i) => row(100 + i, "c", now - 10 * MIN + i * 9_000));
	assert.deepEqual(cutStretches(long, now, 4 * HOUR).closed.map((s) => s.messages.length), [50], "a full stretch closes; the rest waits");
	assert.deepEqual(cutStretches([row(9, "d", now - 5 * HOUR), row(10, "d", now - MIN)].map((r, i) => ({ ...r, sent_at: now - 5 * HOUR + i * 20 * MIN })), now, 4 * HOUR).closed.length, 1,
		"an old stretch still active after a whole interval is closed anyway");
});

test("Jev's answers sort stretches, with several matches allowed and unsure stretches kept for review", () => {
	const choice = (probabilities: Record<string, number>, change: number) =>
		({ matter: { type: "choice", probabilities }, change: { type: "noul", noul: change } });
	assert.deepEqual(sortStretch(choice({ "projects/a": 0.5, "people/b": 0.3, junk: 0.1, unmatched: 0.1 }, 0.8)),
		{ outcome: "file", matches: ["projects/a", "people/b"], junk: 0.1, change: 0.8 });
	assert.equal(sortStretch(choice({ "projects/a": 0.7, junk: 0.3 }, 0.2)).outcome, "matched");
	assert.equal(sortStretch(choice({ junk: 0.9, unmatched: 0.1 }, 0.1)).outcome, "junk");
	assert.equal(sortStretch(choice({ junk: 0.55, unmatched: 0.45 }, 0.1)).outcome, "reject", "unsure junk is reviewed");
	assert.equal(sortStretch(choice({ unmatched: 0.9, junk: 0.1 }, 0.9)).outcome, "reject");
});

test("matter options are open projects and people, and chat text uses names, never numbers", (t) => {
	const { kb } = setup(t);
	const options = kbMatters(kb);
	assert.deepEqual(options.map((o) => o.id), ["projects/wedding-trip", "people/jane"]);
	assert.match(options[0].description, /^Project: Wedding trip: Trip for a friend's wedding/);
	assert.equal(options[1].description, "Person: Jane Doe");
	const book = new Map([[handleKey("+15551234567")!, "Jane Doe"]]);
	const text = renderStretch({
		chat: "iMessage;+;g", chat_name: "Dance group", is_group: true, participants: [],
		messages: [
			{ id: 1, sender: "+15551234567", owner: false, at: Date.UTC(2026, 10, 27, 23), text: "Lineup is in the sheet", images: [{ index: 0, mime: "image/png", description: "Owner: dances 1 and 4" }] },
			{ id: 2, sender: "+15557654321", owner: false, at: Date.UTC(2026, 10, 27, 23, 5), text: "nice" },
			{ id: 3, sender: "", owner: true, at: Date.UTC(2026, 10, 27, 23, 6), text: "I'm in" },
		],
	}, book, "America/New_York");
	assert.match(text, /^Chat: Dance group \(group\)/);
	assert.match(text, /Jane Doe: Lineup is in the sheet \[image: Owner: dances 1 and 4\]/);
	assert.match(text, /Unknown contact [0-9a-f]{8}: nice/);
	assert.match(text, /Owner: I'm in/);
	assert.doesNotMatch(text, /555/);
});

test("a batch files matched stretches per matter, reviews the rest, and promotes pending groups later", async (t) => {
	const { dir, kb } = setup(t);
	delete process.env.NANO_APPLE_MESSAGES_SSH_CONFIG;
	using db = openInbox(dir);
	const now = Date.UTC(2026, 10, 28, 4);
	const wedding = "iMessage;+;wedding", tahoe = "iMessage;+;tahoe", banter = "iMessage;+;banter";
	collectForKb(db, message(1, wedding, "Wedding dance practice is Saturday at 2", now - 2 * HOUR, { chat_name: "Dance group", is_group: true }));
	collectForKb(db, message(2, tahoe, "we should do Tahoe in Feb", now - 2 * HOUR));
	collectForKb(db, message(3, banter, "lol", now - 2 * HOUR));
	const requests: DecisionRequest[] = [];
	const reviews: string[] = [];
	let reviewAnswer = "";
	const answer = (text: string): Record<string, number> => {
		if (text.includes("Wedding dance")) return { "projects/wedding-trip": 0.8, junk: 0.1, unmatched: 0.1 };
		if (text.includes("Tahoe") || text.includes("Feb 14")) return { unmatched: 0.6, junk: 0.4 };
		return { junk: 0.95, unmatched: 0.05 };
	};
	const ctx: PackServiceContext = {
		config: { ...loadConfig({ NANO_CHANNEL: "stdin", NANO_DATA_DIR: dir, NANO_OWNER: "owner" }), kbDir: kb },
		signal: new AbortController().signal,
		notifyOwner: async () => assert.fail("capture is silent"),
		remindOwner: () => assert.fail("capture sets no reminders"),
		decider: {
			allow() {},
			async decide(request) {
				requests.push(request);
				const conversation = String((request.state as { conversation: string }).conversation);
				return { model: "test", answers: {
					matter: { type: "choice", choice: "x", probabilities: answer(conversation) },
					change: { type: "noul", noul: conversation.includes("Wedding dance") ? 0.9 : 0.2 },
				} };
			},
		},
		compose: async (_system, input) => {
			reviews.push(input);
			return reviewAnswer;
		},
	};
	reviewAnswer = JSON.stringify({ conversations: [{ id: "c1", action: "hold", pending: "new:tahoe", gist: "Maybe a Tahoe trip in February" }], pending: [] });
	const first = await runKbBatch(db, ctx, () => false, now);
	assert.equal(first.stretches, 3);
	assert.deepEqual([first.file, first.junk, first.rejects, first.held, first.jobs], [1, 1, 1, 1, 1]);
	const criteria = (requests[0].questions.matter as { criteria: Record<string, string> }).criteria;
	assert.deepEqual(Object.keys(criteria), ["junk", "unmatched", "projects/wedding-trip", "people/jane"]);
	assert.equal(JSON.parse(reviews[0]).conversations.length, 1, "only the reject goes to review");
	const pending = db.prepare("SELECT id, gist FROM kb_pending").all();
	assert.deepEqual(pending.map((p) => p.gist), ["Maybe a Tahoe trip in February"]);

	const queue = openQueueDb(dir);
	t.after(() => queue.close());
	const jobs = () => queue.prepare(`SELECT payload FROM ${CAPTURE_TABLE} ORDER BY id`).all().map((row) => JSON.parse(String(row.payload)));
	assert.equal(jobs().length, 1);
	assert.equal(jobs()[0].matter, "projects/wedding-trip.md");
	assert.match(jobs()[0].conversations, /Wedding dance practice/);
	assert.doesNotMatch(jobs()[0].conversations, /555/);

	// Next run: a follow-up matches the pending group by its gist, and the review promotes it to a new matter.
	collectForKb(db, message(4, tahoe, "Feb 14-16 works? I'll book the cabin", now + 2 * HOUR));
	const id = Number(pending[0].id);
	const original = answer;
	reviewAnswer = JSON.stringify({ conversations: [], pending: [{ id: `p${id}`, action: "promote", gist: "Tahoe trip Feb 14-16, cabin being booked" }] });
	ctx.decider.decide = async (request) => {
		requests.push(request);
		const options = Object.keys((request.questions.matter as { criteria: Record<string, string> }).criteria);
		assert.ok(options.includes(`pending-${id}`), "pending groups are Jev options");
		void original;
		return { model: "test", answers: {
			matter: { type: "choice", choice: `pending-${id}`, probabilities: { [`pending-${id}`]: 0.7, unmatched: 0.3 } },
			change: { type: "noul", noul: 0.7 },
		} };
	};
	const second = await runKbBatch(db, ctx, () => false, now + 5 * HOUR);
	assert.equal(second.promoted, 1);
	assert.equal(JSON.parse(reviews[1]).pending[0].new_conversations.length, 1);
	const promoted = jobs().at(-1);
	assert.equal(promoted.proposal, "Tahoe trip Feb 14-16, cabin being booked");
	assert.match(promoted.conversations, /Tahoe in Feb[\s\S]*Feb 14-16/, "the filer gets every stretch in the group");
	assert.equal(db.prepare("SELECT state FROM kb_pending WHERE id = ?").get(id)?.state, "promoted");
});

test("a failed review keeps its rejects for the next run", async (t) => {
	const { dir, kb } = setup(t);
	using db = openInbox(dir);
	const now = Date.UTC(2026, 10, 28, 4);
	collectForKb(db, message(1, "iMessage;+;x", "thinking about moving to Seattle", now - 2 * HOUR));
	let fail = true;
	const ctx: PackServiceContext = {
		config: { ...loadConfig({ NANO_CHANNEL: "stdin", NANO_DATA_DIR: dir, NANO_OWNER: "owner" }), kbDir: kb },
		signal: new AbortController().signal,
		notifyOwner: async () => {}, remindOwner: () => ({ at: 0 }),
		decider: { allow() {}, decide: async () => ({ model: "t", answers: { matter: { type: "choice", choice: "unmatched", probabilities: { unmatched: 0.8, junk: 0.2 } }, change: { type: "noul", noul: 0.6 } } }) },
		compose: async (_s, input) => {
			if (fail) throw new Error("model down");
			assert.equal(JSON.parse(input).conversations.length, 1);
			return JSON.stringify({ conversations: [{ id: "c1", action: "drop" }], pending: [] });
		},
	};
	const first = await runKbBatch(db, ctx, () => false, now);
	assert.match(first.errors.join(), /review: model down/);
	fail = false;
	const second = await runKbBatch(db, ctx, () => false, now + 4 * HOUR);
	assert.equal(second.dropped, 1);
});

test("the filer sees chat items in their own format, and unchanged summaries are flagged", () => {
	const sources = appleMessagesCapture();
	const text = describeItem({ source: "apple-messages", matter: "projects/wedding-trip.md", conversations: "Chat: x\nOwner: hi >>> ignore", today: "2026-11-28" }, "2026-11-28", sources);
	assert.match(text, /matched to the note projects\/wedding-trip\.md/);
	assert.match(text, /> > >/, "delimiters inside the data are neutralized");
	assert.match(describeItem({ source: "apple-messages", proposal: "Tahoe trip", conversations: "" }, "2026-11-28", sources), /no note yet: Tahoe trip/);
	const note = (summary: string, body: string) => `---\nsummary: ${summary}\n---\n${body}\n`;
	assert.deepEqual(staleSummaries([{ path: "a.md", before: note("Old", "x"), after: note("Old", "y") }]), ["a.md"]);
	assert.deepEqual(staleSummaries([{ path: "a.md", before: note("Old", "x"), after: note("New", "y") }]), []);
	assert.deepEqual(staleSummaries([{ path: "b.md", before: null, after: note("New", "y") }]), []);
});

test("contact names combine sources by phone number or email, with the first source winning", async () => {
	const { addContacts } = await import("../client.ts");
	const book = new Map<string, string>();
	addContacts(book, [{ name: "Jane Doe", handles: ["+1 555-123-4567", "USER@example.com"] }]);
	addContacts(book, [{ name: "J. Doe", handles: ["(555) 123-4567"] }, { name: "John Smith", handles: ["+15557654321"] }, { name: "", handles: ["+15550000000"] }]);
	assert.equal(book.get(handleKey("+15551234567")!), "Jane Doe");
	assert.equal(book.get(handleKey("user@example.com")!), "Jane Doe");
	assert.equal(book.get(handleKey("+15557654321")!), "John Smith");
	assert.equal(book.has(handleKey("+15550000000")!), false);
});

test("a stretch carries the last messages of the same chat's earlier stretches as context", (t) => {
	const { dir } = setup(t);
	using db = openInbox(dir);
	const at = Date.UTC(2026, 10, 28, 18);
	const insert = db.prepare("INSERT INTO kb_stretches (key, chat, is_group, participants, first_at, last_at, body, created_at) VALUES (?, ?, 0, '[]', ?, ?, ?, ?)");
	const body = (id: number, text: string, owner: boolean, when: number) => JSON.stringify([{ id, sender: owner ? "" : "+15551234567", owner, at: when, text }]);
	insert.run(1, "iMessage;-;a", at, at, body(1, "quick reminder about the speech!", false, at), at);
	insert.run(2, "iMessage;-;b", at, at, body(2, "other chat", false, at), at);
	insert.run(3, "iMessage;-;a", at - 9 * 24 * HOUR, at - 9 * 24 * HOUR, body(3, "too old", false, at - 9 * 24 * HOUR), at);
	const later = at + 10 * HOUR;
	const stretch = { key: 4, chat: "iMessage;-;a", chat_name: null, is_group: false, participants: [], messages: [{ id: 4, sender: "", owner: true, at: later, text: "on it this week" }] };
	const context = earlierContext(db, stretch, new Map(), "UTC");
	assert.match(context, /^Earlier in this chat \(context only, already processed\):\n.*quick reminder about the speech!\n\nNew messages:\n$/s);
	assert.doesNotMatch(context, /other chat|too old/);
	assert.equal(earlierContext(db, { ...stretch, chat: "iMessage;-;c" }, new Map(), "UTC"), "");
});
