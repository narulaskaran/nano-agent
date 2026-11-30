import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { applyCodexOp, CODEX_BASE_URL, parseCodexLogin, takeStagedOps } from "../lib/codex.mjs";
import { providerSecrets, publicProvider, publicSettings, runRole, saveProvider, saveRoles, testProvider } from "../lib/providers.mjs";
import { emptyStore } from "../lib/store.mjs";
import { roleFetch } from "../../../src/provider-client.ts";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";

const jwt = (claims) =>
	[{ alg: "none" }, claims].map((p) => Buffer.from(JSON.stringify(p)).toString("base64url")).concat("sig").join(".");
const access = (account = "acct-1", exp = Math.floor(Date.now() / 1000) + 3600) =>
	jwt({ exp, "https://api.openai.com/auth": { chatgpt_account_id: account } });
const refresh = "fixture-refresh-token-8841";
const codexCli = (token = access(), refreshToken = refresh) =>
	JSON.stringify({ OPENAI_API_KEY: null, tokens: { access_token: token, refresh_token: refreshToken, account_id: "acct-1" } });

function signedIn(token = access(), refreshToken = refresh) {
	const data = applyCodexOp(emptyStore(), { action: "import", provider: "codex", login: parseCodexLogin(codexCli(token, refreshToken)) });
	return applyCodexOp(data, { action: "assign", provider: "codex", role: "background", model: "gpt-6-luna" });
}

test("Codex CLI and Pi login files parse; errors name key paths, never values", () => {
	const fromCli = parseCodexLogin(codexCli());
	assert.equal(fromCli.accountId, "acct-1");
	assert.equal(fromCli.refresh, refresh);
	assert.ok(fromCli.expires > Date.now());
	const pi = parseCodexLogin(JSON.stringify({ "openai-codex": { type: "oauth", access: access("acct-2"), refresh, expires: 5 } }));
	assert.equal(pi.accountId, "acct-2");
	assert.equal(pi.expires, 5);
	const two = JSON.stringify({ a: { access: access(), refresh }, b: { access: access(), refresh } });
	assert.throws(() => parseCodexLogin(two), (e) => /a, b/.test(e.message) && !e.message.includes(refresh));
	assert.throws(() => parseCodexLogin("{}"), /No Codex login/);
	assert.throws(() => parseCodexLogin(JSON.stringify({ tokens: { access_token: "not-a-jwt", refresh_token: refresh } })), /not a JWT/);
});

test("logins stay out of public settings and are redacted; Nano sees the Codex catalog", () => {
	const data = signedIn();
	const provider = data.providers[0];
	assert.equal(JSON.stringify(publicProvider(provider)).includes(refresh), false);
	assert.equal(publicProvider(provider).hasKey, true);
	const settings = publicSettings(data);
	assert.equal(JSON.stringify(settings).includes(refresh), false);
	assert.equal(settings.providers[0].catalogProvider, "openai-codex");
	assert.deepEqual(settings.roles.background, { provider: "codex", model: "gpt-6-luna", voice: "", contextWindow: 272000, fallback: null });
	assert.ok(providerSecrets(data).includes(refresh));
	assert.ok(providerSecrets(data).includes(provider.oauth.access));
});

test("ChatGPT connections use the ChatGPT endpoint for chat only and keep their login when edited", async () => {
	const data = signedIn();
	const base = { id: "codex", format: "codex", baseUrl: CODEX_BASE_URL, cap_chat: "yes" };
	assert.throws(() => saveProvider(data, { ...base, baseUrl: "https://example.com/backend-api" }), /chat only/);
	assert.throws(() => saveProvider(data, { ...base, cap_tts: "yes" }), /chat only|does not support/);
	const edited = saveProvider(data, { ...base, name: "Renamed" });
	assert.equal(edited.providers.find((p) => p.id === "codex").oauth.refresh, refresh);
	assert.throws(() => saveRoles(edited, { decide_provider: "codex", decide_model: "gpt-6-luna" }), /typed decisions/);
	assert.match((await testProvider(edited.providers[0])).message, /Signed in/);
});

