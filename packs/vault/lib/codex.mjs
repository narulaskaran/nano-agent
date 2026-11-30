// ChatGPT (Codex) subscription logins. The daemon holds the OAuth tokens, renews them and adds the
// Codex headers; the agent only ever sends a request body.
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

export const CODEX_BASE_URL = "https://chatgpt.com/backend-api";
// Codex CLI's public OAuth client, the one its `codex login` tokens are issued to.
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TOKEN_HOST = { baseUrl: "https://auth.openai.com", format: "form", local: false };
const ACCOUNT_CLAIM = "https://api.openai.com/auth";
// Renew this long before the access token expires.
const MARGIN_MS = 5 * 60 * 1000;

function claims(token) {
	const parts = String(token).split(".");
	if (parts.length !== 3) throw new Error("The access token is not a JWT.");
	try {
		return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
	} catch {
		throw new Error("The access token is not a JWT.");
	}
}

function fromTokens(access, refresh, expires) {
	if (typeof access !== "string" || typeof refresh !== "string" || !access || !refresh)
		throw new Error("The login has no access and refresh token.");
	const payload = claims(access);
	const accountId = payload?.[ACCOUNT_CLAIM]?.chatgpt_account_id;
	if (!accountId) throw new Error("The access token has no ChatGPT account.");
	const expiresAt = Number(expires) || Number(payload.exp) * 1000 || 0;
	return { access, refresh, expires: expiresAt, accountId: String(accountId) };
}

/**
 * Read a saved login: Codex CLI's `auth.json` (`tokens.access_token` / `refresh_token`) or a Pi OAuth
 * credential (`access` / `refresh` / `expires`), at the top level or under one key such as
 * `openai-codex`. Errors name key paths only, never values.
 */
export function parseCodexLogin(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error("The login file is not JSON.");
	}
	const found = [];
	const visit = (node, path, depth) => {
		if (!node || typeof node !== "object" || Array.isArray(node) || depth > 4) return;
		if (typeof node.access_token === "string" && typeof node.refresh_token === "string")
			found.push({ path, login: () => fromTokens(node.access_token, node.refresh_token) });
		else if (typeof node.access === "string" && typeof node.refresh === "string")
			found.push({ path, login: () => fromTokens(node.access, node.refresh, node.expires) });
		else for (const [key, value] of Object.entries(node)) visit(value, path ? `${path}.${key}` : key, depth + 1);
	};
	visit(parsed, "", 0);
	const codex = found.filter((f) => !f.path || /codex|openai|chatgpt|tokens/i.test(f.path));
	const pick = codex.length === 1 ? codex : found;
	if (pick.length !== 1)
		throw new Error(
			pick.length ? `The file holds several logins (${pick.map((f) => f.path || "top level").join(", ")}); pass one.` : "No Codex login found in the file.",
		);
	return pick[0].login();
}

// Operator changes, staged as files in the vault directory by `vault-codex` (run as the vault user) and
// applied by the daemon. The agent cannot write there, so it cannot sign in or reassign roles this way.
export const OP_PREFIX = "codex-op-";

/** Staged operations, oldest first. Each file is removed once read, valid or not. */
export function takeStagedOps(dir, { list = readdirSync } = {}) {
	const ops = [];
	for (const name of list(dir).filter((n) => n.startsWith(OP_PREFIX) && n.endsWith(".json")).sort()) {
		const path = join(dir, name);
		try {
			const st = lstatSync(path);
			if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0) throw new Error("A staged Codex change must be a private file owned by the vault user.");
			ops.push({ name, op: JSON.parse(readFileSync(path, "utf8")) });
		} catch (error) {
			ops.push({ name, error: error.message });
		} finally {
			rmSync(path, { force: true });
		}
	}
	return ops;
}

