// `browser`: a headless Chromium for the agent's shell.
//
// The first command starts a small daemon that owns one persistent browser profile, so
// element refs from `snapshot` stay valid across separate shell calls. The daemon exits
// after NANO_BROWSER_IDLE_MINUTES without commands. Card data never passes through the
// model: `{{card.*}}` placeholders are resolved here from an approved Link spend request,
// typed into the page, and scrubbed from everything this tool prints.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createJsonSocketServer, exitWhenFlushed, formatSocketError, socketCall, vaultControlled } from "../../vault/lib/client.mjs";
import { VAULT_SOCKET } from "../../vault/lib/paths.mjs";

const SELF = fileURLToPath(import.meta.url);
const INSTALL = process.env.NANO_BROWSER_HOME || "/opt/nano-browser";
const DATA = resolve(process.env.NANO_DATA_DIR || join(process.env.HOME || tmpdir(), ".nano"));
const STATE = resolve(process.env.NANO_BROWSER_DIR || join(DATA, "browser"));
const PROFILE = join(STATE, "profile");
const SHOTS = join(STATE, "screenshots");
const SOCKET = join(tmpdir(), `nano-browser-${createHash("sha256").update(STATE).digest("hex").slice(0, 10)}.sock`);
const idleMinutes = Number(process.env.NANO_BROWSER_IDLE_MINUTES?.trim() || 15);
if (!Number.isFinite(idleMinutes) || idleMinutes < 0) throw new Error("NANO_BROWSER_IDLE_MINUTES must be zero or a positive number");
const IDLE_MS = idleMinutes * 60_000; // Zero disables automatic closing; explicit close still works.
const MAX_OUTPUT = 15_000;
const DEFAULT_SNAP_MAX = 6000;
const DEFAULT_NAV_SETTLE_MS = 1500;
const DEFAULT_ACT_SETTLE_MS = 800;
const BOOLEAN_FLAGS = ["full", "force", "slow", "submit", "verify-digits", "all", "clear", "snap"];
const SNAP_COMMANDS = new Set(["open", "click", "type", "select", "check", "uncheck", "press", "scroll", "wait", "back", "forward", "reload", "login", "batch"]);
export const BATCH_ALLOWED = new Set(["open", "click", "type", "insert", "press", "select", "check", "uncheck", "scroll", "wait", "login", "snapshot", "text"]);

const HELP = `browser: headless Chromium with a persistent profile (${PROFILE})

Pages
  open <url> [--settle ms] [--snap] [--snap-max N]   go to a URL in the current tab
  snapshot [-i] [--max N] [--grep text] [ref]        accessibility tree with refs (e5, f1e3 = inside an iframe);
                                                     -i: interactive only; --grep: keep matching lines + context
  text [--max N] [ref]           visible text of the page or one element
  screenshot [path] [--full] [--ref R]   PNG (default under ${SHOTS}); prints the path
  frames                         list frames (iframes) with their URLs
  tabs | tab <n> | tab new [url] | tab close [n]
  back | forward | reload        accepts [--settle ms] [--snap] [--snap-max N]
  wait <ms> | wait <text> | wait --url <part> | wait --gone <text>   accepts [--snap] [--snap-max N]

Acting (targets are refs from the latest snapshot, or Playwright selectors such as "text=Pay" or "#email")
  click <target> [--force] [--settle ms] [--snap] [--snap-max N]
  type <target> <text> [--slow] [--submit] [--verify-digits] [--settle ms] [--snap] [--snap-max N]
                                 replace the field's content; --slow types key by key
  insert <text>                  insert text into the focused element as trusted input (CDP Input.insertText)
  press <key> [--settle ms] [--snap] [--snap-max N]  Enter, Tab, Escape, ArrowDown, ...
  select <target> <value>... [--snap] [--snap-max N] choose option(s) by value or label
  check <target> | uncheck <target>                  accepts [--snap] [--snap-max N]
  scroll [down|up|top|bottom|<target>] [--snap] [--snap-max N]
  batch <json|-> [--spend-request <lsrq_...>] [--snap] [--snap-max N]
                                 run a JSON array of command argv arrays in sequence (use "-" to read stdin);
                                 stops on first error. Allowed: open, click, type, insert, press, select,
                                 check, uncheck, scroll, wait, login, snapshot, text
  eval <js> [--frame <n|url part>]   evaluate a JS expression in the page or a frame

Options
  --snap                         append a compact interactive snapshot (-i) separated by "\\n--- snapshot ---\\n"
  --snap-max <N>                 character cap for --snap output (default ${DEFAULT_SNAP_MAX})
  --settle <ms>                  override post-action networkidle wait (default ${DEFAULT_NAV_SETTLE_MS}ms nav, ${DEFAULT_ACT_SETTLE_MS}ms action)

Payments
  --spend-request <lsrq_...>     with type, insert, select, batch and webmcp call: fill {{card.number}} {{card.exp}} (MM/YY)
                                 {{card.exp_month}} {{card.exp_year}} {{card.exp_yy}} {{card.cvc}} {{card.name}}
                                 {{card.line1}} {{card.line2}} {{card.city}} {{card.state}} {{card.postal_code}}
                                 {{card.country}} from the approved Link spend request, never printed
  webmcp list                    WebMCP tools the page exposes (name, description, input schema)
  webmcp call <tool> <json>      invoke a WebMCP tool as an agent
  lpt detect                     look for Stripe's Link Pay Token block (.AiAgentPaymentSteering)
  lpt fill <lsrq_...>            put the approved request's Link Pay Token into that block

Diagnosing
  network [--all] [--grep text] [--last N] [--clear]
                                 what the page's own requests did: status, method, host and path (query values
                                 are dropped), and a short redacted body for fetch/XHR calls. Default: errors,
                                 failed requests, and payment-looking calls. Use it when a submit does nothing

Session
  status | close`;

// ---------------------------------------------------------------------------------------
// Pure helpers (exported for tests)

function luhn(digits) {
	let sum = 0;
	for (let i = 0; i < digits.length; i++) {
		let d = Number(digits[digits.length - 1 - i]);
		if (i % 2 === 1) {
			d *= 2;
			if (d > 9) d -= 9;
		}
		sum += d;
	}
	return sum % 10 === 0;
}

const CVC_LINE = /^(\s*-\s*textbox\s+"[^"]*(?:cvc|cvv|csc|security|verification)[^"]*"[^:\n]*:\s*)\S.*$/gim;
const CVC_VALUE = /((?:cvc|cvv|cvn|csc|security code|card code)[^\n\d]{0,40}?)\b\d{3,4}\b/gi;
/** Inputs masked in every screenshot, in every frame: card number, expiry and security code fields. */
const CARD_INPUTS =
	'input[autocomplete^="cc-"], input[name*="card" i], input[name*="cvc" i], input[name*="cvv" i], input[name*="exp" i]';

/** Hide card numbers (Luhn-valid 13-19 digits), security codes and known secrets. */
export function redact(text, secrets = [], options = {}) {
	const minLength = options.minLength ?? 8;
	let out = String(text);
	const list = [...new Set([...secrets].map((secret) => String(secret ?? "")).filter((secret) => secret.length >= minLength))];
	list.sort((a, b) => b.length - a.length);
	for (const secret of list) out = out.split(secret).join("[redacted]");
	out = out.replace(/\b\d(?:[ -]?\d){12,18}\b/g, (match) => {
		const digits = match.replace(/\D/g, "");
		return luhn(digits) ? `[card •••• ${digits.slice(-4)}]` : match;
	});
	return out.replace(CVC_LINE, "$1[redacted]").replace(CVC_VALUE, "$1[redacted]");
}

