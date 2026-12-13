import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { ComposeTool } from "../../src/compose.ts";
import type { Decider } from "../../src/decide.ts";
import { htmlToText } from "../../src/tools.ts";
import { formatResults, type Parallel, restrictedAddress, routedSearch, type SearchResult, skipParallel } from "../../src/web.ts";

/**
 * The only two tools a chat draft may use: web search and fetching a public page. Both are read-only GETs with no cookies, no
 * credentials and no way to reach anything but the public internet. Their results are untrusted text for the model to read.
 */

const SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 1024 * 1024;
const MAX_CHARS = 8000;
const MAX_REDIRECTS = 3;
const RESULTS = 5;

export { restrictedAddress };

/** Overrides for tests only. Production uses the defaults. */
export interface WebPolicy {
	blocked: (address: string) => boolean;
	ports: number[];
	searchUrl: string;
	timeoutMs: number;
}
const DEFAULT_POLICY: WebPolicy = { blocked: restrictedAddress, ports: [80, 443], searchUrl: SEARCH_URL, timeoutMs: TIMEOUT_MS };

class Refused extends Error {}

type Reply = { status: number; type: string; location?: string; body: string };

/** One GET with every connection address checked as it is made, so a name that changes its answer cannot get past the check. */
function get(url: URL, signal: AbortSignal, policy: WebPolicy): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const secure = url.protocol === "https:";
		const port = Number(url.port || (secure ? 443 : 80));
		if (!secure && url.protocol !== "http:") return reject(new Refused("only http and https pages"));
		if (url.username || url.password) return reject(new Refused("no credentials in the address"));
		if (!policy.ports.includes(port)) return reject(new Refused("not a standard web port"));
		const host = url.hostname.replace(/^\[|\]$/g, "");
		if (isIP(host) && policy.blocked(host)) return reject(new Refused("not a public web address"));
		const req = (secure ? httpsRequest : httpRequest)(url, {
			method: "GET",
			signal,
			agent: false,
			headers: { "user-agent": "Mozilla/5.0 (compatible; Nano)", accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.1" },
			lookup: (name, options, callback) => {
				dnsLookup(name, { ...options, all: true }, (error, addresses) => {
					if (error) return (callback as any)(error);
					if (!addresses.length || addresses.some((item) => policy.blocked(item.address))) return (callback as any)(new Refused("not a public web address"));
					if ((options as { all?: boolean }).all) (callback as any)(null, addresses);
					else (callback as any)(null, addresses[0]!.address, addresses[0]!.family);
				});
			},
		}, (response) => {
			const type = String(response.headers["content-type"] ?? "");
			const location = typeof response.headers.location === "string" ? response.headers.location : undefined;
			const status = response.statusCode ?? 0;
			if (location && status >= 300 && status < 400) {
				response.resume();
				return resolve({ status, type, location, body: "" });
			}
			if (!/^(text\/|application\/(json|xml|xhtml\+xml|[a-z.+-]*\+(json|xml)))/i.test(type) && type) {
				response.destroy();
				return reject(new Refused(`not a text page (${type.split(";")[0]})`));
			}
			const chunks: Buffer[] = [];
			let size = 0;
			response.on("data", (chunk: Buffer) => {
				size += chunk.length;
				chunks.push(chunk);
				if (size > MAX_BYTES) response.destroy();
			});
			const finish = () => resolve({ status, type, body: Buffer.concat(chunks).subarray(0, MAX_BYTES).toString("utf8") });
			response.on("end", finish);
			response.on("close", finish);
			response.on("error", reject);
		});
		req.on("error", reject);
		req.end();
	});
}

export async function publicFetch(rawUrl: string, signal: AbortSignal, policy: WebPolicy = DEFAULT_POLICY): Promise<string> {
	let url = new URL(rawUrl);
	for (let hop = 0; ; hop++) {
		const reply = await get(url, signal, policy);
		if (reply.location) {
			if (hop >= MAX_REDIRECTS) throw new Refused("too many redirects");
			url = new URL(reply.location, url);
			continue;
		}
		const readable = /html/i.test(reply.type) ? htmlToText(reply.body) : reply.body;
		return `HTTP ${reply.status} ${reply.type.split(";")[0]}\n\n${readable.length > MAX_CHARS ? `${readable.slice(0, MAX_CHARS)}\n[cut at ${MAX_CHARS} of ${readable.length} characters]` : readable}`;
	}
}

