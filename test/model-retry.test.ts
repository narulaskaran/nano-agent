import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { completeText, retryPolicy } from "../src/models.ts";

const env = (extra: Record<string, string> = {}) => ({ NANO_CHANNEL: "stdin", NANO_DATA_DIR: mkdtempSync(join(tmpdir(), "nano-retry-")), NANO_MODEL: "faux/scripted", ...extra });

async function scripted(steps: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0]) {
	const dir = mkdtempSync(join(tmpdir(), "nano-retry-rt-"));
	const faux = fauxProvider({ provider: "faux", models: [{ id: "scripted" }] });
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
	runtime.registerNativeProvider(faux.provider);
	faux.setResponses(steps);
	const model = runtime.getModel("faux", "scripted");
	assert.ok(model);
	return { runtime, model, faux };
}

test("the default backoff waits 2, 4, 8 and 16 seconds, about 30 s in all", () => {
	const policy = retryPolicy(loadConfig(env()));
	assert.deepEqual(policy, { enabled: true, maxRetries: 4, baseDelayMs: 2000 });
	assert.equal(retryPolicy(loadConfig(env({ NANO_MODEL_RETRIES: "0" }))).enabled, false);
});

test("a one-shot call rides out a burst of 429s", async () => {
	const rateLimited = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "429: Provider returned HTTP 429. Check its settings and model ID." });
	const { runtime, model } = await scripted([rateLimited, rateLimited, rateLimited, () => fauxAssistantMessage(fauxText("ok"))]);
	const reply = await completeText(runtime, model, "system", ["hi"], {}, { enabled: true, maxRetries: 4, baseDelayMs: 5 });
	assert.deepEqual(reply, { text: "ok", error: undefined });
});

test("a one-shot call gives up after its retries and fails at once on a lasting error", async () => {
	const rateLimited = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 too many requests" });
	const policy = { enabled: true, maxRetries: 2, baseDelayMs: 5 };
	const burst = await scripted([rateLimited, rateLimited, rateLimited, () => fauxAssistantMessage(fauxText("too late"))]);
	assert.match((await completeText(burst.runtime, burst.model, undefined, ["hi"], {}, policy)).error ?? "", /429/);

	let calls = 0;
	const lasting = await scripted([() => (calls++, fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 invalid API key" })), () => fauxAssistantMessage(fauxText("never"))]);
	assert.match((await completeText(lasting.runtime, lasting.model, undefined, ["hi"], {}, policy)).error ?? "", /401/);
	assert.equal(calls, 1);
});

test("a one-shot call stops waiting when it is cancelled", async () => {
	const rateLimited = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 overloaded" });
	const { runtime, model } = await scripted([rateLimited, () => fauxAssistantMessage(fauxText("never"))]);
	const abort = new AbortController();
	const started = Date.now();
	setTimeout(() => abort.abort(), 50);
	const reply = await completeText(runtime, model, undefined, ["hi"], { signal: abort.signal }, { enabled: true, maxRetries: 4, baseDelayMs: 10_000 });
	assert.ok(Date.now() - started < 5_000);
	assert.equal(reply.text, "");
});