const PLACEHOLDER = /\{\{\s*card\.([a-z0-9_]+)\s*\}\}/g;

export function hasPlaceholders(text) {
	return new RegExp(PLACEHOLDER.source).test(String(text));
}

/** Values a `{{card.<field>}}` placeholder can name, from a Link spend request's `card` object. */
export function cardFields(card) {
	const month = String(card.exp_month ?? "").padStart(2, "0");
	const year = String(card.exp_year ?? "");
	if (!/^(0[1-9]|1[0-2])$/.test(month) || !/^(\d{2}|\d{4})$/.test(year)) {
		throw new Error("the Link card has missing or invalid expiry metadata; no payment field was filled");
	}
	const yy = year.slice(-2);
	const billing = card.billing_address ?? {};
	return {
		number: String(card.number ?? ""),
		cvc: String(card.cvc ?? ""),
		exp_month: month,
		exp_year: year.length === 2 ? `20${year}` : year,
		exp_yy: yy,
		exp: `${month}/${yy}`,
		name: billing.name ?? "",
		line1: billing.line1 ?? "",
		line2: billing.line2 ?? "",
		city: billing.city ?? "",
		state: billing.state ?? "",
		postal_code: billing.postal_code ?? "",
		country: billing.country ?? "",
	};
}

/** Confirm that a formatted payment input retained the secret, without returning it. */
const MASK_CHARS = /[•*●·∗]/;

/**
 * Does a field's displayed value hold `digits`? Hosted card fields often mask what was typed
 * (PayPal shows "•••• •••• •••• 0061"), so a masked value counts when it has the right length
 * and its visible trailing digits match. Returns a description of the field's shape, never its text.
 */
export function numericFieldHolds(shown, digits) {
	const text = String(shown ?? "");
	const shownDigits = text.replace(/\D/g, "");
	const compact = text.replace(/[\s/-]/g, "");
	const masked = MASK_CHARS.test(text);
	const shape = `field shows ${compact.length} of ${digits.length} characters, ${shownDigits.length} readable digits, ${masked ? "masked" : "not masked"}`;
	if (shownDigits === digits) return { ok: true, shape };
	if (masked && compact.length === digits.length && digits.endsWith(shownDigits)) return { ok: true, shape };
	return { ok: false, shape };
}

export async function fillNumericPaymentField(field, value, slow = false) {
	if (!/^[\d\s/]+$/.test(value)) throw new Error("invalid numeric payment field data");
	const digits = value.replace(/\D/g, "");
	if (!digits) throw new Error("missing numeric payment field data");
	const check = async () => numericFieldHolds(await field.inputValue(), digits);
	if (slow) {
		await field.click();
		await field.fill("");
		await field.pressSequentially(value, { delay: 60 });
	} else {
		await field.fill(value);
	}
	await field.press("Tab");
	if ((await check()).ok) return;
	// Hosted expiry masks may reject a pasted slash or insert their own separator.
	await field.click();
	await field.fill("");
	await field.pressSequentially(digits, { delay: 60 });
	await field.press("Tab");
	const final = await check();
	if (!final.ok) throw new Error(`payment field did not retain the expected digits (${final.shape}); stop before submitting payment`);
}

export function fillPlaceholders(text, fields) {
	return String(text).replace(PLACEHOLDER, (_, name) => {
		if (!(name in fields)) throw new Error(`unknown placeholder {{card.${name}}}`);
		return fields[name];
	});
}

/** Splits argv into positionals and --flags. Flags listed in `booleans` take no value. */
export function parseArgs(argv, booleans = []) {
	const positional = [];
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "-i") flags.interactive = true;
		else if (arg.startsWith("--")) {
			const name = arg.slice(2);
			if (booleans.includes(name) || i + 1 >= argv.length) flags[name] = true;
			else flags[name] = argv[++i];
		} else positional.push(arg);
	}
	return { positional, flags };
}

const INTERACTIVE = /^\s*-\s*(button|link|textbox|searchbox|combobox|checkbox|radio|option|menuitem\w*|tab|switch|slider|spinbutton|listbox|heading|iframe)\b/;
const HEADING_LINE = /^\s*-\s*heading\b/;
const NOISE_ATTR = /\s*\[cursor=pointer\]/g;

/** Keep interactive elements, headings and iframe markers from an AI-mode aria snapshot, trimming noisy metadata. */
export function interactiveOnly(snapshot) {
	return snapshot
		.split("\n")
		.filter((line) => INTERACTIVE.test(line))
		.map((line) => line.replace(NOISE_ATTR, ""))
		.join("\n");
}

/** Case-insensitive snapshot filter keeping matching lines plus their ancestor, heading and iframe context. */
export function grepSnapshot(snapshot, query) {
	const needle = String(query ?? "").trim().toLowerCase();
	if (!needle) return snapshot;
	const lines = snapshot.split("\n");
	const indents = lines.map((line) => /^(\s*)/.exec(line)?.[1].length ?? 0);
	const keep = new Set();
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].toLowerCase().includes(needle)) continue;
		keep.add(i);
		let curIndent = indents[i];
		let foundHeadingAtLevel = HEADING_LINE.test(lines[i]);
		for (let j = i - 1; j >= 0; j--) {
			const line = lines[j];
			if (!line.trim()) continue;
			const ind = indents[j];
			if (ind < curIndent) {
				keep.add(j);
				curIndent = ind;
				foundHeadingAtLevel = HEADING_LINE.test(line);
			} else if (ind === curIndent && !foundHeadingAtLevel && HEADING_LINE.test(line)) {
				keep.add(j);
				foundHeadingAtLevel = true;
			}
			if (curIndent === 0 && foundHeadingAtLevel) break;
		}
	}
	const matched = lines.filter((_, i) => keep.has(i));
	return matched.length ? matched.join("\n") : `[no snapshot lines matched "${String(query).trim()}"]`;
}

export function settleMs(flags, fallback) {
	if (flags?.settle === undefined || flags?.settle === true) return fallback;
	const value = Number(flags.settle);
	if (!Number.isFinite(value) || value < 0) throw new Error("--settle must be a non-negative number of milliseconds");
	return Math.min(value, 60_000);
}

export function formatAutoSnapshot(output, snapshot) {
	return `${output}\n--- snapshot ---\n${snapshot}`;
}

/** Parse and validate a `browser batch` JSON array of command argv arrays. */
export function parseBatchSteps(raw) {
	if (typeof raw !== "string" || !raw.trim()) throw new Error("usage: browser batch '<json>' | browser batch -");
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("batch expects a valid JSON array of command arrays");
	}
	if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("batch expects a non-empty JSON array of command arrays");
	return parsed.map((step, index) => {
		if (!Array.isArray(step) || step.length === 0) throw new Error(`batch step ${index}: each step must be a non-empty array`);
		const [cmd, ...args] = step;
		if (typeof cmd !== "string" || !cmd) throw new Error(`batch step ${index}: command name must be a non-empty string`);
		if (!BATCH_ALLOWED.has(cmd)) {
			throw new Error(`batch step ${index}: command "${cmd}" is not allowed in batch (allowed: ${[...BATCH_ALLOWED].join(", ")})`);
		}
		const normalized = args.map((arg) => {
			if (typeof arg !== "string" && typeof arg !== "number") {
				throw new Error(`batch step ${index}: arguments must be strings or numbers`);
			}
			return String(arg);
		});
		return [cmd, ...normalized];
	});
}