async function search(query: string, count: number, key: string, signal: AbortSignal, policy: WebPolicy): Promise<SearchResult[]> {
	const url = new URL(policy.searchUrl);
	url.searchParams.set("q", query.slice(0, 300));
	url.searchParams.set("count", String(count));
	const response = await fetch(url, { signal, redirect: "error", headers: { accept: "application/json", "x-subscription-token": key } });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const data = (await response.json()) as { web?: { results?: { title?: string; url?: string; description?: string; age?: string }[] } };
	return (data.web?.results ?? []).map((item) => ({ title: item.title ?? "", url: item.url ?? "", snippet: htmlToText(item.description ?? ""), ...(item.age ? { age: item.age } : {}) }));
}

function stringArg(args: Record<string, unknown>, name: string, max: number): string {
	const value = args[name];
	if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${name} must be a short string`);
	return value.trim();
}

/**
 * The two tools. `search` is left out with neither a Brave key nor Parallel. A failed search abandons the draft; a failed
 * page read is reported to the model. With Parallel (src/web.ts), a page is read through Parallel Extract first and a search
 * goes to whichever engine the decision model picks; the plain fetch and Brave remain the fallbacks.
 */
export function webTools(braveApiKey: string | undefined, policy: Partial<WebPolicy> = {}, options: { parallel?: Parallel; decider?: Decider; resolveHost?: (host: string) => Promise<string[]> } = {}): ComposeTool[] {
	const rules = { ...DEFAULT_POLICY, ...policy };
	const limit = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(rules.timeoutMs)]);
	const parallel = options.parallel?.available() ? options.parallel : undefined;
	const log = (line: string) => console.error(`nano: Apple Messages ${line}`);
	const tools: ComposeTool[] = [];
	if (braveApiKey || parallel) {
		const brave = braveApiKey ? (query: string, count: number, signal?: AbortSignal) => search(query, count, braveApiKey, limit(signal ?? new AbortController().signal), rules) : undefined;
		tools.push({
			name: "web_search",
			description: "Search the public web. Returns titles, URLs and snippets.",
			parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
			run: async (args, signal) => {
				const results = await routedSearch({
					query: stringArg(args, "query", 300),
					count: RESULTS,
					signal,
					decider: options.decider,
					parallel,
					brave,
					source: "apple-messages-web-search",
					log: (line) => log(`web_search: ${line}`),
				});
				return formatResults(results).slice(0, MAX_CHARS);
			},
		});
	}
	tools.push({
		name: "web_fetch",
		description: "Read a public web page by its http or https address and return its text.",
		parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
		async run(args, signal) {
			const url = stringArg(args, "url", 2000);
			if (parallel) {
				const skip = await skipParallel(url, options.resolveHost, signal);
				if (!skip) {
					try {
						const page = await parallel.extract(url, MAX_CHARS, signal);
						log("web_fetch: Parallel Extract");
						return `Read with Parallel Extract${page.title ? `: ${page.title}` : ""}\n\n${page.text}${page.cut ? `\n[cut at ${MAX_CHARS} characters]` : ""}`;
					} catch (error) {
						if (signal.aborted) throw error;
						log(`web_fetch: direct, Parallel failed (${(error as Error)?.message ?? error})`);
					}
				} else log(`web_fetch: direct (${skip})`);
			}
			const bounded = limit(signal);
			try {
				return await publicFetch(url, bounded, rules);
			} catch (error) {
				if (signal.aborted) throw error;
				return `Could not read that page: ${error instanceof Refused ? error.message : bounded.aborted ? "timed out" : "request failed"}.`;
			}
		},
	});
	return tools;
}
