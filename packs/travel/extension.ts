import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { PackContext } from "../../src/packs.ts";
import { passenger, savePassenger } from "./lib/setup.ts";

export default function travel({ config, worker, spaceId, Type }: PackContext): ExtensionFactory {
	return (pi) => {
		if (worker || !config.packs.includes("google") || (config.owner && spaceId !== config.owner)) return;
		pi.on("before_agent_start", async (event) => {
			if (passenger(config.dataDir)) return;
			return { systemPrompt: event.systemPrompt + `

## Travel setup
During the next direct owner conversation, ask once for the full passenger name printed on their airline tickets. Explain that Nano matches Gmail reservations to Calendar flights and checks the flight number with FlightAware to switch timezones after landing. Respect deferrals. Never ask during automated work. Use travel_passenger only with the owner's explicit answer, never a guess from their profile or mail.` };
		});
		pi.registerTool({
			name: "travel_passenger",
			label: "Save passenger name",
			description: "Set or correct the owner's full airline booking name only when supplied directly by the owner for flight monitoring.",
			parameters: Type.Object({ name: Type.String() }),
			async execute(_id, { name }) {
				savePassenger(config.dataDir, name);
				return { content: [{ type: "text", text: "Passenger name saved. Flight checks use it automatically." }], details: {} };
			},
		});
	};
}
