import assert from "node:assert/strict";
import { TaskManager } from "../../src/tasks.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Conversation, type ConversationOptions, StateStore } from "../../src/agent.ts";
import type { Channel } from "../../src/channel.ts";
import { type Config, loadConfig } from "../../src/config.ts";
import type { Transport } from "../../src/decide.ts";
import { Scheduler } from "../../src/scheduler.ts";
import { testDecider } from "./no-decision-model.ts";

/** Assert that the scripted conversation sends no further reply within `timeoutMs`. */
export async function noMoreReplies(nano: { next: (ms?: number) => Promise<string> }, timeoutMs = 1500): Promise<void> {
	await assert.rejects(nano.next(timeoutMs), /no reply/);
}

/** Text of every tool result in a model request, newest last. */
export function toolResults(context: { messages: readonly unknown[] }): string[] {
	return context.messages
		.filter((m): m is { role: "toolResult"; content: { type: string; text?: string }[] } => (m as { role?: string }).role === "toolResult")
		.map((m) => m.content.map((c) => c.text ?? "").join(""));
}

/**
 * A Nano conversation as the stdin channel runs it, with a scripted model instead of a real one.
 * Replies the agent sends are collected in `sent`; `next()` resolves with the next one.
 */
export async function scriptedConversation(options: { packs: string; env?: Record<string, string>; dataDir?: string; tokensPerSecond?: number; decisionTransport?: Transport; reasoning?: boolean; capture?: ConversationOptions["capture"]; outbound?: ConversationOptions["outbound"] }) {
	const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "nano-test-"));
	const faux = fauxProvider({ provider: "faux", models: [{ id: "scripted", reasoning: options.reasoning }], tokensPerSecond: options.tokensPerSecond });
	const config: Config = loadConfig({
		NANO_CHANNEL: "stdin",
		NANO_DATA_DIR: dataDir,
		NANO_PACKS: options.packs,
		NANO_MODEL: "faux/scripted",
		NANO_THINKING: "off",
		// The router runs only when a test gives it a decision transport.
		NANO_ROUTER: options.decisionTransport ? "on" : "off",
		...options.env,
	});
	const runtime = await ModelRuntime.create({ authPath: join(dataDir, "pi", "auth.json"), modelsPath: null, refreshOnCreate: false });
	runtime.registerNativeProvider(faux.provider);

	const sent: string[] = [];
	const waiters: ((text: string) => void)[] = [];
	const channel: Channel = {
		async start() {},
		async send(_space, text) {
			const waiter = waiters.shift();
			if (waiter) waiter(text);
			else sent.push(text);
		},
		async sendFile() {},
		async typing() {},
		async stop() {},
	};
	const scheduler = new Scheduler(config, { send: async () => {}, task: async () => {}, background: async () => {} }, { decider: testDecider(dataDir) });
	const tasks = new TaskManager({
		path: join(dataDir, "tasks.json"),
		maxConcurrent: 1,
		timeoutMs: 60_000,
		runner: async () => ({ text: "", files: [] }),
		handBack: async () => {},
	});
	const conversation = new Conversation("stdin", config, channel, new StateStore(dataDir), runtime, scheduler, tasks, {
		decider: options.decisionTransport ? testDecider(dataDir, options.decisionTransport) : undefined,
		capture: options.capture,
		outbound: options.outbound,
	});
	return {
		config,
		dataDir,
		channel,
		conversation,
		script(steps: FauxResponseStep[]) {
			faux.setResponses(steps);
		},
		say(text: string) {
			conversation.receive({ spaceId: "stdin", senderId: "stdin", messageId: `m-${Date.now()}`, text, files: [] });
		},
		next(timeoutMs = 20_000): Promise<string> {
			const ready = sent.shift();
			if (ready !== undefined) return Promise.resolve(ready);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("no reply from the agent")), timeoutMs);
				waiters.push((text) => {
					clearTimeout(timer);
					resolve(text);
				});
			});
		},
		pending: () => faux.getPendingResponseCount(),
	};
}
