import { sameZone, timezoneInfo, updateTravel, validZone } from "../../../src/timezone.ts";
import { type CalendarEvent, declined } from "../../google/lib/calendar.ts";
import { bodyText, emailOf, header, type Message, stripQuoted } from "../../google/lib/gmail.ts";
import { CALENDAR, type Ctx, GMAIL } from "../../google/lib/http.ts";
import { dataDir, htmlToText, isoDate } from "../../google/lib/util.ts";

const HOUR = 3_600_000;
const carriers: Record<string, [string, ...string[]]> = {
	AA: ["AAL", "aa.com"], AC: ["ACA", "aircanada.com", "aircanada.ca"], AS: ["ASA", "alaskaair.com"],
	B6: ["JBU", "jetblue.com"], DL: ["DAL", "delta.com"], UA: ["UAL", "united.com"],
	WN: ["SWA", "southwest.com"], WS: ["WJA", "westjet.com"],
};

// Calendar can put just the departure airport in location and a city in the title.
const airports: Record<string, string[]> = {
	"NEW YORK": ["JFK", "EWR", "LGA"], "SAN FRANCISCO": ["SFO"], "LOS ANGELES": ["LAX"],
	SEATTLE: ["SEA"], DENVER: ["DEN"], CHICAGO: ["ORD", "MDW"], BOSTON: ["BOS"],
};

interface Leg {
	carrier: string;
	number: string;
	ident: string;
	domains: string[];
	departure: number;
	date: string;
	from: string;
	to: string[];
}

