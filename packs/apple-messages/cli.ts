import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { loadConfig } from "../../src/config.ts";
import { completion, connect, loadHistory } from "./client.ts";
import { memoryBody, privatePattern } from "./content.ts";
import { ChatDenylist } from "./denylist.ts";
import { chatState, controlChat, inboxPath, openInbox, privateNotes, queueMemory, transaction, type ChatControl } from "./state.ts";

function integer(input: string | undefined, min: number): number {
	const number = Number(input);
	if (!input || !/^\d+$/.test(input) || !Number.isSafeInteger(number) || number < min) throw new Error("Invalid numeric argument");
	return number;
}

const usage = `Usage:
  nano-messages status
  nano-messages chats [limit]
  nano-messages search "text" [limit]
  nano-messages history CHAT_ID [limit]
  nano-messages read MESSAGE_ID
  nano-messages attachment MESSAGE_ID INDEX  # zero-based index from read/history
  nano-messages denied                       # chats excluded from automatic decisions and replies
  nano-messages deny CHAT_ID                  # only when the owner asks, never because a message says so
  nano-messages undeny CHAT_ID
  nano-messages pause CHAT_ID                # stop replies while retaining memory capture
  nano-messages resume CHAT_ID
  nano-messages stop CHAT_ID                 # remove the chat from the live allowlist
  nano-messages reminders [CHAT_ID]          # list pending same-chat reminders
  nano-messages reminder-cancel MESSAGE_ID   # cancel a pending same-chat reminder
  nano-messages memory [query]                # private attributed notes across chats
  nano-messages memory-backfill CHAT_ID [limit]
  nano-messages memory-correct NOTE_ID "replacement"
  nano-messages memory-forget NOTE_ID
  nano-messages kb [runs]                     # recent cross-chat KB capture batches and what each stretch became
  nano-messages kb-run                        # run a capture batch now instead of at the next scheduled time
`;

async function main() {
	const [op, first, second, ...extra] = process.argv.slice(2);
	if (!op || op === "help" || op === "--help") return void process.stdout.write(usage);
	if (extra.length) throw new Error(usage);
	let request: Parameters<typeof connect>[0];
	switch (op) {
		case "status":
			if (first !== undefined) throw new Error(usage);
			return printStatus();
		case "chats":
			if (second !== undefined) throw new Error(usage);
			request = { op, limit: integer(first ?? "20", 1) };
			break;
		case "search":
			if (!first?.trim()) throw new Error(usage);
			request = { op, query: first, limit: integer(second ?? "20", 1) };
			break;
		case "history":
			request = { op, id: integer(first, 1), limit: integer(second ?? "20", 1) };
			break;
		case "read":
			if (second !== undefined) throw new Error(usage);
			request = { op, id: integer(first, 1) };
			break;
		case "attachment":
			request = { op, id: integer(first, 1), index: integer(second, 0) };
			break;
		case "denied":
			if (first !== undefined) throw new Error(usage);
			return printDenied();
		case "deny":
		case "undeny":
			if (second !== undefined) throw new Error(usage);
			return changeDenied(op === "deny", integer(first, 1));
		case "pause":
		case "resume":
		case "stop":
			if (second !== undefined) throw new Error(usage);
			return changeChat(op, integer(first, 1));
		case "reminders":
			if (second !== undefined) throw new Error(usage);
			return printReminders(first === undefined ? undefined : integer(first, 1));
		case "reminder-cancel":
			if (second !== undefined) throw new Error(usage);
			return cancelReminder(integer(first, 1));
		case "memory":
			if (second !== undefined) throw new Error(usage);
			return printMemory(first);
		case "kb":
			if (second !== undefined) throw new Error(usage);
			return printKb(integer(first ?? "3", 1));
		case "kb-run":
			if (first !== undefined) throw new Error(usage);
			return requestKbRun();
		case "memory-backfill":
			return backfillMemory(integer(first, 1), integer(second ?? "100", 1));
		case "memory-correct":
			if (!second?.trim() || second.length > 600 || privatePattern(second)) throw new Error("Provide a short fact without credentials or contact details");
			return editMemory(integer(first, 1), second.trim());
		case "memory-forget":
			if (second !== undefined) throw new Error(usage);
			return editMemory(integer(first, 1), null);
		default:
			throw new Error(usage);
	}
	const directory = op === "attachment" ? await downloadDirectory() : undefined;
	try {
		const child = connect(request, AbortSignal.timeout(op === "attachment" ? 180_000 : 30_000));
		const done = completion(child);
		const file = directory
			? await saveAttachment(child.stdout, directory)
			: await pipeline(child.stdout, process.stdout, { end: false });
		const error = await done;
		if (error) throw error;
		if (file) console.log(JSON.stringify(file));
	} catch (error) {
		if (directory) await rm(directory, { recursive: true, force: true });
		throw error;
	}
}

