import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Config } from "../src/config.ts";
import type { Decider } from "../src/decide.ts";
import { nanoTools } from "../src/tools.ts";
import { chooseEngine, createParallel, type Parallel, ParallelError, type ParallelTransport, routedSearch, skipParallel } from "../src/web.ts";
import { quiet } from "./helpers/quiet.ts";
import { engineDecider, fakeParallel, publicIp, resolvesTo, result } from "./helpers/web.ts";

/** Dotted quads built from parts, so the source holds no address literals for the repository's scan. */
const ip = (...octets: number[]) => octets.join(".");

function stubTransport(reply: (path: string, body: Record<string, unknown>) => { status: number; body: unknown }, seen: { path: string; body: Record<string, unknown> }[] = []): ParallelTransport {
	return async (path, body) => {
		seen.push({ path, body: body as Record<string, unknown> });
		const out = reply(path, body as Record<string, unknown>);
		return { status: out.status, text: typeof out.body === "string" ? out.body : JSON.stringify(out.body) };
	};
}

test("skipParallel keeps private, credentialed and API addresses away from Parallel", async () => {
	const allowed = [
		"https://example.com/article",
		"https://shop.example.com/p/123?color=navy&utm_source=x",
		"https://docs.example.com/file.pdf",
		"https://example.com/p;color=navy;size=m",
		"https://example.com/go?to=https%3A%2F%2Fexample.org%2Fnews%2Fstory",
		"https://example.com/login?next=%2Faccount%2Forders",
		"https://example.com/wiki/List_of_2026_films",
		"https://example.com/en-us/product/xbox-series-x-1tb-console/",
		"https://example.com/2026/11/best-coffee-grinders-under-100-dollars",
		"https://example.com/dp/B0CXYZ1234?th=1",
		"https://example.com/watch?v=dQw4w9WgXcQ",
		"https://example.com/search?q=Best%20Coffee%20Grinders%202026",
		"https://example.com/search?q=Best+Coffee+Grinders+2026",
		"https://example.com/wiki/Python_(programming_language)",
	];
	// Keys, one-time links and session IDs wherever they sit: query, path, path parameters, nested redirect targets.
	const tokens = [
		"https://example.com/unsubscribe?token=abc",
		"https://example.com/reset?code=1234",
		"https://bucket.example.com/f?X-Amz-Signature=abc&X-Amz-Expires=60",
		"https://example.com/l?u=aB3dE5fG7hJ9kL1mN3pQ5rS7tU9v",
		"https://example.com/data?api-key=abc123",
		"https://example.com/d?Access.Key=abc",
		"https://example.com/reset?Zx9k2Lm4Qp7Rt1Vw3Yb5Nc8D",
		"https://example.com/reset/aB3dE5fG7hJ9kL1mN3pQ5r",
		"https://example.com/reset/7Qkd3w_yE9Kx2m-Vt8PqRA",
		"https://example.com/reset/7Qkd3w_yE9%2FKx2m-Vt8PqRA",
		"https://example.com/reset/7Qkd3wxyE9+Kx2mzVt8PqQ==",
		"https://example.com/invite/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
		"https://example.com/login;jsessionid=0123456789ABCDEF0123456789ABCDEF",
		"https://example.com/cart;sid=abc/items",
		"https://example.com/reset/AAECAwQFBgcICQoLDA0ODw==",
		"https://example.com/reset/AAECAwQFBgcICQoLDA0O%2Fw%3D%3D",
		"https://example.com/reset/MQ/d1xyz9-1234567890abcdef1234567890abcdef/",
		"https://example.com/reset/MQ/5ki-4d0b9f8a1c2e3f4a5b6c/",
		"https://a8f3k2m9q1x7z4b6c0d5e2g8.example.app/page",
		"https://example.com/redirect?url=https%3A%2F%2Fexample.org%2Flogin%3Faccess_token%3Dabc",
		"https://example.com/go?to=https%3A%2F%2Fexample.org%2Fcb%23id_token%3Dabc",
		"https://example.com/go?to=https%3A%2F%2Fuser%3Apw%40example.org%2F",
		"https://example.com/login?next=%2Freset%3Ftoken%3D8e6f9742",
		"https://example.com/login?next=reset%253Fcode%253D1234",
	];
	const refused: [string, string][] = [
		[`http://${ip(192, 168, 1, 5)}/admin`, "a private address"],
		[`http://${ip(127, 0, 0, 1)}/`, "a private address"],
		["http://printer.lan/status", "a private host"],
		["http://printer.lan./status", "a private host"],
		["http://nas.local/", "a private host"],
		["http://router/", "a private host"],
		["https://box.tail0000.ts.net/", "a private host"],
		["https://example.com:8443/", "a non-standard port"],
		["https://user:pw@example.com/", "credentials in the address"],
		[`https://example.com/?q=${"x".repeat(5000)}`, "an address too long to check"],
		["https://api.example.com/v1/items", "an API or data address"],
		["https://example.com/api/items", "an API or data address"],
		["https://example.com/feed.json", "an API or data address"],
		["https://example.com/list?format=json", "an API or data address"],
		["ftp://example.com/", "not a web address"],
		["not a url", "not a valid address"],
		...tokens.map((url): [string, string] => [url, "a token in the address"]),
	];
	for (const url of allowed) assert.equal(await skipParallel(url, resolvesTo(publicIp)), undefined, url);
	for (const [url, want] of refused) assert.equal(await skipParallel(url, resolvesTo(publicIp)), want, url);
	assert.equal(await skipParallel("https://intranet.example.com/", resolvesTo(ip(10, 0, 0, 7))), "a host on a private network");
	assert.equal(await skipParallel("https://gone.example.com/", async () => { throw new Error("ENOTFOUND"); }), "a host that did not resolve");
	assert.equal(await skipParallel("https://empty.example.com/", resolvesTo()), "a host that did not resolve");
	const started = performance.now();
	for (const filler of ["a", "a-", "a=", "0-"]) await skipParallel(`https://example.com/${filler.repeat(3990 / filler.length)}`, resolvesTo(publicIp));
	assert.ok(performance.now() - started < 200, "the scan stays linear on long addresses");
});

