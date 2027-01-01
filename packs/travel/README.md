# Travel

Enable `NANO_PACKS=core,google,travel` and [connect Google](../google/README.md) with Gmail and Calendar read access. In chat Nano asks for the passenger name printed on tickets. You can correct it in chat later. The name stays in a private file under the data directory.

Flight detection and automatic timezone switching are on when the pack is enabled. Checks begin within 30 seconds of setup and repeat every 30 minutes. No scheduler entries are needed. Remove travel from the pack list and recreate Nano to disable checks. Use `nano-tz clear` to end an existing trip early.

Optional settings are `TRAVEL_CALENDAR` (primary by default) and `TRAVEL_DAYS` (1–365, default 14).

- Calendar supplies a timed flight leg with a flight number and airport pair, for example `AS 21 JFK → SEA`. A title like `Flight to Seattle (AS 21)` with a departure code in the location also works for selected cities. The check covers scheduled arrivals from 12 hours ago to two hours ahead, once departure has passed.
- Gmail must have a direct airline message with the matching flight, departure date, airport codes and a labeled passenger name. The supported carriers are AA, AC, AS, B6, DL, UA, WN and WS. Forwarded itineraries, agency bookings and unfamiliar formats can be missed. Unverified legs are retried within the window.
- After that match, Nano requests the public flight page from FlightAware using the flight identifier. No Google token, passenger name or message content goes with it. The check needs an actual touchdown time for the matching departure and route. Estimates, cancellations, diversions, missing data and unknown zones leave the timezone alone. The public page format can change.
- A landing sets Nano's [core travel override](../../docs/how-it-works.md#travel-and-timezones) for 14 days from touchdown by default. A landing in the home zone clears it. Newer changes win, so an old landing cannot undo a manual correction or extend an expiry on restart. Only completed event IDs are held in memory during the polling window.
