import assert from "node:assert/strict";
import { test } from "node:test";
import type { Decider } from "../../../src/decide.ts";
import { type Parallel, ParallelError } from "../../../src/web.ts";
import { webTools } from "../web.ts";

type DecisionResponse = Awaited<ReturnType<Decider["decide"]>>;
const quiet = new AbortController().signal;
/** Stands in for DNS: every test name resolves to a public address. */
const publicHost = async () => [[93, 184, 215, 14].join(".")];

const decider = (parallelP: number): Decider => ({
	allow() {},
	async decide() {
		const choice = parallelP >= 0.5 ? "parallel" : "brave";
		return { model: "test", answers: { engine: { type: "choice", choice, probabilities: { parallel: parallelP, brave: 1 - parallelP } } } } as DecisionResponse;
	},
});

function parallel(extract: Parallel["extract"]): Parallel & { searched: string[] } {
	const searched: string[] = [];
	return {
		searched,
		available: () => true,
		extract,
		async search(query) {
			searched.push(query);
			return [{ title: "Grinder guide", url: "https://example.com/grinders", snippet: "Quiet picks under $100." }];
		},
	};
}

test("side-chat web_fetch reads a public page through Parallel, capped to the side-chat size", async () => {
	const asked: number[] = [];
	const tools = webTools(undefined, {}, { parallel: parallel(async (_url, max) => (asked.push(max), { title: "Menu", text: "Classic ramen $16", cut: false })), resolveHost: publicHost });
	const fetchTool = tools.find((tool) => tool.name === "web_fetch")!;
	assert.equal(await fetchTool.run({ url: "https://example.com/menu" }, quiet), "Read with Parallel Extract: Menu\n\nClassic ramen $16");
	assert.deepEqual(asked, [8000]);
});

test("side-chat web_fetch falls back to the guarded fetch when Parallel fails", async () => {
	const asked: string[] = [];
	const tools = webTools(undefined, { timeoutMs: 300 }, { parallel: parallel(async (url) => { asked.push(url); throw new ParallelError("HTTP 402"); }), resolveHost: publicHost });
	const fetchTool = tools.find((tool) => tool.name === "web_fetch")!;
	// The guarded fetch then refuses or fails on its own terms, as before.
	assert.match(await fetchTool.run({ url: "https://nano-test.invalid/" }, quiet), /^Could not read that page/);
	assert.deepEqual(asked, ["https://nano-test.invalid/"]);
});

test("side-chat web_search exists with Parallel alone and routes research to it", async () => {
	const p = parallel(async () => ({ title: "", text: "", cut: false }));
	const tools = webTools(undefined, {}, { parallel: p, decider: decider(0.98) });
	const search = tools.find((tool) => tool.name === "web_search")!;
	assert.equal(await search.run({ query: "quiet coffee grinder under $100" }, quiet), "1. Grinder guide\nhttps://example.com/grinders\nQuiet picks under $100.");
	assert.deepEqual(p.searched, ["quiet coffee grinder under $100"]);
	assert.equal(webTools(undefined).some((tool) => tool.name === "web_search"), false, "neither engine: no search tool");
});
