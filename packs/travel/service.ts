import { setTimeout as sleep } from "node:timers/promises";
import type { PackServiceContext } from "../../src/packs.ts";
import { Auth } from "../google/lib/auth.ts";
import { realIo } from "../google/lib/cli.ts";
import { checkFlights } from "./lib/flights.ts";
import { Api } from "../google/lib/http.ts";
import { type Io, ownerTimezone } from "../google/lib/util.ts";

import { passenger } from "./lib/setup.ts";

export default async function service({ signal, config }: Pick<PackServiceContext, "signal" | "config">, io: Io = realIo()) {
	if (!config.packs.includes("google")) throw new Error("Enable the google pack to check flights.");
	const days = Number(io.env.TRAVEL_DAYS || 14);
	if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("Use 1–365 for TRAVEL_DAYS.");
	const completed = new Set<string>();
	while (!signal.aborted) {
		const traveler = passenger(config.dataDir);
		if (!traveler) {
			await sleep(30_000, undefined, { signal }).catch(() => {});
			continue;
		}
		try {
			const auth = new Auth(io);
			await checkFlights({ io, auth, api: new Api(io, auth), tz: ownerTimezone(io.env, io.now()) }, traveler, days, signal, completed);
		} catch {
			if (!signal.aborted) io.err("travel: could not check flights, verify Gmail and Calendar read access");
		}
		await sleep(30 * 60_000, undefined, { signal }).catch(() => {});
	}
}
