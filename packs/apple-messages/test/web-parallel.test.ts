import assert from "node:assert/strict";
import { test } from "node:test";
import { engineDecider, fakeParallel, publicIp, resolvesTo, result } from "../../../test/helpers/web.ts";
import { quiet } from "../../../test/helpers/quiet.ts";
import { webTools } from "../web.ts";

// The Parallel logic itself is tested in test/web-parallel.test.ts; these check the side-chat wiring.
const signal = new AbortController().signal;

test("side-chat web_fetch reads through Parallel at the side-chat size", async () => {
	const asked: number[] = [];
	const parallel = fakeParallel({ extract: async (_url, max) => (asked.push(max), { title: "Menu", text: "Classic ramen $16", cut: false }) });
	const fetchTool = webTools(undefined, {}, { parallel, resolveHost: resolvesTo(publicIp) }).find((tool) => tool.name === "web_fetch")!;
	assert.equal(await quiet(() => fetchTool.run({ url: "https://example.com/menu" }, signal)), "Read with Parallel Extract: Menu\n\nClassic ramen $16");
	assert.deepEqual(asked, [8000]);
});

test("side-chat web_search exists with Parallel alone and routes research to it", async () => {
	const searched: string[] = [];
	const parallel = fakeParallel({ search: async (query) => (searched.push(query), [result("grinders")]) });
	const search = webTools(undefined, {}, { parallel, decider: engineDecider(0.98) }).find((tool) => tool.name === "web_search")!;
	assert.equal(await quiet(() => search.run({ query: "quiet coffee grinder under $100" }, signal)), "1. grinders\nhttps://example.com/grinders\ngrinders");
	assert.deepEqual(searched, ["quiet coffee grinder under $100"]);
	assert.equal(webTools(undefined).some((tool) => tool.name === "web_search"), false, "neither engine: no search tool");
});