function findBatchPayloadIndex(rest) {
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (arg === "-i") continue;
		if (arg.startsWith("--")) {
			const name = arg.slice(2);
			if (!BOOLEAN_FLAGS.includes(name)) i++;
			continue;
		}
		return i;
	}
	return -1;
}

/** Replace a positional "-" in `batch` argv with the JSON payload read from stdin. */
export function resolveBatchStdin(argv, stdinText) {
	if (argv[0] !== "batch") return argv;
	const idx = findBatchPayloadIndex(argv.slice(1));
	if (idx < 0 || argv[idx + 1] !== "-") return argv;
	const next = [...argv];
	next[idx + 1] = stdinText;
	return next;
}

/** Determine whether a command needs a Link card or Link Pay Token resolved in the client process. */
export function resolveCardRequirement(argv) {
	const [command, ...rest] = argv;
	const { positional, flags } = parseArgs(rest, BOOLEAN_FLAGS);
	if (command === "lpt" && positional[0] === "fill") return { kind: "lpt", id: positional[1] };
	if (command === "batch") {
		const raw = positional[0] ?? "";
		let steps = null;
		try {
			steps = parseBatchSteps(raw);
		} catch {
			// Invalid JSON/steps will be reported by batch execution; still check raw text for placeholders.
		}
		const needed = steps ? steps.some((step) => hasPlaceholders(step.slice(1).join(" "))) : hasPlaceholders(raw);
		if (!needed) return undefined;
		const ids = new Set();
		if (typeof flags["spend-request"] === "string" && flags["spend-request"]) ids.add(flags["spend-request"]);
		for (const step of steps ?? []) {
			const stepFlags = parseArgs(step.slice(1), BOOLEAN_FLAGS).flags;
			if (typeof stepFlags["spend-request"] === "string" && stepFlags["spend-request"]) ids.add(stepFlags["spend-request"]);
		}
		if (ids.size > 1) throw new Error("batch supports at most one --spend-request id per batch");
		return { kind: "card", id: [...ids][0] };
	}
	if (!hasPlaceholders(positional.join(" "))) return undefined;
	return { kind: "card", id: flags["spend-request"] };
}

/** Run validated batch steps sequentially; stop on the first error and report prior completed steps. */
export async function runBatchSteps(steps, executeStep) {
	const completed = [];
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		try {
			const output = String((await executeStep(step, i)) ?? "");
			completed.push({ index: i, output, summary: output.split("\n")[0].slice(0, 120) });
		} catch (error) {
			const reason = String(error?.message ?? error).split("\n")[0];
			const head = `batch failed at step ${i} (${step[0]}): ${reason}`;
			if (completed.length === 0) throw new Error(`${head}\ncompleted: none`);
			if (completed.length <= 4) {
				const lines = completed.map((c) => `[${c.index}] ${c.summary}`).join("\n");
				throw new Error(`${head}\ncompleted:\n${lines}`);
			}
			const compact = completed.map((c) => `[${c.index}] ${c.summary}`).join("; ");
			throw new Error(`${head}\ncompleted (${completed.length}): ${compact}`);
		}
	}
	return completed.map((c) => `[${c.index}] ${c.output}`).join("\n");
}

const PAYMENT_URL = /pay|order|checkout|charge|card|3ds|3d-secure|confirm|transaction|top_?up|recharge|purchase|billing|invoice|intent|graphql/i;
// Telemetry and fingerprinting calls are frequent, match the payment words by accident (a host named paypal), and say nothing useful.
const NOISE_URL = /logger|beacon|analytics|telemetry|collect|metrics|\/r\/d\/b\/|stats|tracking|\/log(\/|\?|$)/i;
const pathOf = (url) => String(url).slice(String(url).indexOf("/") + 1);
const SECRET_KEY = /token|secret|pass|auth|session|jwt|cookie|credential|key|signature|nonce|csrf|otp/i;
const OPAQUE = /[A-Za-z0-9._~+/=-]{32,}/g;

/** Host and path only. Query values and fragments can carry tokens, so only parameter names are kept. */
export function sanitizeNetworkUrl(raw) {
	try {
		const url = new URL(raw);
		const names = [...new Set(url.searchParams.keys())].slice(0, 6);
		return `${url.host}${url.pathname.slice(0, 120)}${names.length ? `?${names.join("&")}=…` : ""}`;
	} catch {
		return String(raw).slice(0, 80);
	}
}

/**
 * A short, safe view of a response body. JSON values under token-like keys and any long opaque
 * string are replaced, so a login or session response cannot hand credentials to the model.
 */
export function sanitizeBody(text, max = 500) {
	let body = String(text ?? "").trim();
	if (!body) return "";
	try {
		const walk = (value, key = "") => {
			if (typeof value === "string") return SECRET_KEY.test(key) || /^[A-Za-z0-9._~+/=-]{32,}$/.test(value) ? "[redacted]" : value;
			if (Array.isArray(value)) return value.slice(0, 20).map((item) => walk(item, key));
			if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0, 40).map(([k, v]) => [k, walk(v, k)]));
			return value;
		};
		body = JSON.stringify(walk(JSON.parse(body)));
	} catch {
		body = body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().replace(OPAQUE, "[redacted]");
	}
	return body.length > max ? `${body.slice(0, max)}…` : body;
}

export function formatNetwork(entries, { all = false, grep = "", last = 40 } = {}) {
	const interesting = (e) => e.kind === "console" || e.failed || e.status >= 400 || (PAYMENT_URL.test(pathOf(e.url)) && !NOISE_URL.test(e.url));
	let rows = entries.filter((e) => (all ? e.kind === "console" || ["document", "xhr", "fetch", "other"].includes(e.type) || e.failed : interesting(e)));
	if (grep) rows = rows.filter((e) => `${e.url} ${e.body ?? ""} ${e.text ?? ""}`.toLowerCase().includes(String(grep).toLowerCase()));
	rows = rows.slice(-Math.max(1, Number(last) || 40));
	if (rows.length === 0) return "no matching requests recorded (the log starts when the browser does; try --all)";
	return rows
		.map((e) => {
			const time = new Date(e.at).toISOString().slice(11, 19);
			if (e.kind === "console") return `${time} console.${e.level}: ${e.text}`;
			const head = `${time} ${e.failed ? `FAILED(${e.failed})` : e.status} ${e.method} ${e.type} ${e.url}`;
			return e.body ? `${head}\n    body: ${e.body}` : head;
		})
		.join("\n");
}

function cap(text, max = MAX_OUTPUT) {
	return text.length > max ? `${text.slice(0, max)}\n[cut at ${max} of ${text.length} chars; use --max, a ref, or -i]` : text;
}

function activeSocket() {
	return vaultControlled() ? VAULT_SOCKET : SOCKET;
}

