import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { timezoneInfo, updateTravel } from "../../../src/timezone.ts";
import { Auth, READ_ONLY_SCOPES } from "../../google/lib/auth.ts";
import { realIo } from "../../google/lib/cli.ts";
import { candidate, checkFlights, landing, reservation } from "../lib/flights.ts";
import { Api } from "../../google/lib/http.ts";
import { ownerTimezone } from "../../google/lib/util.ts";
import { loadConfig } from "../../../src/config.ts";
import { passenger, savePassenger } from "../lib/setup.ts";
import service from "../service.ts";

const traveler = "Jane Doe";
const now = Date.parse("2026-11-02T08:00Z");
const event = {
	id: "leg",
	summary: "Flight to Seattle (AS 21)",
	location: "New York (JFK)",
	start: { dateTime: "2026-11-02T01:00:00Z", timeZone: "America/New_York" },
	end: { dateTime: "2026-11-02T07:30:00Z" },
};
const leg = candidate(event, now)!;
const ticket = "Traveler: Jane Doe\nAS21 November 1, 2026 JFK to SEA";
function mail(text = ticket, subject = "Trip confirmation", domain = "mail.alaskaair.com") {
	return { id: "receipt", threadId: "thread", payload: {
		headers: [{ name: "From", value: "reservations@" + domain }, { name: "Subject", value: subject }],
		mimeType: "text/plain", body: { data: Buffer.from(text).toString("base64url") },
	} };
}
const actual = (now - 30 * 60_000) / 1000;
const row = {
	permaLink: "/live/flight/ASA21/history/20261102/0100Z/KJFK/KSEA",
	cancelled: false, diverted: false, origin: { iata: "JFK" }, destination: { iata: "SEA", TZ: ":America/Los_Angeles" },
	gateDepartureTimes: { scheduled: Date.parse(event.start.dateTime) / 1000 },
	landingTimes: { actual },
};
function page(...rows: unknown[]) {
	return `<script>var trackpollBootstrap = ${JSON.stringify({ flights: { flight: { activityLog: { flights: rows } } } })};</script>`;
}

test("discovery uses departure-local dates, airport routes and Google city titles", () => {
	assert.equal(leg.date, "2026-11-01");
	assert.equal(leg.from, "JFK");
	assert.deepEqual(leg.to, ["SEA"]);
	assert.equal(candidate({ ...event, summary: "B6 123 SEA → JFK" }, now)?.ident, "JBU123");
	assert.deepEqual(candidate({ ...event, summary: "Flight to New York (UA 42)", location: "SEA" }, now)?.to, ["JFK", "EWR", "LGA"]);
	assert.equal(candidate({ ...event, status: "cancelled" }, now), undefined);
	assert.equal(candidate({ ...event, attendees: [{ self: true, responseStatus: "declined" }] }, now), undefined);
	assert.equal(candidate(event, now + 12 * 3_600_000), undefined);
	assert.equal(candidate(event, now - 8 * 3_600_000), undefined);
});

test("the reservation must match the passenger, route, flight and date", () => {
	assert.equal(reservation(mail(), leg, traveler), "SEA");
	assert.equal(reservation(mail("Passenger Name: Jane Doe AS 21 JFK SEA 2026-11-01"), leg, traveler), "SEA");
	assert.equal(reservation(mail("Passenger(s): DOE/JANE AS 21 JFK SEA Nov 1"), leg, traveler), "SEA");
	assert.equal(reservation(mail(ticket, "Trip cancelled"), leg, traveler), null);
	assert.equal(reservation(mail(ticket, "Fwd: receipt"), leg, traveler), undefined);
	assert.equal(reservation(mail(ticket, "Receipt", "example.com"), leg, traveler), undefined);
	for (const text of [
		ticket.replace("Traveler:", "Purchaser:") + " Passenger: John Smith", ticket.replace("Doe", "Doerr"),
		ticket.replace("2026", "2025"), ticket.replace("1,", "11,"), ticket.replace("AS21", "AS212"),
		ticket.replace("JFK to SEA", "SEA to JFK"), ticket.replace("SEA", "SFO"),
	]) assert.equal(reservation(mail(text), leg, traveler), undefined);
});

