import { resolve } from "node:path";
import { timezoneInfo, updateTravel } from "./timezone.ts";

const config = { dataDir: resolve(process.env.NANO_DATA_DIR ?? resolve(import.meta.dirname, "../data")) };
const [action = "show", timezone, until, extra] = process.argv.slice(2);
try {
	if (action === "set" && timezone && until && extra === undefined) {
		updateTravel(config, { timezone, until });
	} else if (action === "clear" && timezone === undefined) {
		updateTravel(config, null);
	} else if ((action !== "show" && action !== "current") || timezone !== undefined) {
		throw new Error("Usage: nano-tz [show | current | set <IANA zone> <YYYY-MM-DD or ISO timestamp with offset> | clear]");
	}
	const info = timezoneInfo(config);
	console.log(action === "current" ? info.timezone : JSON.stringify(info));
} catch (error) {
	console.error("nano-tz:", (error as Error).message);
	process.exitCode = 1;
}