function linkCli(args) {
	return new Promise((resolvePromise, reject) => {
		execFile("link-cli", [...args, "--format", "json"], { timeout: 60_000, maxBuffer: 10 * 1024 * 1024, env: process.env }, (error, stdout, stderr) => {
			if (error) {
				// stdout may hold credentials; report only the CLI's error code and message.
				let reason = "link-cli failed";
				for (const text of [stderr, stdout]) {
					try {
						const parsed = JSON.parse(text);
						const item = Array.isArray(parsed) ? parsed[0] : parsed;
						if (item?.code || item?.message) reason = `${item.code ?? "error"}: ${item.message ?? ""}`;
					} catch {
						// not JSON
					}
				}
				reject(new Error(reason));
				return;
			}
			try {
				const parsed = JSON.parse(stdout);
				resolvePromise(Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed);
			} catch {
				reject(new Error("link-cli returned output that is not JSON"));
			}
		});
	});
}

async function spendRequest(id, include) {
	if (!/^lsrq_[A-Za-z0-9_]+$/.test(String(id))) throw new Error("--spend-request needs an id like lsrq_...");
	const request = await linkCli(["spend-request", "retrieve", id, "--include", include]);
	if (request?.status !== "approved") throw new Error(`spend request ${id} is ${request?.status ?? "unknown"}, not approved`);
	return request;
}

async function retrieveCardFields(id) {
	if (!id) throw new Error("{{card.*}} placeholders need --spend-request <lsrq_...>");
	const request = await spendRequest(id, "card");
	if (!request.card?.number) throw new Error("that spend request has no card credential (is it a card request?)");
	return cardFields(request.card);
}

async function retrieveLinkPayToken(id) {
	const request = await spendRequest(id, "link_pay_token");
	const token = typeof request.link_pay_token === "string" ? request.link_pay_token : request.link_pay_token?.token;
	if (!token) throw new Error("that spend request returned no Link Pay Token");
	return token;
}

/** Resolve Link card data in this process. The returned object is never printed. */
async function cardSideChannel(argv) {
	const req = resolveCardRequirement(argv);
	if (!req) return undefined;
	if (req.kind === "lpt") return { token: await retrieveLinkPayToken(req.id) };
	return { fields: await retrieveCardFields(req.id) };
}

async function readStdin() {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8");
}