/** Apply one staged change: `import` saves a login (creating the connection), `assign` / `unassign` set a chat role. */
export function applyCodexOp(data, op) {
	const providers = data.providers ?? [];
	const id = String(op?.provider ?? "");
	if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new Error("Invalid connection name.");
	const existing = providers.find((p) => p.id === id);
	if (op.action === "import") {
		if (existing && existing.format !== "codex") throw new Error(`${id} is not a ChatGPT connection.`);
		const login = { ...fromTokens(op.login?.access, op.login?.refresh, op.login?.expires), ...(op.renew === false ? { renew: false } : {}) };
		const provider = existing
			? { ...existing, oauth: login }
			: { id, name: "ChatGPT (Codex)", baseUrl: CODEX_BASE_URL, format: "codex", local: false, capabilities: ["chat"], key: "", authHeader: "Authorization", authPrefix: "Bearer ", oauth: login };
		return { ...data, providers: [...providers.filter((p) => p.id !== id), provider] };
	}
	const role = String(op.role ?? "");
	if (!["main", "background"].includes(role)) throw new Error("Only the main and background roles can use a ChatGPT connection.");
	if (op.action === "unassign") {
		const roles = { ...(data.roles ?? {}) };
		if (roles[role]?.provider === id) delete roles[role];
		return { ...data, roles };
	}
	if (op.action === "assign") {
		if (!existing?.oauth) throw new Error(`Import a login for ${id} first.`);
		const model = String(op.model ?? "").trim();
		if (!/^[A-Za-z0-9._:-]{1,200}$/.test(model)) throw new Error("Invalid model ID.");
		return { ...data, roles: { ...(data.roles ?? {}), [role]: { provider: id, model, voice: "", contextWindow: 272000, fallback: null } } };
	}
	throw new Error("Unknown Codex change.");
}

const renewing = new Map();
// The newest login per connection, in case a caller still holds a store snapshot from before a renewal.
const latest = new Map();

/**
 * A current login for a Codex connection. One renewal per connection at a time: refresh tokens rotate,
 * so two concurrent renewals would leave one of them signed out.
 */
export async function currentLogin(provider, { request, save, now = Date.now }) {
	// Only a renewal of this very login counts; a newly imported login always wins.
	const known = latest.get(provider.id);
	const login = known && provider.oauth?.refresh && known.from === provider.oauth.refresh ? known.login : provider.oauth;
	if (!login?.access) throw new Error("This ChatGPT connection is not signed in. Import a Codex login first.");
	if (login.expires > now() + MARGIN_MS) return login;
	// A login shared with the Codex CLI is renewed by the CLI only; renewing here would sign the CLI out.
	if (login.renew === false) throw new Error("This ChatGPT login has expired and is renewed elsewhere. Import it again after the Codex CLI renews it.");
	if (!renewing.has(provider.id)) {
		const run = renew(login, request)
			.then((next) => {
				latest.set(provider.id, { from: provider.oauth.refresh, login: next });
				save(provider.id, next);
				return next;
			})
			.finally(() => renewing.delete(provider.id));
		renewing.set(provider.id, run);
	}
	return renewing.get(provider.id);
}

async function renew(login, request) {
	const response = await request(TOKEN_HOST, "/oauth/token", {
		method: "POST",
		contentType: "application/x-www-form-urlencoded",
		body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: login.refresh, client_id: CLIENT_ID }).toString(),
	});
	if (response.status < 200 || response.status >= 300)
		throw new Error(`Renewing the ChatGPT login failed: HTTP ${response.status}. Import a fresh Codex login.`);
	let body;
	try {
		body = JSON.parse(response.body);
	} catch {
		throw new Error("Renewing the ChatGPT login returned invalid JSON.");
	}
	const expires = Number(body.expires_in) > 0 ? Date.now() + Number(body.expires_in) * 1000 : undefined;
	return fromTokens(body.access_token, body.refresh_token ?? login.refresh, expires);
}

export function codexHeaders(login) {
	return {
		authorization: `Bearer ${login.access}`,
		"chatgpt-account-id": login.accountId,
		originator: "pi",
		"OpenAI-Beta": "responses=experimental",
		accept: "text/event-stream",
	};
}