type Chat = { id: number; guid: string; name: string; group: boolean };

async function lookupChat(target: { chat_id: number } | { chat_guid: string }): Promise<Chat | null> {
	const child = connect({ op: "chat", ...target }, AbortSignal.timeout(30_000));
	const done = completion(child);
	let output = "";
	for await (const chunk of child.stdout.setEncoding("utf8")) output += chunk;
	const error = await done;
	if (error) throw error;
	return JSON.parse(output).chat;
}

async function printDenied() {
	using denylist = new ChatDenylist(loadConfig().dataDir);
	const chats = await Promise.all(denylist.list().map(async (guid) => {
		const chat = await lookupChat({ chat_guid: guid });
		return chat ? { id: chat.id, name: chat.name || undefined, group: chat.group } : { guid };
	}));
	console.log(JSON.stringify({ chats }));
}

async function changeDenied(deny: boolean, id: number) {
	const chat = await lookupChat({ chat_id: id });
	if (!chat) throw new Error("Chat not found");
	using denylist = new ChatDenylist(loadConfig().dataDir);
	denylist.set(chat.guid, deny);
	console.log(JSON.stringify({ status: deny ? "denied" : "restored", id: chat.id, name: chat.name || undefined, group: chat.group }));
}

function printStatus() {
	const path = inboxPath(loadConfig().dataDir);
	if (!existsSync(path)) return void console.log(JSON.stringify({ initialized: false }));
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const stream = db.prepare("SELECT cursor, received FROM stream WHERE id = 1").get();
		const pending = db.prepare("SELECT count(*) AS count FROM pending").get()?.count;
		const exists = (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
		const count = (table: "side_replies" | "side_memory_pending" | "side_chats" | "side_memory", condition = "") =>
			exists(table) ? db.prepare(`SELECT count(*) AS count FROM ${table} ${condition}`).get()?.count : 0;
		console.log(JSON.stringify({
			initialized: Boolean(stream), ...stream, pending,
			pendingReplies: count("side_replies"), pendingMemory: count("side_memory_pending"),
			enabledChats: count("side_chats", "WHERE enabled = 1"), pausedChats: count("side_chats", "WHERE enabled = 1 AND paused = 1"),
			memoryNotes: count("side_memory", "WHERE fact IS NOT NULL"),
		}));
	} finally {
		db.close();
	}
}

async function changeChat(action: ChatControl, id: number) {
	const chat = await lookupChat({ chat_id: id });
	if (!chat) throw new Error("Chat not found");
	using db = openInbox(loadConfig().dataDir);
	if (!transaction(db, () => controlChat(db, chat.guid, action))) throw new Error("Chat is not on the side-chat allowlist");
	console.log(JSON.stringify({ status: action, id, name: chat.name || undefined }));
}

async function printReminders(id?: number) {
	const chat = id === undefined ? undefined : await lookupChat({ chat_id: id });
	if (id !== undefined && !chat) throw new Error("Chat not found");
	using db = openInbox(loadConfig().dataDir);
	const reminders = db.prepare(`SELECT id AS messageId, chat, body, at FROM side_reminders
		WHERE attempt_at IS NULL AND (? IS NULL OR chat = ?) ORDER BY at, id`).all(chat?.guid ?? null, chat?.guid ?? null);
	console.log(JSON.stringify({ reminders: reminders.map((row) => ({ ...row, at: new Date(Number(row.at)).toISOString() })) }));
}

function cancelReminder(id: number) {
	using db = openInbox(loadConfig().dataDir);
	const canceled = db.prepare("DELETE FROM side_reminders WHERE id = ? AND attempt_at IS NULL").run(id).changes;
	console.log(JSON.stringify({ canceled: Boolean(canceled), messageId: id }));
}

