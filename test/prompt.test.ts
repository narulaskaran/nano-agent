import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { buildSystemPrompt } from "../src/prompt.ts";

test("SOUL.md is optional and is reread for conversation prompts only", (t) => {
	const dataDir = mkdtempSync(join(tmpdir(), "nano-prompt-"));
	t.after(() => rmSync(dataDir, { recursive: true, force: true }));
	const config = loadConfig({ NANO_CHANNEL: "stdin", NANO_DATA_DIR: dataDir, NANO_PACKS: "core" });
	const soulFile = join(dataDir, "SOUL.md");
	const preference = "Use dry humor in casual chats.";
	writeFileSync(join(dataDir, "LOCAL.md"), "Google access is read-only.");
	const defaultPrompt = buildSystemPrompt(config);
	assert.ok(!defaultPrompt.includes("## Owner's voice preferences"));

	writeFileSync(soulFile, "  \n");
	assert.equal(buildSystemPrompt(config), defaultPrompt);

	writeFileSync(soulFile, preference + "\n");
	const conversation = buildSystemPrompt(config);
	assert.ok(conversation.includes("## Owner's voice preferences\n" + preference));
	assert.ok(conversation.includes("Google access is read-only."));
	assert.ok(!buildSystemPrompt(config, { private: false }).includes(preference));
	assert.ok(!buildSystemPrompt(config, { private: true }).includes(preference));
});

test("the KB's INDEX.md and WORKFLOW.md are loaded into every prompt, capped", (t) => {
	const dataDir = mkdtempSync(join(tmpdir(), "nano-prompt-"));
	t.after(() => rmSync(dataDir, { recursive: true, force: true }));
	const config = loadConfig({ NANO_CHANNEL: "stdin", NANO_DATA_DIR: dataDir, NANO_PACKS: "core" });
	assert.ok(!buildSystemPrompt(config).includes("## Knowledge base start"));

	writeFileSync(join(config.kbDir, "INDEX.md"), "# Knowledge Index\n- [travel/](travel/index.md) — trips\n");
	const prompt = buildSystemPrompt(config);
	assert.ok(prompt.includes("### INDEX.md\n# Knowledge Index"));
	assert.ok(!prompt.includes("### WORKFLOW.md"));

	writeFileSync(join(config.kbDir, "WORKFLOW.md"), "x".repeat(5000) + "TAIL");
	const capped = buildSystemPrompt(config);
	assert.ok(!capped.includes("TAIL"));
	assert.ok(capped.includes("(cut here; read WORKFLOW.md for the rest)"));
});