test("staged changes import, assign and unassign; only chat roles; files are consumed", () => {
	const data = signedIn();
	assert.throws(() => applyCodexOp(data, { action: "assign", provider: "codex", role: "decide", model: "x" }), /main and background/);
	assert.throws(() => applyCodexOp(emptyStore(), { action: "assign", provider: "codex", role: "main", model: "x" }), /Import a login/);
	const cleared = applyCodexOp(data, { action: "unassign", provider: "codex", role: "background" });
	assert.equal(cleared.roles.background, undefined);
	const dir = mkdtempSync(join(tmpdir(), "nano-codex-ops-"));
	try {
		writeFileSync(join(dir, "codex-op-1.json"), JSON.stringify({ action: "unassign", provider: "codex", role: "main" }), { mode: 0o600 });
		writeFileSync(join(dir, "codex-op-2.json"), "{", { mode: 0o600 });
		writeFileSync(join(dir, "codex-op-3.json"), "{}", { mode: 0o644 });
		const ops = takeStagedOps(dir);
		assert.equal(ops[0].op.action, "unassign");
		assert.ok(ops[1].error);
		assert.match(ops[2].error, /private file/);
		assert.deepEqual(readdirSync(dir), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("background work goes to /codex/responses with the login; an expiring login renews once", async () => {
	const stale = signedIn(access("acct-1", Math.floor(Date.now() / 1000) + 30));
	const calls = [];
	const saved = [];
	const fresh = access("acct-1");
	const request = async (provider, path, options) => {
		calls.push({ host: provider.baseUrl, path, headers: options.headers ?? {}, body: String(options.body ?? "") });
		if (path === "/oauth/token") {
			await new Promise((r) => setTimeout(r, 20));
			return { status: 200, contentType: "application/json", body: Buffer.from(JSON.stringify({ access_token: fresh, refresh_token: "next-refresh-token-1", expires_in: 3600 })) };
		}
		return { status: 200, contentType: "text/event-stream", body: Buffer.from("data: {}\n\n") };
	};
	const saveLogin = (id, login) => saved.push({ id, login });
	const payload = { model: "ignored", input: [], stream: true, api_key: "x" };
	await Promise.all([1, 2].map(() => runRole(stale, "background", payload, request, { saveLogin })));
	assert.equal(calls.filter((c) => c.path === "/oauth/token").length, 1);
	assert.equal(saved.length, 1);
	assert.equal(saved[0].login.refresh, "next-refresh-token-1");
	const renewal = calls.find((c) => c.path === "/oauth/token");
	assert.equal(renewal.host, "https://auth.openai.com");
	assert.match(renewal.body, /grant_type=refresh_token/);
	const sent = calls.filter((c) => c.path === "/codex/responses");
	assert.equal(sent.length, 2);
	for (const c of sent) {
		assert.equal(c.host, CODEX_BASE_URL);
		assert.equal(c.headers.authorization, `Bearer ${fresh}`);
		assert.equal(c.headers["chatgpt-account-id"], "acct-1");
		assert.equal(JSON.parse(c.body).model, "gpt-6-luna");
		assert.equal(JSON.parse(c.body).api_key, undefined);
	}
	const failed = async (p, path) => (path === "/oauth/token" ? { status: 401, contentType: "application/json", body: Buffer.from("{}") } : assert.fail("sent"));
	await assert.rejects(runRole(signedIn(access("acct-1", 1), "other-refresh-token-2"), "background", payload, failed), /Import a fresh Codex login/);
});

test("Pi's Codex client works through the vault socket with Nano's placeholder token", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "nano-codex-pi-"));
	const socket = join(dir, "test.sock");
	let received;
	const events = [
		{ type: "response.created", response: { id: "r1" } },
		{ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m1", role: "assistant", content: [] } },
		{ type: "response.output_text.delta", output_index: 0, delta: "hi" },
		{ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "hi" }] } },
		{ type: "response.completed", response: { id: "r1", status: "completed", usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } },
	];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			received = { path: req.url, body: JSON.parse(body) };
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
		});
	});
	await new Promise((resolve) => server.listen(socket, resolve));
	t.after(() => {
		server.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const placeholder = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "vault" } });
	const model = {
		id: "gpt-6-luna",
		name: "gpt-6-luna",
		provider: "nano-vault-background",
		api: "openai-codex-responses",
		baseUrl: "http://nano-vault/background",
		reasoning: true,
		input: ["text"],
		contextWindow: 272000,
		maxTokens: 1024,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const result = await streamSimple(
		model,
		{ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] },
		{ apiKey: placeholder, transport: "sse", fetch: roleFetch("background", socket) },
	).result();
	assert.equal(result.errorMessage, undefined);
	assert.equal(received.path, "/providers/run/background");
	assert.equal(received.body.model, "gpt-6-luna");
	assert.equal(result.stopReason, "stop");
	assert.equal(result.content.find((b) => b.type === "text")?.text, "hi");
});

test("a login shared with the Codex CLI is used until it expires and never renewed here", async () => {
	const imported = (exp) =>
		applyCodexOp(
			applyCodexOp(emptyStore(), { action: "import", provider: "shared", renew: false, login: parseCodexLogin(codexCli(access("acct-1", exp), "shared-refresh-3")) }),
			{ action: "assign", provider: "shared", role: "background", model: "gpt-6-luna" },
		);
	const paths = [];
	const request = async (p, path) => {
		paths.push(path);
		return { status: 200, contentType: "text/event-stream", body: Buffer.from("data: {}\n\n") };
	};
	await runRole(imported(Math.floor(Date.now() / 1000) + 3600), "background", { input: [] }, request);
	assert.deepEqual(paths, ["/codex/responses"]);
	await assert.rejects(runRole(imported(1), "background", { input: [] }, request), /renewed elsewhere/);
	assert.deepEqual(paths, ["/codex/responses"]);
});