test("only actual landings of the matching leg can select a zone", () => {
	for (const change of [
		{ landingTimes: { estimated: actual } }, { landingTimes: { actual: now / 1000 + 1 } },
		{ cancelled: true }, { diverted: true }, { gateDepartureTimes: { scheduled: row.gateDepartureTimes.scheduled - 86400 } },
		{ origin: { iata: "LGA" } }, { destination: { iata: "SFO", TZ: row.destination.TZ } },
		{ destination: { iata: "SEA", TZ: "Fake/Zone" } }, { permaLink: "/live/flight/ASA211/history/" },
	]) assert.equal(landing(page({ ...row, ...change }), leg, "SEA", now), undefined);
	assert.deepEqual(landing(page({ ...row, diverted: true }, row), leg, "SEA", now), { timezone: "America/Los_Angeles", at: actual * 1000 });
});

test("travel requires Google and waits for a private booking name from chat", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "nano-setup-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = loadConfig({ NANO_DATA_DIR: dir, NANO_CHANNEL: "stdin", NANO_PACKS: "travel" });
	const io = { ...realIo(), env: { NANO_DATA_DIR: dir }, fetch: async () => assert.fail(), err: () => assert.fail() };
	const controller = new AbortController();
	const ctx = { config, signal: controller.signal };
	await assert.rejects(service(ctx, io), /google pack/);
	config.packs.push("google");
	const waiting = service(ctx, io);
	controller.abort();
	await waiting;
	assert.equal(passenger(dir), undefined);
	assert.throws(() => savePassenger(dir, " "));
	savePassenger(dir, traveler);
	assert.equal(passenger(dir), traveler);
});

test("read-only polls retry late mail, deduplicate, respect a later clear and clear on a return home", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "nano-flight-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "google"));
	writeFileSync(join(dir, "google/token.json"), JSON.stringify({
		token: "test", refresh_token: "test", scopes: READ_ONLY_SCOPES, expiry: new Date(now + 60_000 * 60).toISOString(),
	}));
	let messages = [mail("Passenger: John Smith")];
	let statusRequests = 0;
	const io = {
		...realIo(), env: { NANO_DATA_DIR: dir, TZ: "America/New_York" }, now: () => now,
		err: (message: string) => assert.fail(message),
		fetch: (async (input, init) => {
			const url = new URL(String(input));
			if (url.host === "www.flightaware.com") {
				assert.equal(url.pathname, "/live/flight/ASA21");
				assert.equal(new Headers(init?.headers).has("authorization"), false);
				statusRequests++;
				return new Response(page(row));
			}
			assert.equal(init?.method, "GET");
			if (url.pathname.endsWith("/primary/events")) return Response.json({ items: [event] });
			if (url.pathname.endsWith("/messages")) return Response.json({ messages: messages.map((_, id) => ({ id })) });
			if (url.pathname.includes("/messages/")) return Response.json(messages[Number(url.pathname.split("/").at(-1))]);
			assert.fail(url.pathname);
		}) as typeof fetch,
	};
	const auth = new Auth(io);
	const ctx = { io, auth, api: new Api(io, auth), tz: io.env.TZ };
	const completed = new Set<string>();
	const config = { dataDir: dir };
	const poll = () => checkFlights(ctx, traveler, 14, new AbortController().signal, completed);
	await poll();
	messages = [mail(ticket, "Reservation cancelled"), mail()];
	await poll();
	assert.equal(statusRequests, 0);
	messages = [mail()];
	await poll();
	await poll();
	assert.equal(statusRequests, 1);
	assert.equal(ownerTimezone(io.env, now), "America/Los_Angeles");
	assert.equal(timezoneInfo(config, now, io.env).until, "2026-11-16T07:30:00.000Z");
	updateTravel(config, null, undefined, now);
	completed.clear(); // restart
	await poll();
	assert.equal(ownerTimezone(io.env, now), "America/New_York");
	io.env.TZ = "US/Pacific";
	updateTravel(config, { timezone: "Asia/Tokyo", until: "2026-11-10" }, undefined, now - 3_600_000);
	completed.clear();
	await poll();
	assert.equal(timezoneInfo(config, now, io.env).source, "home");
});
