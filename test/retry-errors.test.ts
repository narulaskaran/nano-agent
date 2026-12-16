import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { noMoreReplies, scriptedConversation } from "./helpers/scripted-session.ts";

test("an owner turn sends no error text when a transient model error recovers on retry", async () => {
	const nano = await scriptedConversation({ packs: "core" });
	nano.script([
		() => fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limit exceeded" }),
		() => fauxAssistantMessage(fauxText("Recovered cleanly.")),
	]);
	nano.say("check status");
	assert.equal(await nano.next(15_000), "Recovered cleanly.");
	await noMoreReplies(nano);
	await nano.conversation.dispose();
});

test("an owner turn sends one plain message, not the raw provider error, when retries are exhausted", async () => {
	const nano = await scriptedConversation({ packs: "core", env: { NANO_MODEL_RETRY_BASE_MS: "20" } });
	const calls: number[] = [];
	nano.script(
		[1, 2, 3, 4, 5].map((n) => () => {
			calls.push(n);
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: `429: {"message":"Provider returned HTTP 429. Check its settings and model ID."} ${n}` });
		}),
	);
	nano.say("still failing");
	const reply = await nano.next(15_000);
	assert.equal(calls.length, 5, "the first call and four retries");
	assert.match(reply, /rate-limited and still failing after retries/);
	assert.doesNotMatch(reply, /Provider returned|\{/);
	await noMoreReplies(nano);
	await nano.conversation.dispose();
});

test("an owner turn still shows a non-transient model error as it is", async () => {
	const nano = await scriptedConversation({ packs: "core", env: { NANO_MODEL_RETRY_BASE_MS: "20" } });
	nano.script([() => fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 invalid API key" })]);
	nano.say("hello");
	assert.match(await nano.next(15_000), /I hit an error talking to the model: 401 invalid API key/);
	await noMoreReplies(nano);
	await nano.conversation.dispose();
});

test("an owner turn still streams normal tool-call progress text and suppresses a transient retry error after it", async () => {
	const nano = await scriptedConversation({ packs: "core" });
	nano.script([
		() => fauxAssistantMessage([fauxText("Checking now."), fauxToolCall("bash", { command: "true" })], { stopReason: "toolUse" }),
		() => fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 overloaded" }),
		() => fauxAssistantMessage(fauxText("All done.")),
	]);
	nano.say("run check");
	assert.equal(await nano.next(15_000), "Checking now.");
	assert.equal(await nano.next(15_000), "All done.");
	await noMoreReplies(nano);
	await nano.conversation.dispose();
});
