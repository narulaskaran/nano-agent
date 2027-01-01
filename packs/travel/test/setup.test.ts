import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { scriptedConversation } from "../../../test/helpers/scripted-session.ts";
import { passenger } from "../lib/setup.ts";

test("travel asks in chat and stops asking once the owner supplies the booking name", async () => {
	const nano = await scriptedConversation({ packs: "google,travel" });
	try {
		nano.script([
			(context) => {
				assert.match(JSON.stringify(context), /## Travel setup/);
				return fauxAssistantMessage(fauxToolCall("travel_passenger", { name: "Jane Doe" }), { stopReason: "toolUse" });
			},
			() => fauxAssistantMessage(fauxText("Saved.")),
		]);
		nano.say("Use Jane Doe for my flight bookings.");
		assert.equal(await nano.next(), "Saved.");
		assert.equal(passenger(nano.dataDir), "Jane Doe");
		nano.script([(context) => {
			assert.doesNotMatch(JSON.stringify(context), /## Travel setup/);
			return fauxAssistantMessage(fauxText("Ready."));
		}]);
		nano.say("All set?");
		assert.equal(await nano.next(), "Ready.");
	} finally {
		await nano.conversation.dispose();
	}
});
