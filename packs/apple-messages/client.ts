import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable } from "node:stream";

export interface Cursor {
	generation: string;
	cursor: number;
}

export interface Message {
	id: number;
	chat_guid?: string;
	chat_id: number;
	sender?: string;
	sender_name?: string;
	is_from_me: boolean;
	created_at?: string;
	text?: string;
	chat_name?: string;
	is_group?: boolean;
	participants?: string[];
	attachments: ({ mime_type?: string; transfer_name?: string; missing?: boolean; is_sticker?: boolean; total_bytes?: number } | null)[];
}

export function connect(request: { op: string; [key: string]: unknown }, signal: AbortSignal): ChildProcessWithoutNullStreams {
	const config = process.env.NANO_APPLE_MESSAGES_SSH_CONFIG;
	if (!config) throw new Error("Set NANO_APPLE_MESSAGES_SSH_CONFIG to the bridge SSH config file");
	const child = spawn("ssh", ["-F", config, "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10",
		"-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2", "nano-messages"], { signal });
	child.stdin.on("error", () => {});
	const frame = JSON.stringify(request) + "\n";
	if (request.op === "watch") child.stdin.write(frame);
	else child.stdin.end(frame);
	return child;
}

/**
 * Lines of a stream, split on "\n" only. readline also splits on U+2028 and U+2029, which iMessage text can contain
 * and JSON allows unescaped, so it cuts one frame in two and the half no longer parses.
 */
export async function* newlineLines(stream: Readable): AsyncGenerator<string> {
	let rest = "";
	stream.setEncoding("utf8");
	for await (const chunk of stream as AsyncIterable<string>) {
		rest += chunk;
		for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
			const line = rest.slice(0, end).replace(/\r$/, "");
			rest = rest.slice(end + 1);
			if (line) yield line;
		}
	}
	if (rest.trim()) yield rest;
}

export function completion(child: ChildProcessWithoutNullStreams): Promise<Error | undefined> {
	const diagnostics: Buffer[] = [];
	let size = 0;
	child.stderr.on("data", (chunk: Buffer) => {
		if (size < 1024) diagnostics.push(chunk.subarray(0, 1024 - size));
		size += chunk.length;
	});
	return new Promise((resolve) => {
		child.once("error", resolve);
		child.once("close", (status) => resolve(status === 0 ? undefined : new Error(Buffer.concat(diagnostics).toString().trim() || `SSH bridge exited (${status})`)));
	});
}

/** One read-only request to the guest bridge that answers with a single JSON document. */
export async function ask(request: { op: string; [key: string]: unknown }, signal: AbortSignal): Promise<unknown> {
	const child = connect(request, signal);
	const done = completion(child);
	let output = "";
	child.stdout.setEncoding("utf8");
	for await (const chunk of child.stdout) output += chunk;
	const error = await done;
	if (error) throw error;
	return JSON.parse(output);
}

/** Reads the chat's history from the guest with the bridge's existing chat and history requests. */
export async function loadHistory(chat: string, limit: number, signal: AbortSignal): Promise<Message[]> {
	const found = (await ask({ op: "chat", chat_guid: chat }, signal)) as { chat?: { id?: number } | null };
	const id = found.chat?.id;
	if (!Number.isSafeInteger(id)) throw new Error("Chat not found for message context");
	const { messages } = (await ask({ op: "history", id, limit }, signal)) as { messages: Message[] };
	if (!Array.isArray(messages)) throw new Error("Invalid Messages history response");
	return messages;
}

/** Delivers one approved reply through the guest. Never retry a failure with an unknown outcome. */
export async function sendReply(chatGuid: string, text: string, signal: AbortSignal): Promise<void> {
	const child = connect({ op: "send", chat_guid: chatGuid, text }, signal);
	const done = completion(child);
	child.stdout.resume();
	const error = await done;
	if (error) throw error;
}

/** One image attachment as a JPEG, converted on the Mac. Undefined when the bridge or Messages cannot provide it. */
export async function fetchImage(id: number, index: number, signal: AbortSignal, maxBytes = 8 * 1024 * 1024): Promise<{ data: Buffer; mimeType: string } | undefined> {
	const child = connect({ op: "image", id, index }, signal);
	const done = completion(child);
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > maxBytes + 4096) {
			child.kill();
			break;
		}
		chunks.push(chunk);
	}
	const error = await done;
	if (error || size > maxBytes + 4096) return undefined;
	const all = Buffer.concat(chunks);
	const end = all.indexOf(10);
	if (end < 0) return undefined;
	const header = JSON.parse(all.subarray(0, end).toString()) as { mime_type?: unknown; size?: unknown };
	const data = all.subarray(end + 1);
	if (typeof header.mime_type !== "string" || !header.mime_type.startsWith("image/") || header.size !== data.length || !data.length) return undefined;
	return { data, mimeType: header.mime_type };
}

export type ContactBook = Map<string, string>;

/** The key a phone number or email is looked up by: the last ten digits of a number, or a lowercased email. */
export function handleKey(handle: string): string | undefined {
	const value = handle.trim().toLowerCase();
	if (value.includes("@")) return value;
	const digits = value.replace(/\D/g, "");
	return digits.length >= 7 ? digits.slice(-10) : undefined;
}

/** Adds people to a contact book. An earlier source wins for a handle. */
export function addContacts(book: ContactBook, contacts: unknown): void {
	for (const person of (Array.isArray(contacts) ? contacts : []) as { name?: unknown; handles?: unknown }[]) {
		if (typeof person?.name !== "string" || !person.name.trim() || !Array.isArray(person.handles)) continue;
		for (const handle of person.handles) {
			const key = typeof handle === "string" ? handleKey(handle) : undefined;
			if (key && !book.has(key)) book.set(key, person.name.trim().slice(0, 120));
		}
	}
}

/** Names from the Mac's Contacts, keyed by handleKey. Empty when the bridge has no contacts support or no cards. */
export async function loadContacts(signal: AbortSignal): Promise<ContactBook> {
	const book: ContactBook = new Map();
	const { contacts } = (await ask({ op: "contacts" }, signal)) as { contacts?: unknown };
	addContacts(book, contacts);
	return book;
}
