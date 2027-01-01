import { join } from "node:path";
import { writePrivateFile } from "../../../src/json-store.ts";
import { readJson } from "../../google/lib/util.ts";

const path = (dir: string) => join(dir, "travel", "passenger.json");

export function passenger(dir: string): string | undefined {
	const value = readJson<{ name?: unknown }>(path(dir))?.name;
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

export function savePassenger(dir: string, name: string): void {
	if (!/\p{L}/u.test(name)) throw new Error("Give the full passenger name printed on the ticket.");
	writePrivateFile(path(dir), JSON.stringify({ name: name.trim() }));
}
