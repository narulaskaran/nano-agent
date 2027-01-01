import { setTimeout as sleep } from "node:timers/promises";
import type { PackServiceContext } from "../../src/packs.ts";
import { Auth } from "./lib/auth.ts";
import { realIo } from "./lib/cli.ts";
import { checkFlights } from "./lib/flights.ts";
import { Api } from "./lib/http.ts";
import { type Io, ownerTimezone } from "./lib/util.ts";

export default async function service({ signal }: Pick<PackServiceContext, "signal">, io: Io = realIo()) {
	if (io.env.GOOGLE_FLIGHT_TIMEZONES !== "1") return;
	const traveler = io.env.GOOGLE_FLIGHT_TRAVELER?.trim();
	const days = Number(io.env.GOOGLE_FLIGHT_DAYS || 14);
	if (!traveler || !Number.isInteger(days) || days < 1 || days > 365) {
		throw new Error("Set GOOGLE_FLIGHT_TRAVELER and use 1–365 for GOOGLE_FLIGHT_DAYS.");
	}
	const completed = new Set<string>();
	while (!signal.aborted) {
		try {
			const auth = new Auth(io);
			await checkFlights({ io, auth, api: new Api(io, auth), tz: ownerTimezone(io.env, io.now()) }, traveler, days, signal, completed);
		} catch {
			if (!signal.aborted) io.err("google: could not check flights, verify Gmail and Calendar read access");
		}
		await sleep(30 * 60_000, undefined, { signal }).catch(() => {});
	}
}