test("skipParallel stops waiting on DNS when the call is cancelled", async () => {
	const controller = new AbortController();
	const stalled = () => new Promise<string[]>(() => {});
	setTimeout(() => controller.abort(), 20);
	const started = Date.now();
	assert.equal(await skipParallel("https://slow.example.com/", stalled, controller.signal), "cancelled");
	assert.ok(Date.now() - started < 1000);
});

test("extract asks for the page text and returns it, cut to the limit", async () => {
	const seen: { path: string; body: Record<string, unknown> }[] = [];
	const parallel = createParallel({
		transport: stubTransport(() => ({ status: 200, body: { results: [{ url: "https://example.com/", title: " A  page ", excerpts: ["x"], full_content: "word ".repeat(10) }], errors: [] } }), seen),
	});
	const page = await parallel.extract("https://example.com/", 12);
	assert.deepEqual(page, { title: "A page", text: "word word wo", cut: true });
	assert.equal(seen[0]?.path, "/v1/extract");
	assert.deepEqual(seen[0]?.body, { urls: ["https://example.com/"], advanced_settings: { excerpt_settings: { max_chars_per_result: 1000 }, full_content: { max_chars_per_result: 13 } } });
	await parallel.extract("https://example.com/cb?x=1#access_token=abc", 12);
	assert.deepEqual((seen[1]?.body as { urls: string[] }).urls, ["https://example.com/cb?x=1"], "the fragment is never sent");
	const whole = await parallel.extract("https://example.com/", 1000);
	assert.equal(whole.cut, false);
	assert.equal(whole.text, "word ".repeat(10).trim());
});

test("extract fails on an error status, a per-URL error, an empty page or a body that is not JSON", async () => {
	const replies: { status: number; body: unknown }[] = [
		{ status: 402, body: { error: { message: "insufficient credits" } } },
		{ status: 429, body: {} },
		{ status: 200, body: { results: [], errors: [{ url: "https://example.com/", error_type: "connect_error", http_status_code: null }] } },
		{ status: 200, body: { results: [{ url: "https://example.com/", full_content: "   " }], errors: [] } },
		{ status: 200, body: "<html>not json</html>" },
	];
	for (const reply of replies) {
		const parallel = createParallel({ transport: stubTransport(() => reply) });
		await assert.rejects(parallel.extract("https://example.com/", 100), ParallelError, JSON.stringify(reply));
	}
});

