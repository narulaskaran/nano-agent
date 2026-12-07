import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { scriptedConversation } from "./helpers/scripted-session.ts";

async function noMoreReplies(nano: { next: (ms?: number) => Promise<string> }) {
	await assert.rejects(nano.next(1500), /no reply/);
}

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

test("an owner turn sends at most one error text when retries are exhausted", async () => {
	const nano = await scriptedConversation({ packs: "core" });
	nano.script([
		() => fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limit attempt 1" }),
		() => fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limit attempt 2" }),
		() => fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limit attempt 3" }),
		() => fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limit final" }),
	]);
	nano.say("still failing");
	const reply = await nano.next(25_000);
	assert.match(reply, /I hit an error talking to the model: 429 rate limit final/);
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