export function candidate(event: CalendarEvent, now: number): Leg | undefined {
	if (event.status === "cancelled" || declined(event) || !event.start?.dateTime || !event.end?.dateTime) return;
	const departure = Date.parse(event.start.dateTime);
	const end = Date.parse(event.end.dateTime);
	if (!(departure <= now && end > departure && end > now - 12 * HOUR && end <= now + 2 * HOUR)) return;
	const text = `${event.summary ?? ""} ${htmlToText(event.description ?? "")}`.toUpperCase();
	if (/\bCANCELL?ED\b/.test(text)) return;
	const flight = [...text.matchAll(/\b([A-Z][A-Z\d])\s*0*(\d{1,4})\b/g)].find((m) => carriers[m[1]]);
	if (!flight) return;
	const [, carrier, number] = flight;
	const [icao, ...domains] = carriers[carrier];
	const route = /\b([A-Z]{3})\s*(?:→|->|–|-|\bTO\b)\s*([A-Z]{3})\b/.exec(text);
	const city = /^FLIGHT TO (.+?)\s*\(/.exec(text)?.[1];
	const from = route?.[1] ?? /\b([A-Z]{3})\b/.exec(event.location ?? "")?.[1];
	const to = route ? [route[2]] : city && (airports[city] ?? (/^[A-Z]{3}$/.test(city) ? [city] : undefined));
	if (!from || !to || to.includes(from)) return;
	const date = validZone(event.start.timeZone) ? isoDate(departure, event.start.timeZone) : event.start.dateTime.slice(0, 10);
	return { carrier, number, ident: icao + number, domains, departure, date, from, to };
}

function mentionsDate(text: string, date: string): boolean {
	const [year, , day] = date.split("-");
	const month = new Date(date).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
	const names = `(?:${month}|${month.slice(0, 3)})`;
	const monthDay = `(?:${names} +0?${Number(day)}|0?${Number(day)} +${names})`;
	return text.includes(date) || text.includes(date.replaceAll("-", "/")) ||
		new RegExp(`\\b${monthDay}\\b(?:,? +${year}\\b|(?!,? +\\d{4}\\b))`, "i").test(text);
}

function words(text: string): string {
	return text.normalize("NFKC").toUpperCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Require a passenger field. A greeting, purchaser or forwarded itinerary isn't enough. */
export function reservation(message: Message, leg: Leg, traveler: string): string | null | undefined {
	const sender = emailOf(header(message.payload, "From")).split("@").at(-1);
	const subject = header(message.payload, "Subject");
	if (!leg.domains.some((domain) => sender === domain || sender?.endsWith("." + domain)) || /^(fw|fwd|re):/i.test(subject)) return;
	const body = stripQuoted(bodyText(message.payload)).replace(/\s+/g, " ");
	if (!mentionsDate(body, leg.date)) return;
	if (/\bcancel(?:led|ed|lation)\b/i.test(subject) || /\b(?:flight|reservation|trip) (?:has been |is )?cancell?ed\b/i.test(body)) return null;
	const name = words(traveler);
	const parts = name.split(" ");
	const reversed = [...parts.slice(-1), ...parts.slice(0, -1)].join(" ");
	const field = "(?:PASSENGER|TRAVELL?ER|GUEST|FLYER)(?: ?S)?(?: (?:NAME|DETAILS|INFORMATION|1))?";
	if (!name || !new RegExp(`\\b${field} (?:${name}|${reversed})(?: |$)`).test(words(body))) return;
	if (!new RegExp(`\\b${leg.carrier} *0*${leg.number}\\b`, "i").test(body)) return;
	const codes: string[] = body.match(/\b[A-Z]{3}\b/g) ?? [];
	const origin = codes.indexOf(leg.from);
	if (origin < 0) return;
	return codes.slice(origin + 1).find((airport) => leg.to.includes(airport));
}

async function destination(ctx: Ctx, leg: Leg, traveler: string): Promise<string | undefined> {
	const q = `newer_than:365d {"${leg.carrier}${leg.number}" "${leg.carrier} ${leg.number}"}`;
	const { messages = [] } = await ctx.api.get<{ messages?: { id: string }[] }>(`${GMAIL}/messages`, { q, maxResults: 10 });
	for (const { id } of messages) {
		const message = await ctx.api.get<Message>(`${GMAIL}/messages/${encodeURIComponent(id)}`, { format: "full" });
		const airport = reservation(message, leg, traveler);
		// Gmail returns the newest messages first. A cancellation vetoes an older receipt.
		if (airport === null) return;
		if (airport) return airport;
	}
}

interface Activity {
	permaLink?: string;
	flightStatus?: string;
	origin?: { iata?: string };
	destination?: { iata?: string; TZ?: string };
	gateDepartureTimes?: { scheduled?: number };
	landingTimes?: { actual?: number };
	cancelled?: boolean;
	diverted?: boolean;
}

/** Parse public activity data as JSON. Never execute third-party scripts. */
export function landing(html: string, leg: Leg, to: string, now: number) {
	const json = /\btrackpollBootstrap\s*=\s*(\{[\s\S]*?\})\s*;\s*<\/script>/.exec(html)?.[1];
	if (!json) throw new Error("Missing flight activity");
	const { flights } = JSON.parse(json) as { flights: Record<string, { activityLog?: { flights?: Activity[] } }> };
	for (const { activityLog } of Object.values(flights)) {
		for (const row of activityLog?.flights ?? []) {
			if (row.cancelled !== false || row.diverted !== false || !row.permaLink?.startsWith(`/live/flight/${leg.ident}/history/`)) continue;
			if (/cancel|divert/i.test(row.flightStatus ?? "")) continue;
			if (row.origin?.iata !== leg.from || row.destination?.iata !== to) continue;
			// Flight numbers repeat daily. History URLs use UTC, even for late local departures.
			const scheduled = row.gateDepartureTimes?.scheduled;
			const actual = row.landingTimes?.actual;
			if (!scheduled || !Number.isFinite(scheduled) || Math.abs(scheduled * 1000 - leg.departure) > HOUR) continue;
			if (!actual || !Number.isFinite(actual) || actual <= scheduled || actual * 1000 > now || actual * 1000 < now - 12 * HOUR) continue;
			const timezone = row.destination.TZ?.replace(/^:/, "");
			if (validZone(timezone)) return { timezone, at: actual * 1000 };
		}
	}
}

export async function checkFlights(ctx: Ctx, traveler: string, days: number, signal: AbortSignal, completed: Set<string>) {
	const { io } = ctx;
	const config = { dataDir: dataDir(io.env) };
	const now = io.now();
	ctx.auth.require("calendar.read");
	ctx.auth.require("gmail.read");
	const calendar = encodeURIComponent(io.env.TRAVEL_CALENDAR || "primary");
	const { items = [] } = await ctx.api.get<{ items?: CalendarEvent[] }>(`${CALENDAR}/calendars/${calendar}/events`, {
		singleEvents: true, timeMin: new Date(now - 12 * HOUR).toISOString(), timeMax: new Date(now).toISOString(), maxResults: 250,
	});

	// Only keep ids of completed events in the current window. Core orders
	// observations by landing time, including after process restarts.
	const ids = new Set(items.map((event) => event.id));
	for (const id of completed) if (!ids.has(id)) completed.delete(id);
	for (const event of items) {
		if (signal.aborted) return;
		if (completed.has(event.id)) continue;
		const leg = candidate(event, now);
		if (!leg) continue;
		try {
			const to = await destination(ctx, leg, traveler);
			if (!to || signal.aborted) continue;
			// A separate unauthenticated fetch. Only the public flight identifier leaves Google.
			const response = await io.fetch(`https://www.flightaware.com/live/flight/${leg.ident}`, {
				signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
			});
			if (!response.ok) throw new Error("Flight status unavailable");
			const result = landing(await response.text(), leg, to, now);
			if (!result || signal.aborted) continue;
			const { timezone, at } = result;
			const { home } = timezoneInfo(config, now, io.env);
			const until = new Date(at + days * 24 * HOUR).toISOString();
			updateTravel(config, sameZone(timezone, home) ? null : { timezone, until }, at, now);
			completed.add(event.id);
		} catch {
			if (!signal.aborted) io.err("travel: flight verification failed, will retry next poll");
		}
	}
}
