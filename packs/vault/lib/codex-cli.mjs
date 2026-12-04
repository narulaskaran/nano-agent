// `vault-codex`: operator commands for ChatGPT (Codex) subscription connections. Run as the vault user,
// for example `docker compose exec -T -u nano-vault nano vault-codex import codex < ~/.codex/auth.json`.
// It stages a change the daemon applies; nothing it prints contains a token.
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { OP_PREFIX, parseCodexLogin } from "./codex.mjs";
import { DEFAULT_VAULT_DIR } from "./paths.mjs";

const HELP = `vault-codex: ChatGPT (Codex) subscription logins, run as the vault user

  import <connection> [--no-renew] < auth.json
                                         save a login (Codex CLI ~/.codex/auth.json); creates the connection.
                                         --no-renew: the login stays shared with the Codex CLI, which keeps
                                         renewing it; import it again after each renewal
  assign <connection> <main|background> <model>
  unassign <connection> <main|background>`;

function fail(message) {
	console.error(`vault-codex: ${message}`);
	process.exit(1);
}

const [action, provider, ...rest] = process.argv.slice(2);
if (!action || ["help", "--help", "-h"].includes(action)) {
	console.log(HELP);
	process.exit(0);
}
const dir = resolve(process.env.NANO_VAULT_DIR || DEFAULT_VAULT_DIR);
let owner;
try {
	owner = statSync(dir).uid;
} catch {
	fail(`cannot read ${dir}; run this as the vault user`);
}
if (owner !== process.getuid()) fail("run this as the vault user (docker compose exec -u nano-vault ...)");
if (!provider) fail("name the connection, for example codex");

let op;
if (action === "import") {
	if (process.stdin.isTTY) fail("pipe the login file in on stdin");
	let login;
	try {
		const chunks = [];
		for await (const chunk of process.stdin) chunks.push(chunk);
		login = parseCodexLogin(Buffer.concat(chunks).toString("utf8"));
	} catch (error) {
		fail(error.message);
	}
	op = { action, provider, login, ...(rest.includes("--no-renew") ? { renew: false } : {}) };
} else if (action === "assign") op = { action, provider, role: rest[0], model: rest[1] };
else if (action === "unassign") op = { action, provider, role: rest[0] };
else fail(`unknown command ${action}\n${HELP}`);

const name = `${OP_PREFIX}${Date.now()}-${randomBytes(4).toString("hex")}.json`;
const tmp = join(dir, `.${name}.tmp`);
writeFileSync(tmp, JSON.stringify(op), { mode: 0o600 });
renameSync(tmp, join(dir, name));
const resultPath = join(dir, `${name}.result`);
const deadline = Date.now() + 15_000;
while (Date.now() < deadline) {
	let result;
	try {
		result = readFileSync(resultPath, "utf8");
	} catch {
		await new Promise((r) => setTimeout(r, 250));
		continue;
	}
	rmSync(resultPath, { force: true });
	if (result !== "ok") fail(result);
	console.log(action === "import" ? `Saved the ChatGPT login for ${provider}.` : `Updated ${rest[0]} for ${provider}.`);
	process.exit(0);
}
rmSync(join(dir, name), { force: true });
fail("the vault daemon did not pick up the change; is Nano running with the vault pack?");
