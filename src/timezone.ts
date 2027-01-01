import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "./json-store.ts";

type Location = { dataDir: string };
type Environment = Record<string, string | undefined>;
interface Trip {
	timezone: string;
	/** Inclusive destination date, or an exclusive instant with an explicit offset. */
	until: string;
}
interface State {
	updatedAt: number;
	trip: Trip | null;
}

const zones = new Map<string, Intl.DateTimeFormat>();
export function validZone(tz: unknown): tz is string {
	if (typeof tz !== "string" || !tz || /^[+-]/.test(tz)) return false;
	if (zones.has(tz)) return true;
	try {
		zones.set(tz, new Intl.DateTimeFormat("en-CA", { timeZone: tz }));
		return true;
	} catch {
		return false;
	}
}

/** Match aliases such as US/Eastern and America/New_York without equating zones with the same offset. */
export function sameZone(left: string, right: string): boolean {
	return validZone(left) && validZone(right) && zones.get(left)!.resolvedOptions().timeZone === zones.get(right)!.resolvedOptions().timeZone;
}

// Settings are edited in place. The other files are replaced atomically, possibly
// multiple times within one clock tick, so also check the inode.
const cache = new Map<string, { mtime: number; ino: number; value: unknown }>();
function read<T>(path: string): T | undefined {
	const info = statSync(path, { throwIfNoEntry: false });
	if (!info) {
		cache.delete(path);
		return;
	}
	const previous = cache.get(path);
	if (previous?.mtime === info.mtimeMs && previous.ino === info.ino) return previous.value as T;
	const value = JSON.parse(readFileSync(path, "utf8"));
	cache.set(path, { mtime: info.mtimeMs, ino: info.ino, value });
	return value;
}

function savedZone(path: string): string | undefined {
	try {
		const zone = read<{ timezone: unknown }>(path)?.timezone;
		if (validZone(zone)) return zone;
	} catch {
		// Invalid or unreadable settings fall through to the next source.
	}
}

// Share the poller's last good answer with independent CLI processes. Do not
// store a potentially sensitive URL or reuse an answer after the URL changes.
function syncPath(config: Location, url: string): string {
	const key = createHash("sha256").update(url).digest("hex");
	return join(config.dataDir, `timezone-sync-${key}.json`);
}

export async function refreshTimezone(config: Location, url: string): Promise<void> {
	const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
	if (!response.ok) return;
	const { timezone } = await response.json() as { timezone?: unknown };
	const path = syncPath(config, url);
	if (validZone(timezone) && savedZone(path) !== timezone) writePrivateFile(path, JSON.stringify({ timezone }));
}

export function startTimezoneSync(config: Location, url: string | undefined): void {
	if (!url) return;
	const refresh = () => refreshTimezone(config, url).catch(() => {}); // keep the last known zone
	void refresh();
	setInterval(refresh, 5 * 60_000).unref();
}

function active(trip: Trip, now: number): boolean {
	const { timezone, until } = trip;
	if (!validZone(timezone) || typeof until !== "string") return false;
	const date = until.slice(0, 10);
	const midnight = Date.parse(date);
	if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return false;
	// Compare civil dates directly. A local day may have 23 or 25 hours.
	if (until === date) return zones.get(timezone)!.format(now) <= date;
	return /^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(until) && now < Date.parse(until);
}

export function timezoneInfo(config: Location, now = Date.now(), env: Environment = process.env) {
	const saved = savedZone(join(config.dataDir, "settings.json"));
	const home = saved ?? (validZone(env.TZ) ? env.TZ : "UTC");
	try {
		const trip = read<State>(join(config.dataDir, "travel.json"))?.trip;
		if (trip && active(trip, now)) return { home, timezone: trip.timezone, source: "travel", until: trip.until };
	} catch {
		// Never let bad travel state stop the scheduler.
	}
	const synced = env.NANO_TZ_URL && savedZone(syncPath(config, env.NANO_TZ_URL));
	return { home, timezone: synced || home, source: synced ? "url" : "home", until: null };
}

export function currentTimezone(config: Location, now = Date.now(), env: Environment = process.env): string {
	return timezoneInfo(config, now, env).timezone;
}

/** A clear also records its time so a delayed or repeated observation cannot undo it. */
export function updateTravel(config: Location, trip: Trip | null, observedAt?: number, now = Date.now()): boolean {
	const path = join(config.dataDir, "travel.json");
	if (trip && !active(trip, now)) throw new Error("Expected an IANA zone and an unexpired date or timestamp with offset.");
	if (observedAt !== undefined) {
		if (!Number.isFinite(observedAt) || observedAt > now || observedAt <= (read<State>(path)?.updatedAt ?? 0)) return false;
	}
	const state: State = { updatedAt: observedAt ?? now, trip };
	writePrivateFile(path, JSON.stringify(state));
	return true;
}