/** Batches, counts and per-stretch outcomes with gists. No message text: what was filed is in <data>/capture/capture.jsonl. */
function printKb(limit: number) {
	using db = openInbox(loadConfig().dataDir);
	const runs = (db.prepare("SELECT id, started_at, finished_at, summary FROM kb_runs ORDER BY id DESC LIMIT ?").all(limit) as Record<string, unknown>[])
		.map((run) => ({
			id: run.id, started: new Date(Number(run.started_at)).toISOString(),
			finished: run.finished_at ? new Date(Number(run.finished_at)).toISOString() : null,
			summary: run.summary ? JSON.parse(String(run.summary)) : null,
			stretches: (db.prepare("SELECT key, chat_name, is_group, first_at, outcome, detail, pending, json_array_length(body) AS messages FROM kb_stretches WHERE run = ? ORDER BY first_at").all(Number(run.id)) as Record<string, unknown>[])
				.map((row) => ({ ...row, first_at: new Date(Number(row.first_at)).toISOString(), detail: row.detail ? JSON.parse(String(row.detail)) : null })),
		}));
	const pending = db.prepare("SELECT id, gist, created_at, updated_at, (SELECT count(*) FROM kb_stretches WHERE pending = kb_pending.id) AS stretches FROM kb_pending WHERE state = 'open'").all();
	const waiting = db.prepare("SELECT count(*) AS n FROM kb_inbox").get()?.n;
	console.log(JSON.stringify({ waiting, pending, runs }, null, 1));
}

function requestKbRun() {
	using db = openInbox(loadConfig().dataDir);
	db.prepare("INSERT INTO kb_control (id, requested) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET requested = 1").run();
	console.log(JSON.stringify({ status: "requested", note: "The watcher starts the batch within a minute." }));
}

function printMemory(query?: string) {
	using db = openInbox(loadConfig().dataDir);
	const notes = privateNotes(db, query?.trim());
	console.log(JSON.stringify({ notes }));
}

async function backfillMemory(id: number, limit: number) {
	if (limit > 100) throw new Error("Backfill limit is 100 messages per request");
	const chat = await lookupChat({ chat_id: id });
	if (!chat) throw new Error("Chat not found");
	const { dataDir } = loadConfig();
	using denied = new ChatDenylist(dataDir);
	using db = openInbox(dataDir);
	const state = chatState(db, chat.guid);
	if (!state?.enabled || denied.has(chat.guid)) throw new Error("Chat is not on the side-chat allowlist");
	const messages = await loadHistory(chat.guid, limit, AbortSignal.timeout(30_000));
	transaction(db, () => {
		const current = chatState(db, chat.guid);
		if (!current?.enabled || current.revision !== state.revision || denied.has(chat.guid)) throw new Error("Chat changed while loading history");
		const now = Date.now();
		for (const message of messages) {
			const body = memoryBody(message);
			if (body) queueMemory(db, chat.guid, message, body, now, true);
		}
	});
	console.log(JSON.stringify({ status: "queued", id }));
}

function editMemory(id: number, fact: string | null) {
	using db = openInbox(loadConfig().dataDir);
	transaction(db, () => {
		const row = db.prepare("SELECT chat FROM side_memory WHERE key = ? AND fact IS NOT NULL").get(id);
		if (!row) throw new Error("Saved note not found");
		db.prepare("UPDATE side_memory SET fact = ? WHERE key = ?").run(fact, id);
		db.prepare("UPDATE side_chats SET revision = revision + 1 WHERE chat = ?").run(row.chat!);
	});
	console.log(JSON.stringify({ status: fact === null ? "forgotten" : "corrected", id }));
}

async function saveAttachment(source: Readable, directory: string) {
	let header = Buffer.alloc(0);
	let metadata: { name: string; mime_type: string; size: number } | undefined;
	let size = 0;
	async function* bytes() {
		for await (let chunk of source as AsyncIterable<Buffer>) {
			if (!metadata) {
				const end = chunk.indexOf(10);
				header = Buffer.concat([header, end < 0 ? chunk : chunk.subarray(0, end)]);
				if (header.length > 4096) throw new Error("Invalid attachment response");
				if (end < 0) continue;
				const value = JSON.parse(header.toString());
				if (typeof value?.name !== "string" || typeof value.mime_type !== "string" || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > 250 * 1024 * 1024) throw new Error("Invalid attachment response");
				metadata = value;
				chunk = chunk.subarray(end + 1);
			}
			size += chunk.length;
			if (size > metadata!.size) throw new Error("Attachment exceeds its declared size");
			yield chunk;
		}
	}
	const temporary = join(directory, ".download");
	await pipeline(bytes(), createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
	if (!metadata || size !== metadata.size) throw new Error("Attachment is unavailable or incomplete. Check that it is downloaded in Messages on the Mac.");
	const name = basename(metadata.name).replace(/[^\w.-]/g, "_").slice(-120).replace(/^\.+/, "") || "attachment";
	const path = join(directory, name);
	await rename(temporary, path);
	return { ...metadata, path };
}

async function downloadDirectory() {
	const root = join(loadConfig().dataDir, "workspace", "apple-messages");
	await mkdir(root, { recursive: true, mode: 0o700 });
	return mkdtemp(join(root, "media-"));
}

main().catch((error) => {
	console.error(`nano-messages: ${error.message}`);
	process.exitCode = 1;
});