function clientShotPath(argv) {
	const { positional } = parseArgs(argv.slice(1), ["full"]);
	const arg = positional[0];
	if (!arg) {
		mkdirSync(SHOTS, { recursive: true });
		return join(SHOTS, `shot-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
	}
	return isAbsolute(arg) ? arg : resolve(process.cwd(), arg);
}

function safeDownloadName(name) {
	const cleaned = basename(String(name || "download")).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 80);
	return cleaned || "download";
}

// ---------------------------------------------------------------------------------------
// Client

function call(body, timeoutMs = 300_000) {
	return socketCall(activeSocket(), body, {
		timeoutMs,
		messages: { timeout: "browser daemon did not answer in time" },
	});
}

async function alive() {
	try {
		return (await call({ argv: ["ping"] }, 3000)).ok === true;
	} catch {
		return false;
	}
}

async function startDaemon() {
	mkdirSync(STATE, { recursive: true });
	const log = openSync(join(STATE, "daemon.log"), "a");
	spawn(process.execPath, [SELF, "--daemon"], { detached: true, stdio: ["ignore", log, log], env: process.env }).unref();
	for (let i = 0; i < 100; i++) {
		await sleep(200);
		if (await alive()) return;
	}
	throw new Error(`browser daemon did not start; see ${join(STATE, "daemon.log")}`);
}

async function client(argv) {
	const command = argv[0];
	const vault = vaultControlled();
	if (!command || command === "help" || command === "--help" || command === "-h") {
		console.log(vault ? `${HELP}\n  login <name> [--user ref] [--password ref] [--otp ref] [--snap] [--snap-max N]\n                                 fill the saved vault login for this site` : HELP);
		return 0;
	}
	if (command === "batch") {
		const idx = findBatchPayloadIndex(argv.slice(1));
		if (idx >= 0 && argv[idx + 1] === "-") argv = resolveBatchStdin(argv, await readStdin());
	}
	if (!(await alive())) {
		if (command === "close") {
			console.log("browser is not running");
			return 0;
		}
		if (command === "status") {
			console.log(vault ? "browser is not running (held by the vault)" : `browser is not running (profile ${PROFILE})`);
			return 0;
		}
		if (vault) {
			for (let i = 0; i < 50 && !(await alive()); i++) await sleep(200);
			if (!(await alive())) throw new Error("the vault browser is not running");
		} else {
			await startDaemon();
		}
	}
	const card = vault ? await cardSideChannel(argv) : undefined;
	const result = await call({ argv, cwd: process.cwd(), ...(card ? { card } : {}) });
	if (result.png) {
		const path = clientShotPath(argv);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, Buffer.from(result.png, "base64"));
		console.log(path);
		return result.ok ? 0 : 1;
	}
	if (result.text) (result.ok ? process.stdout : process.stderr).write(`${result.text}\n`);
	return result.ok ? 0 : 1;
}

// ---------------------------------------------------------------------------------------
// WebMCP responses. The CDP event resolves the waiter for that invocation. The
// slot is removed when the event is taken or the deadline passes, so the map
// does not grow across calls. A late event for a finished invocation is dropped.

const TOOL_RESPONSE = Symbol("toolResponse");
const finishedInvocations = new WeakMap();

function finishedIds(responses) {
	let ids = finishedInvocations.get(responses);
	if (!ids) {
		ids = new Set();
		finishedInvocations.set(responses, ids);
	}
	return ids;
}

/** Hand a `WebMCP.toolResponded` event to the invocation waiting on it. */
export function deliverToolResponse(responses, event) {
	const id = event.invocationId;
	const slot = responses.get(id);
	if (slot?.[TOOL_RESPONSE]) {
		const resolve = slot[TOOL_RESPONSE];
		responses.delete(id);
		resolve(event);
		return;
	}
	const finished = finishedIds(responses);
	if (finished.has(id)) {
		finished.delete(id);
		return;
	}
	responses.set(id, event);
}

/** The tool response for `invocationId`, or undefined when `timeoutMs` passes. */
export function awaitToolResponse(responses, invocationId, timeoutMs) {
	const existing = responses.get(invocationId);
	if (existing && !existing[TOOL_RESPONSE]) {
		responses.delete(invocationId);
		return Promise.resolve(existing);
	}
	finishedIds(responses).delete(invocationId);
	return new Promise((resolve) => {
		let timer;
		const slot = {
			[TOOL_RESPONSE](event) {
				clearTimeout(timer);
				resolve(event);
			},
		};
		timer = setTimeout(() => {
			if (responses.get(invocationId) !== slot) return;
			responses.delete(invocationId);
			finishedIds(responses).add(invocationId);
			resolve(undefined);
		}, timeoutMs);
		responses.set(invocationId, slot);
	});
}

// ---------------------------------------------------------------------------------------
// Daemon

async function daemon() {
	createBrowserHost();
}

/** @param {object} [options] */
export function createBrowserHost(options = {}) {
	const vault = options.vault === true;
	const profileDir = options.profileDir || PROFILE;
	const downloadsDir = options.downloadsDir || join(STATE, "downloads");
	const require = createRequire(join(INSTALL, "node_modules", "noop.js"));
	process.env.PLAYWRIGHT_BROWSERS_PATH ||= join(INSTALL, "browsers");
	const { chromium } = require("playwright-core");

	/** @type {any} */ let context;
	/** @type {any} */ let page;
	const notes = [];
	const secrets = new Set();
	const secretFields = new WeakMap(); // page -> locators that received card data (masked in screenshots)
	const mcp = new WeakMap(); // page -> { session, tools: Map<key, tool> }
	let idle;
	let requestCard = null;
	const netLog = []; // recent requests and console errors, newest last; no request bodies or headers
	const pushNet = (entry) => {
		netLog.push({ at: Date.now(), ...entry });
		if (netLog.length > 400) netLog.splice(0, netLog.length - 400);
	};

	function userAgent() {
		try {
			const browsers = JSON.parse(readFileSync(join(INSTALL, "node_modules", "playwright-core", "browsers.json"), "utf8")).browsers;
			const version = browsers.find((b) => b.name === "chromium-headless-shell" || b.name === "chromium")?.browserVersion;
			const major = String(version ?? "").split(".")[0];
			if (major) return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
		} catch {
			// fall back to Chromium's own user agent
		}
		return undefined;
	}

	function watch(p) {
		p.on("dialog", (dialog) => {
			notes.push(`[page ${dialog.type()} accepted: ${dialog.message().slice(0, 200)}]`);
			void dialog.accept().catch(() => {});
		});
		p.on("console", (message) => {
			if (message.type() !== "error" && message.type() !== "warning") return;
			pushNet({ kind: "console", level: message.type(), text: sanitizeBody(message.text(), 240) });
		});
		p.on("pageerror", (error) => pushNet({ kind: "console", level: "pageerror", text: sanitizeBody(String(error?.message ?? error), 240) }));
		p.on("download", async (download) => {
			mkdirSync(downloadsDir, { recursive: true });
			let name = safeDownloadName(download.suggestedFilename());
			if ([...secrets].some((secret) => secret && name.includes(secret))) name = "download";
			let path = join(downloadsDir, name);
			if (existsSync(path)) path = join(downloadsDir, `${Date.now()}-${name}`);
			await download.saveAs(path).catch(() => {});
			if (vault) {
				try {
					chmodSync(path, 0o644);
				} catch {
					// the download was not written
				}
			}
			notes.push(`[download saved: ${path}]`);
		});
		if (!options.allowNavigation) return;
		p.on("framenavigated", (frame) => {
			const url = frame.url();
			if (options.allowNavigation(url, { top: frame === p.mainFrame() })) return;
			notes.push("[blocked a navigation to a forbidden URL scheme]");
			void frame.goto("about:blank").catch(() => {});
		});
	}

	async function ensureBrowser() {
		if (context) return;
		mkdirSync(profileDir, { recursive: true });
		// A crash or a different container hostname leaves a lock behind that blocks launch.
		for (const lock of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) rmSync(join(profileDir, lock), { force: true });
		context = await chromium.launchPersistentContext(profileDir, {
			headless: true,
			// Use full Chromium's current headless mode rather than the separate headless shell.
			channel: "chromium",
			// Give cross-origin frames separate CDP targets so WebMCP can discover their tools.
			args: ["--enable-features=WebMCP,WebMCPTesting,DevToolsWebMCPSupport", "--site-per-process", "--disable-dev-shm-usage", "--disable-blink-features=AutomationControlled"],
			viewport: { width: 1280, height: 900 },
			userAgent: userAgent(),
			locale: "en-US",
			acceptDownloads: true,
		});
		context.setDefaultTimeout(15_000);
		context.setDefaultNavigationTimeout(45_000);
		context.on("close", () => {
			context = undefined;
			page = undefined;
		});
		context.on("response", (response) => {
			void (async () => {
				const request = response.request();
				const type = request.resourceType();
				const entry = { method: request.method(), type, status: response.status(), url: sanitizeNetworkUrl(response.url()) };
				if (type === "xhr" || type === "fetch" || (type === "document" && response.status() >= 400)) {
					const text = await response.text().catch(() => "");
					entry.body = sanitizeBody(text);
				}
				pushNet(entry);
			})();
		});
		context.on("requestfailed", (request) => {
			pushNet({ method: request.method(), type: request.resourceType(), status: 0, url: sanitizeNetworkUrl(request.url()), failed: request.failure()?.errorText ?? "failed" });
		});
		context.on("page", (p) => {
			watch(p);
			page = p;
			notes.push("[a new tab opened and is now active; see `browser tabs`]");
		});
		for (const p of context.pages()) watch(p);
		page = context.pages()[0] ?? (await context.newPage());
		if (options.allowNavigation) {
			await context.route("**/*", async (route) => {
				const request = route.request();
				if (request.isNavigationRequest() && !options.allowNavigation(request.url(), { top: false })) {
					await route.abort("blockedbyclient").catch(() => {});
					return;
				}
				await route.continue().catch(() => {});
			});
		}
	}

	async function current() {
		await ensureBrowser();
		if (!page || page.isClosed()) {
			const pages = context.pages();
			page = pages[pages.length - 1] ?? (await context.newPage());
		}
		return page;
	}

	async function settle(p, ms = DEFAULT_NAV_SETTLE_MS) {
		await p.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
		if (ms > 0) await p.waitForLoadState("networkidle", { timeout: ms }).catch(() => {});
	}

	async function compactSnapshot(p, max = DEFAULT_SNAP_MAX) {
		const raw = await p.ariaSnapshot({ mode: "ai" });
		const limit = Number(max) > 0 ? Number(max) : DEFAULT_SNAP_MAX;
		return `${await p.title().catch(() => "")} | ${p.url()}\n${cap(scrub(interactiveOnly(raw)), limit)}`;
	}

	const requestCardCache = new Map();

	function target(p, ref) {
		if (!ref) throw new Error("missing target (a ref like e5 from `browser snapshot`, or a selector)");
		return /^(f\d+)?e\d+$/.test(ref) ? p.getByRef(ref) : p.locator(ref).first();
	}

	async function frameFor(p, which) {
		if (which === undefined || which === true) return p.mainFrame();
		const frames = p.frames();
		if (/^\d+$/.test(which)) {
			const frame = frames[Number(which)];
			if (!frame) throw new Error(`no frame ${which}; see \`browser frames\``);
			return frame;
		}
		const frame = frames.find((f) => f.url().includes(which) || f.name() === which);
		if (!frame) throw new Error(`no frame matching "${which}"; see \`browser frames\``);
		return frame;
	}

	async function resolveSecrets(text, flags) {
		if (!hasPlaceholders(text)) return { value: text, secret: false };
		let fields;
		if (vault) {
			fields = requestCard?.fields;
			if (!fields) throw new Error("{{card.*}} placeholders need --spend-request <lsrq_...>");
		} else {
			const id = flags["spend-request"];
			if (id && requestCardCache.has(id)) {
				fields = requestCardCache.get(id);
			} else {
				fields = await retrieveCardFields(id);
				if (id) requestCardCache.set(id, fields);
			}
		}
		secrets.add(fields.number);
		secrets.add(String(fields.number).replace(/(\d{4})(?=\d)/g, "$1 "));
		return { value: fillPlaceholders(text, fields), secret: true, cvc: fields.cvc };
	}

	function rememberSecretField(p, locator) {
		const list = secretFields.get(p) ?? [];
		list.push(locator);
		secretFields.set(p, list);
	}

	function scrub(text) {
		for (const secret of options.secretValues?.() ?? []) secrets.add(secret);
		return redact(text, secrets, { minLength: vault ? 6 : 8 });
	}

	function out(text) {
		const extra = notes.splice(0);
		return scrub([text, ...extra].filter(Boolean).join("\n"));
	}

	function masksFor(p) {
		const mask = [...(secretFields.get(p) ?? [])];
		for (const frame of p.frames()) {
			mask.push(frame.locator(CARD_INPUTS));
			if (vault) {
				mask.push(frame.locator("input[type=password]"));
				mask.push(frame.locator("[data-vault-secret]"));
			}
		}
		return mask;
	}

	/**
	 * Text redaction cannot reach pixels. If a page prints a saved secret (a failed
	 * login that echoes the password, say), a screenshot would show it, so refuse.
	 * Masked fields (password inputs, fields the vault filled) are not counted.
	 */
	async function showsSecret(p) {
		const list = [...new Set(options.secretValues?.() ?? [])].filter((secret) => secret && secret.length >= 6);
		if (list.length === 0) return false;
		const texts = [await p.ariaSnapshot({ mode: "ai" }).catch(() => "")];
		for (const frame of p.frames()) {
			texts.push(
				await frame
					.evaluate(() => {
						const parts = [document.documentElement?.innerText ?? ""];
						for (const el of document.querySelectorAll("input, textarea")) {
							if (el.type === "password" || el.hasAttribute("data-vault-secret")) continue;
							parts.push(el.value ?? "");
						}
						return parts.join("\n");
					})
					.catch(() => ""),
			);
		}
		const all = texts.join("\n");
		return list.some((secret) => all.includes(secret));
	}

	function guardOpen(url) {
		if (!options.allowNavigation) return;
		if (!options.allowNavigation(url, { top: true })) {
			const scheme = url.includes(":") ? url.slice(0, url.indexOf(":") + 1) : "that";
			throw new Error(`refusing to open ${scheme} URLs`);
		}
	}

	/**
	 * WebMCP tools of a page, over CDP: one session for the page plus one per out-of-process
	 * iframe. Enabling the domain replays every registered tool, so each call re-enables it
	 * to get the current set rather than tracking navigations.
	 */
	async function webmcp(p) {
		let state = mcp.get(p);
		if (!state) {
			state = { sessions: new Map(), tools: new Map(), responses: new Map(), urls: new Map() };
			mcp.set(p, state);
		}
		const attach = async (owner) => {
			if (state.sessions.has(owner)) return;
			const session = await context.newCDPSession(owner);
			state.sessions.set(owner, session);
			const key = (t) => t.toolId ?? `${t.frameId}:${t.name}`;
			session.on("WebMCP.toolsAdded", (e) => {
				for (const t of e.tools) state.tools.set(key(t), { ...t, session });
			});
			session.on("WebMCP.toolsRemoved", (e) => {
				for (const t of e.tools) state.tools.delete(key(t));
			});
			session.on("WebMCP.toolResponded", (event) => deliverToolResponse(state.responses, event));
		};
		await attach(p);
		for (const frame of p.frames().slice(1)) {
			// Only out-of-process (cross-origin) frames have their own session; the rest are covered by the page's.
			await attach(frame).catch(() => {});
		}
		state.tools.clear();
		state.urls.clear();
		const walk = (node) => {
			state.urls.set(node.frame.id, node.frame.url);
			for (const child of node.childFrames ?? []) walk(child);
		};
		for (const [owner, session] of state.sessions) {
			if (owner !== p && owner.isDetached()) {
				state.sessions.delete(owner);
				continue;
			}
			await session.send("WebMCP.disable").catch(() => {});
			await session.send("WebMCP.enable").catch(() => {});
			await session.send("Page.getFrameTree").then((r) => walk(r.frameTree), () => {});
		}
		await sleep(300);
		return state;
	}

	const commands = {
		async ping() {
			return "pong";
		},

		async status() {
			if (!context) return `daemon running, browser not started (profile ${profileDir})`;
			const p = await current();
			return `running, ${context.pages().length} tab(s), active: ${await p.title().catch(() => "")} ${p.url()}\nprofile ${profileDir}`;
		},

		async network({ flags }) {
			if (flags.clear) {
				netLog.splice(0);
				return "network log cleared";
			}
			await sleep(300); // let response bodies still being read land
			return formatNetwork(netLog, { all: Boolean(flags.all), grep: typeof flags.grep === "string" ? flags.grep : "", last: flags.last });
		},

		async close() {
			await context?.close().catch(() => {});
			if (!vault) setTimeout(() => process.exit(0), 50);
			return "browser closed";
		},

		async open({ positional, flags }) {
			let url = positional[0];
			if (!url) throw new Error("usage: browser open <url>");
			if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
			guardOpen(url);
			const p = await current();
			const response = await p.goto(url, { waitUntil: "domcontentloaded" });
			await settle(p, settleMs(flags, DEFAULT_NAV_SETTLE_MS));
			return `${response ? `HTTP ${response.status()} ` : ""}${await p.title().catch(() => "")}\n${p.url()}`;
		},

		async snapshot({ positional, flags }) {
			const p = await current();
			const raw = positional[0] ? await target(p, positional[0]).ariaSnapshot({ mode: "ai" }) : await p.ariaSnapshot({ mode: "ai" });
			const filtered = flags.interactive ? interactiveOnly(raw) : raw;
			const scrubbed = scrub(filtered);
			const body = typeof flags.grep === "string" && flags.grep ? grepSnapshot(scrubbed, flags.grep) : scrubbed;
			return `${await p.title().catch(() => "")} | ${p.url()}\n${cap(body, Number(flags.max) || MAX_OUTPUT)}`;
		},

		async text({ positional, flags }) {
			const p = await current();
			const value = positional[0] ? await target(p, positional[0]).innerText() : await p.locator("body").innerText();
			return cap(scrub(value.replace(/\n{3,}/g, "\n\n").trim()), Number(flags.max) || MAX_OUTPUT);
		},

		async screenshot({ positional, flags }, cwd) {
			const p = await current();
			const mask = masksFor(p);
			if (vault) {
				if (await showsSecret(p)) throw new Error("refusing a screenshot: this page is showing a saved secret as text. Use snapshot or text, which redact it.");
				const buffer = flags.ref ? await target(p, flags.ref).screenshot({ mask }) : await p.screenshot({ fullPage: Boolean(flags.full), mask });
				return { text: "", png: buffer.toString("base64") };
			}
			mkdirSync(SHOTS, { recursive: true });
			const path = positional[0]
				? isAbsolute(positional[0])
					? positional[0]
					: resolve(cwd, positional[0])
				: join(SHOTS, `shot-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
			if (flags.ref) await target(p, flags.ref).screenshot({ path, mask });
			else await p.screenshot({ path, fullPage: Boolean(flags.full), mask });
			return path;
		},

		async frames() {
			const p = await current();
			return p
				.frames()
				.map((f, i) => `${i}${f === p.mainFrame() ? " (main)" : ""} ${f.name() ? `name=${f.name().slice(0, 80)}${f.name().length > 80 ? "…" : ""} ` : ""}${f.url().slice(0, 160)}`)
				.join("\n");
		},

		async tabs() {
			await ensureBrowser();
			const p = await current();
			const lines = [];
			for (const [i, t] of context.pages().entries()) lines.push(`${t === p ? "*" : " "} ${i} ${await t.title().catch(() => "")} ${t.url()}`);
			return lines.join("\n");
		},

		async tab({ positional }) {
			await ensureBrowser();
			const [action, arg] = positional;
			if (action === "new") {
				page = await context.newPage();
				notes.splice(0);
				if (arg) return commands.open({ positional: [arg], flags: {} });
				return "new tab";
			}
			if (action === "close") {
				const victim = arg === undefined ? await current() : context.pages()[Number(arg)];
				if (!victim) throw new Error(`no tab ${arg}`);
				await victim.close();
				page = undefined;
				return commands.tabs();
			}
			const chosen = context.pages()[Number(action)];
			if (!chosen) throw new Error(`no tab ${action}; see \`browser tabs\``);
			page = chosen;
			await chosen.bringToFront();
			return `${await chosen.title().catch(() => "")} ${chosen.url()}`;
		},

		async back({ flags }) {
			const p = await current();
			await p.goBack();
			await settle(p, settleMs(flags, DEFAULT_NAV_SETTLE_MS));
			return p.url();
		},

		async forward({ flags }) {
			const p = await current();
			await p.goForward();
			await settle(p, settleMs(flags, DEFAULT_NAV_SETTLE_MS));
			return p.url();
		},

		async reload({ flags }) {
			const p = await current();
			await p.reload();
			await settle(p, settleMs(flags, DEFAULT_NAV_SETTLE_MS));
			return p.url();
		},

		async wait({ positional, flags }) {
			const p = await current();
			const timeout = Number(flags.timeout) * 1000 || 30_000;
			if (flags.url) await p.waitForURL((u) => u.href.includes(flags.url), { timeout });
			else if (flags.gone) await p.getByText(flags.gone).first().waitFor({ state: "hidden", timeout });
			else if (/^\d+$/.test(positional[0] ?? "")) await p.waitForTimeout(Math.min(Number(positional[0]), 120_000));
			else if (positional[0]) await p.getByText(positional.join(" ")).first().waitFor({ timeout });
			else await settle(p, 10_000);
			return `ok ${p.url()}`;
		},

		async click({ positional, flags }) {
			const p = await current();
			await target(p, positional[0]).click({ force: Boolean(flags.force) });
			await settle(p, settleMs(flags, DEFAULT_ACT_SETTLE_MS));
			return `clicked ${positional[0]} | ${await p.title().catch(() => "")} ${p.url()}`;
		},

		async type({ positional, flags }) {
			const p = await current();
			const [ref, ...words] = positional;
			const { value, secret } = await resolveSecrets(words.join(" "), flags);
			const field = target(p, ref);
			const numericPayment = Boolean(flags["verify-digits"]) || (secret && /\{\{\s*card\.(number|cvc|exp|exp_month|exp_year|exp_yy)\s*\}\}/.test(words.join(" ")));
			if (secret) rememberSecretField(p, field);
			if (numericPayment) {
				await fillNumericPaymentField(field, value, Boolean(flags.slow));
			} else if (flags.slow) {
				await field.click();
				await field.fill("").catch(() => {});
				await field.pressSequentially(value, { delay: 60 });
			} else {
				try {
					await field.fill(value);
				} catch {
					await field.click();
					await p.keyboard.insertText(value);
				}
			}
			if (flags.submit) {
				await field.press("Enter");
				await settle(p, settleMs(flags, DEFAULT_ACT_SETTLE_MS));
			}
			return `typed into ${ref}${secret ? " (card data from the spend request)" : ""}`;
		},

		async insert({ positional, flags }) {
			const p = await current();
			const { value, secret } = await resolveSecrets(positional.join(" "), flags);
			await p.keyboard.insertText(value);
			if (secret) notes.push("[card data inserted; screenshots mask only recognisable card fields, avoid them until submitted]");
			return `inserted ${secret ? "card data" : `${value.length} chars`} into the focused element`;
		},

		async press({ positional, flags }) {
			const p = await current();
			await p.keyboard.press(positional[0] ?? "Enter");
			await settle(p, settleMs(flags, DEFAULT_ACT_SETTLE_MS));
			return `pressed ${positional[0] ?? "Enter"}`;
		},

		async select({ positional, flags }) {
			const p = await current();
			const [ref, ...given] = positional;
			const values = [];
			for (const value of given) values.push((await resolveSecrets(value, flags)).value);
			const field = target(p, ref);
			let chosen;
			try {
				chosen = await field.selectOption(values);
			} catch {
				chosen = await field.selectOption(values.map((label) => ({ label })));
			}
			return `selected ${chosen.join(", ")} in ${ref}`;
		},

		async check({ positional }) {
			const p = await current();
			await target(p, positional[0]).setChecked(true);
			return `checked ${positional[0]}`;
		},

		async uncheck({ positional }) {
			const p = await current();
			await target(p, positional[0]).setChecked(false);
			return `unchecked ${positional[0]}`;
		},

		async scroll({ positional }) {
			const p = await current();
			const where = positional[0] ?? "down";
			if (where === "down" || where === "up") await p.mouse.wheel(0, where === "down" ? 700 : -700);
			else if (where === "top" || where === "bottom") await p.evaluate((top) => window.scrollTo(0, top ? 0 : document.body.scrollHeight), where === "top");
			else await target(p, where).scrollIntoViewIfNeeded();
			await p.waitForTimeout(300);
			return `scrolled ${where}`;
		},

		async eval({ positional, flags }) {
			const p = await current();
			const frame = await frameFor(p, flags.frame);
			options.assertEval?.(p.url(), frame.url());
			const result = await frame.evaluate(positional.join(" "));
			return cap(scrub(typeof result === "string" ? result : JSON.stringify(result, null, 1) ?? "undefined"));
		},

		async login(parsed) {
			if (!options.login) throw new Error("browser login is only available when the vault pack is enabled");
			const p = await current();
			return options.login({
				page: p,
				args: parsed,
				settle: () => settle(p, settleMs(parsed.flags, DEFAULT_NAV_SETTLE_MS)),
				target: (ref) => target(p, ref),
				mark: async (locator) => {
					await locator.evaluate((el) => el.setAttribute("data-vault-secret", "1")).catch(() => {});
					rememberSecretField(p, locator);
				},
			});
		},

		async batch({ positional, flags }, cwd) {
			const steps = parseBatchSteps(positional[0]);
			const outerSpendRequest = typeof flags["spend-request"] === "string" && flags["spend-request"] ? flags["spend-request"] : undefined;
			return runBatchSteps(steps, async ([stepCmd, ...stepRest]) => {
				const stepParsed = parseArgs(stepRest, BOOLEAN_FLAGS);
				if (outerSpendRequest && !stepParsed.flags["spend-request"]) stepParsed.flags["spend-request"] = outerSpendRequest;
				const result = await commands[stepCmd](stepParsed, cwd);
				const text = String(result ?? "");
				if (SNAP_COMMANDS.has(stepCmd) && stepParsed.flags.snap) {
					return formatAutoSnapshot(text, await compactSnapshot(await current(), stepParsed.flags["snap-max"]));
				}
				return text;
			});
		},

		async webmcp({ positional, flags }) {
			const p = await current();
			const [action, name, ...rest] = positional;
			const state = await webmcp(p);
			const tools = [...state.tools.values()];
			const frameUrl = (id) => state.urls.get(id) ?? "";
			if (action === "list" || !action) {
				if (tools.length === 0) return "no WebMCP tools on this page";
				return tools
					.map((t) => {
						const notesText = t.annotations ? ` annotations=${JSON.stringify(t.annotations)}` : "";
						return `${t.name}: ${t.description}\n  input ${JSON.stringify(t.inputSchema ?? {})}${notesText}${frameUrl(t.frameId) ? `\n  frame ${frameUrl(t.frameId)}` : ""}`;
					})
					.join("\n");
			}
			if (action !== "call") throw new Error("usage: browser webmcp list | browser webmcp call <tool> '<json>'");
			const matches = tools.filter((t) => t.name === name);
			if (matches.length === 0) throw new Error(`no WebMCP tool "${name}"; see \`browser webmcp list\``);
			const tool = matches[matches.length - 1];
			const { value, secret } = await resolveSecrets(rest.join(" ") || "{}", flags);
			let input;
			try {
				input = JSON.parse(value);
			} catch {
				throw new Error("tool input must be a JSON object");
			}
			const params = { frameId: tool.frameId, input, ...(tool.toolId ? { toolId: tool.toolId } : { toolName: tool.name }) };
			const { invocationId } = await tool.session.send("WebMCP.invokeTool", params);
			const response = await awaitToolResponse(state.responses, invocationId, Number(flags.timeout) * 1000 || 90_000);
			await settle(p, 3000);
			if (!response) return `${name} was invoked${secret ? " with card data" : ""}; no response yet. Check the page with snapshot.`;
			const detail = response.output !== undefined ? JSON.stringify(response.output) : (response.errorText ?? "");
			return `${name}: ${response.status}${secret ? " (card data from the spend request)" : ""}\n${cap(detail)}`;
		},

		async lpt({ positional }) {
			const p = await current();
			const [action, id] = positional;
			const probe = () => {
				const block = document.querySelector(".AiAgentPaymentSteering");
				if (!block) return null;
				const holder = block.matches("[data-stripe-merchant-account]") ? block : block.querySelector("[data-stripe-merchant-account]");
				return {
					account: holder?.getAttribute("data-stripe-merchant-account") || null,
					input: Boolean(block.querySelector('input[name="link_pay_token"]') || document.querySelector('input[name="link_pay_token"]')),
				};
			};
			const found = [];
			for (const frame of p.frames()) {
				const result = await frame.evaluate(probe).catch(() => null);
				if (result) found.push({ frame, ...result });
			}
			const usable = found.find((f) => f.account && f.input);
			if (action === "detect" || !action) {
				if (found.length === 0) return "no Link Pay Token block on this page: use a card spend request";
				return found
					.map((f) => `${f.account && f.input ? "usable" : "incomplete"}: merchant account ${f.account ?? "missing"}, token input ${f.input ? "present" : "missing"}, frame ${f.frame.url().slice(0, 120)}`)
					.join("\n");
			}
			if (action !== "fill") throw new Error("usage: browser lpt detect | browser lpt fill <lsrq_...>");
			if (!usable) throw new Error("no usable Link Pay Token block on this page (run `browser lpt detect`)");
			const token = vault ? requestCard?.token : await retrieveLinkPayToken(id);
			if (!token) throw new Error("that spend request returned no Link Pay Token");
			secrets.add(token);
			await usable.frame.evaluate((value) => {
				const input = document.querySelector('.AiAgentPaymentSteering input[name="link_pay_token"]') || document.querySelector('input[name="link_pay_token"]');
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
				input.dispatchEvent(new Event("change", { bubbles: true }));
			}, token);
			await settle(p, 5000);
			return "Link Pay Token filled. Wait for the card form to turn into a saved card, then click the pay button.";
		},
	};

	function absorbCard(card) {
		if (!card) return;
		if (typeof card.token === "string") secrets.add(card.token);
		for (const value of Object.values(card.fields ?? {})) if (typeof value === "string" && value) secrets.add(value);
	}

	async function handle(request) {
		if (vault) clearTimeout(idle);
		try {
			requestCard = request.card ?? null;
			requestCardCache.clear();
			absorbCard(request.card);
			const [name, ...rest] = request.argv ?? [];
			const handler = Object.hasOwn(commands, name) ? commands[name] : undefined;
			if (!handler) throw new Error(`unknown command "${name}"; run \`browser help\``);
			const parsed = parseArgs(rest, BOOLEAN_FLAGS);
			const result = await handler(parsed, request.cwd || process.cwd());
			if (result && typeof result === "object" && result.png) return { text: out(result.text ?? ""), png: result.png };
			let text = String(result ?? "");
			if (SNAP_COMMANDS.has(name) && parsed.flags.snap) {
				text = formatAutoSnapshot(text, await compactSnapshot(await current(), parsed.flags["snap-max"]));
			}
			return { text: out(text) };
		} finally {
			requestCard = null;
			requestCardCache.clear();
			if (vault && IDLE_MS > 0) idle = setTimeout(() => void context?.close().catch(() => {}), IDLE_MS);
		}
	}

	if (vault) return { handle };

	let queue = Promise.resolve();
	const server = createJsonSocketServer((body) => {
		const run = queue.then(async () => {
			clearTimeout(idle);
			try {
				const parsed = JSON.parse(body);
				const result = await handle({ argv: parsed.argv ?? [], cwd: parsed.cwd, card: parsed.card });
				return { ok: true, text: result.text, ...(result.png ? { png: result.png } : {}) };
			} catch (error) {
				const message = formatSocketError(error, undefined);
				return { ok: false, text: out(`error: ${message}`) };
			} finally {
				if (IDLE_MS > 0) idle = setTimeout(() => void commands.close(), IDLE_MS);
			}
		});
		queue = run.catch(() => {});
		return run;
	});

	void (async () => {
		if (existsSync(SOCKET)) {
			if (await alive()) process.exit(0);
			rmSync(SOCKET, { force: true });
		}
		server.listen(SOCKET, () => console.error(`browser daemon listening on ${SOCKET}`));
		if (IDLE_MS > 0) idle = setTimeout(() => void commands.close(), IDLE_MS);
	})();
	for (const signal of ["SIGTERM", "SIGINT"]) {
		process.on(signal, async () => {
			await context?.close().catch(() => {});
			process.exit(0);
		});
	}
	process.on("exit", () => rmSync(SOCKET, { force: true }));
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
	if (process.argv[2] === "--daemon") {
		daemon().catch((error) => {
			console.error(error);
			process.exit(1);
		});
	} else {
		client(process.argv.slice(2)).then(
			(code) => exitWhenFlushed(code),
			(error) => {
				console.error(`browser: ${error?.message ?? error}`);
				exitWhenFlushed(1);
			},
		);
	}
}
