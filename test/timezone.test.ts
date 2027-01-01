import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { currentTimezone, loadConfig, localDate, localStamp } from "../src/config.ts";
import { Scheduler } from "../src/scheduler.ts";
import { refreshTimezone, timezoneInfo, updateTravel } from "../src/timezone.ts";

const home = "America/New_York";
const timezone = "America/Los_Angeles";

function setup(t: TestContext) {
	const dataDir = mkdtempSync(join(tmpdir(), "nano-timezone-"));
	t.after(() => rmSync(dataDir, { recursive: true, force: true }));
	writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ timezone: home, keep: true }));
	return loadConfig({ NANO_DATA_DIR: dataDir, NANO_CHANNEL: "stdin" });
}

test("travel includes the last local day across both DST transitions, even with cached state", (t) => {
	const config = setup(t);
	for (const [until, end] of [["2026-03-08", "2026-03-09T07:00Z"], ["2026-11-01", "2026-11-02T08:00Z"]]) {
		const midnight = Date.parse(end);
		updateTravel(config, { timezone, until }, undefined, midnight - 2 * 86_400_000);
		assert.equal(currentTimezone(config, midnight - 1), timezone);
		assert.equal(currentTimezone(config, midnight), home);
	}
});

test("invalid trips cannot replace a good trip, malformed files and invalid TZ fall back safely", (t) => {
	const config = setup(t);
	const now = Date.parse("2026-01-01T12:00Z");
	const until = "2026-01-01T05:00-08:00";
	updateTravel(config, { timezone, until }, undefined, now);
	for (const bad of ["", "No/Such_Place", "+05:00"]) {
		assert.throws(() => updateTravel(config, { timezone: bad, until }, undefined, now));
	}
	for (const bad of ["", "2026-02-30", "2026-02-30T12:00Z", "2025-12-31", "2026-01-01T12:00Z", "2026-02-01T09:00"]) {
		assert.throws(() => updateTravel(config, { timezone, until: bad }, undefined, now));
	}
	assert.equal(currentTimezone(config, now), timezone);
	assert.equal(currentTimezone(config, now + 3_600_000), home);
	writeFileSync(join(config.dataDir, "travel.json"), "{");
	assert.equal(currentTimezone(config, now), home);
	rmSync(join(config.dataDir, "settings.json"));
	assert.equal(currentTimezone(config, now, { TZ: "No/Such_Place" }), "UTC");
});

test("CLI changes reach a running Nano, and a URL answer is shared only for that URL", async (t) => {
	const config = setup(t);
	const url = 'data:application/json,{"timezone":"Europe/Paris"}';
	const env = { ...process.env, NANO_TZ_URL: url, NANO_DATA_DIR: config.dataDir };
	const cli = (...args: string[]) => execFileSync(join(config.appDir, "bin/nano-tz"), args, { env, encoding: "utf8" }).trim();
	await refreshTimezone(config, url);
	assert.equal(cli("current"), "Europe/Paris");
	const until = "2099-11-01";
	assert.deepEqual(JSON.parse(cli("set", timezone, until)), { home, timezone, source: "travel", until });
	assert.equal(timezoneInfo(config, Date.now(), env).timezone, timezone);
	const stamp = new Date("2026-01-02T06:00Z");
	assert.match(localStamp(config, stamp), /PST/);
	assert.equal(localDate(config, stamp), "2026-01-01");
	assert.equal(JSON.parse(cli("clear")).source, "url");
	assert.equal(currentTimezone(config, Date.now(), env), "Europe/Paris");
	assert.equal(currentTimezone(config, Date.now(), { NANO_TZ_URL: "other" }), home);
	assert.deepEqual(JSON.parse(readFileSync(join(config.dataDir, "settings.json"), "utf8")), { timezone: home, keep: true });
});

test("a running scheduler follows travel and returns to home time without rescheduling", async (t) => {
	const config = setup(t);
	const sent: string[] = [];
	const scheduler = new Scheduler(config, {
		async send(_, body) { sent.push(body); },
		async task() { assert.fail(); },
		async background() { assert.fail(); },
	});
	scheduler.add({ name: "morning", kind: "message", body: "hello", cron: "0 9 * * *", spaceId: "owner" });
	updateTravel(config, { timezone, until: "2026-03-08" }, undefined, Date.parse("2026-03-07T12:00Z"));
	await scheduler.tick(new Date("2026-03-08T13:00Z"));
	assert.equal(sent.length, 0);
	await scheduler.tick(new Date("2026-03-08T16:00Z"));
	assert.equal(sent.length, 1);
	await scheduler.tick(new Date("2026-03-09T13:00Z"));
	assert.equal(sent.length, 2);
});