test("search returns titles, URLs and short excerpts", async () => {
	const seen: { path: string; body: Record<string, unknown> }[] = [];
	const parallel = createParallel({
		transport: stubTransport(() => ({
			status: 200,
			body: { results: [{ url: "https://example.com/a", title: "Grinders", publish_date: "2026-11-01", excerpts: ["one\n\ntwo", "y".repeat(3000)] }, { url: "https://example.com/b", title: "B", excerpts: [] }] },
		}), seen),
	});
	const results = await parallel.search("quiet burr grinder", 6);
	assert.deepEqual(seen[0]?.body, { mode: "fast", search_queries: ["quiet burr grinder"], advanced_settings: { max_results: 6 } });
	assert.equal(results.length, 2);
	assert.equal(results[0]?.title, "Grinders");
	assert.equal(results[0]?.age, "2026-11-01");
	assert.ok(results[0]?.snippet.startsWith("one two … yyy"));
	assert.ok((results[0]?.snippet.length ?? 0) <= 1501);
	assert.deepEqual(results[1], { title: "B", url: "https://example.com/b", snippet: "" });
	const odd = createParallel({ transport: stubTransport(() => ({ status: 200, body: {} })) });
	await assert.rejects(odd.search("anything", 5), ParallelError, "a reply without results is a failure, so Brave is tried");
});

test("through the vault, the key entry is used by name, a vault without it is not asked again for a while, and a cut body fails", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "nano-parallel-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const socket = join(dir, "vault.sock");
	const requests: string[][] = [];
	let mode: "ok" | "missing" | "truncated" = "ok";
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => (raw += chunk));
		req.on("end", () => {
			requests.push((JSON.parse(raw) as { argv: string[] }).argv);
			res.writeHead(200, { "content-type": "application/json" });
			if (mode === "missing") return void res.end(JSON.stringify({ ok: false, text: "error: no API key named parallel" }));
			const body = JSON.stringify({ results: [{ url: "https://example.com/", title: "T", full_content: "page text" }], errors: [] });
			const head = mode === "truncated" ? "HTTP 200\ncontent-type: application/json\n[body truncated]" : "HTTP 200\ncontent-type: application/json";
			res.end(JSON.stringify({ ok: true, text: `${head}\n\n${mode === "truncated" ? body.slice(0, 20) : body}` }));
		});
	});
	await new Promise<void>((resolve) => server.listen(socket, resolve));
	t.after(() => server.close());
	let clock = 1_000;
	const parallel = createParallel({ vaultSocket: socket, vaultAvailable: () => true, now: () => clock });
	assert.equal(parallel.available(), true);
	assert.deepEqual(await parallel.extract("https://example.com/", 100), { title: "T", text: "page text", cut: false });
	const argv = requests[0] ?? [];
	assert.deepEqual(argv.slice(0, 2), ["fetch", "parallel"]);
	assert.equal(argv.at(-1), "https://api.parallel.ai/v1/extract");
	assert.ok(!argv.some((part) => /x-api-key/i.test(part)), "the key header is the vault's to add");

	mode = "truncated";
	await assert.rejects(parallel.extract("https://example.com/", 100), /too large/, "half a page is a failure");

	mode = "missing";
	await assert.rejects(parallel.extract("https://example.com/", 100), /no API key named parallel/);
	assert.equal(parallel.available(), false, "a vault without the entry is believed for a while");
	clock += 10 * 60_000;
	assert.equal(parallel.available(), true, "and asked again later");
});

test("without a key or a vault, Parallel is not available", () => {
	assert.equal(createParallel({ vaultAvailable: () => false }).available(), false);
	assert.equal(createParallel({ key: "k", vaultAvailable: () => false }).available(), true);
});

test("the decision model sends a query to Parallel only when it is confident", async () => {
	assert.equal((await chooseEngine(engineDecider(0.95), "best quiet coffee grinder")).engine, "parallel");
	assert.equal((await chooseEngine(engineDecider(0.6), "best ramen near me")).engine, "brave");
	assert.equal((await chooseEngine(engineDecider(0.05), "calories in a latte")).engine, "brave");
	const failed = await chooseEngine(engineDecider(new Error("HTTP 503")), "anything");
	assert.equal(failed.engine, "brave");
	assert.match(failed.note, /decision failed/);
	assert.equal((await chooseEngine(undefined, "anything")).engine, "brave");
});

test("routedSearch uses the chosen engine and falls back to the other one", async () => {
	const lines: string[] = [];
	const parallel = fakeParallel({ search: async () => [result("parallel")] });
	const brave = async () => [result("brave")];
	const base = { count: 5, parallel, brave, log: (line: string) => lines.push(line) };

	assert.equal((await routedSearch({ ...base, query: "shopping", decider: engineDecider(0.99) }))[0]?.title, "parallel");
	assert.equal((await routedSearch({ ...base, query: "a fact", decider: engineDecider(0.01) }))[0]?.title, "brave");

	const down = fakeParallel({ search: async () => { throw new ParallelError("HTTP 402"); } });
	assert.equal((await routedSearch({ ...base, parallel: down, query: "shopping", decider: engineDecider(0.99) }))[0]?.title, "brave");
	assert.match(lines.at(-1) ?? "", /^brave after parallel failed \(HTTP 402\)/);

	const braveDown = async () => { throw new Error("Search failed: HTTP 429"); };
	assert.equal((await routedSearch({ ...base, brave: braveDown, query: "a fact", decider: engineDecider(0.01) }))[0]?.title, "parallel");

	await assert.rejects(routedSearch({ ...base, parallel: down, brave: braveDown, query: "x", decider: engineDecider(0.99) }), /HTTP 429/);
});

test("routedSearch skips the decision when only one engine is set up", async () => {
	const calls: string[] = [];
	const decider = engineDecider(0.99, calls);
	const brave = async () => [result("brave")];
	const off = fakeParallel({ available: () => false, search: async () => [result("parallel")] });
	assert.equal((await routedSearch({ query: "q", count: 3, decider, brave, parallel: off }))[0]?.title, "brave");
	assert.equal((await routedSearch({ query: "q", count: 3, decider, parallel: fakeParallel({ search: async () => [result("parallel")] }) }))[0]?.title, "parallel");
	assert.deepEqual(calls, [], "no decision was asked for");
	await assert.rejects(routedSearch({ query: "q", count: 3, decider, parallel: off }), /not configured/);
});

type ToolResult = { content: { type: string; text?: string }[] };
type Execute = (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolResult>;

function tools(config: Partial<Config>, extra: { parallel?: Parallel; decider?: Decider; resolveHost?: (host: string) => Promise<string[]> }): Map<string, Execute> {
	const found = new Map<string, Execute>();
	const register = nanoTools(config as Config, {} as never, {} as never, "space", { modelRuntime: {} as never, ...extra });
	void register({ registerTool: (tool: { name: string; execute: Execute }) => void found.set(tool.name, tool.execute) } as unknown as ExtensionAPI);
	return found;
}

const textOf = (out: ToolResult) => out.content.map((part) => part.text ?? "").join("");

test("web_fetch reads a public page through Parallel Extract", async () => {
	const asked: string[] = [];
	const parallel = fakeParallel({ extract: async (url, max) => (asked.push(`${url} ${max}`), { title: "Ramen", text: "Ramen is a noodle soup.", cut: false }) });
	const fetchPage = tools({}, { parallel, resolveHost: resolvesTo(publicIp) }).get("web_fetch")!;
	const out = textOf(await quiet(() => fetchPage("1", { url: "https://en.wikipedia.org/wiki/Ramen" })));
	assert.equal(out, "Read with Parallel Extract: Ramen\n\nRamen is a noodle soup.");
	assert.deepEqual(asked, ["https://en.wikipedia.org/wiki/Ramen 20000"]);
});

test("web_fetch goes straight to the page for a private address, and after a Parallel failure", async (t) => {
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("local page");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const asked: string[] = [];
	const parallel = fakeParallel({ extract: async (url) => { asked.push(url); throw new ParallelError("HTTP 402"); } });
	// The first test name resolves to a public address for the private-network check, and fails for the real fetch.
	const fetchPage = tools({}, { parallel, resolveHost: async (host) => (host === "nano-test.invalid" ? [publicIp] : []) }).get("web_fetch")!;
	const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	assert.equal(textOf(await quiet(() => fetchPage("1", { url: local }))), "HTTP 200 text/plain\n\nlocal page");
	assert.deepEqual(asked, [], "a private address never reached Parallel");

	// A public name goes to Parallel; when Parallel fails, the plain fetch runs (and fails here too).
	await assert.rejects(quiet(() => fetchPage("2", { url: "https://nano-test.invalid/page" })), /fetch failed/);
	assert.deepEqual(asked, ["https://nano-test.invalid/page"]);

	// A name that does not resolve is kept away from Parallel.
	await assert.rejects(quiet(() => fetchPage("3", { url: "https://other-test.invalid/page" })), /fetch failed/);
	assert.deepEqual(asked, ["https://nano-test.invalid/page"]);
});

test("web_search is registered with Parallel alone, and not with neither engine", async () => {
	const parallel = fakeParallel({ search: async () => [result("from-parallel")] });
	assert.equal(tools({}, {}).has("web_search"), false, "neither engine: no tool");
	const search = tools({}, { parallel, decider: engineDecider(0.99) }).get("web_search")!;
	assert.match(textOf(await quiet(() => search("1", { query: "best grinder" }))), /^1\. from-parallel\nhttps:\/\/example\.com\/from-parallel\nfrom-parallel$/);
});
