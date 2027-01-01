# How Nano works

What Nano does behind the chat, and the settings that change it. Most settings are described in [.env.example](../.env.example).

## Behavior

- **Background tasks.** Only a task's final answer comes back to the conversation. Tasks cut off by a restart are reported on the next start.
- **Failing scheduled jobs.** Transient errors wait for the next run. A real failure gets one repair attempt, then you are told once.
- **Messages outside a reply.** Reminders, job output and notices from packs go through a durable queue in `data/nano.sqlite`. Each send carries a stable iMessage idempotency key, so a retry after a timeout or a restart never posts it twice. A send that keeps failing is retried for 10 minutes (an unknown chat or a rejected login gives up at once), then you get one "couldn't deliver" note.
- **Filing what you tell it.** When the router judges that a text states something lasting (a decision, preference, plan, or the state of an ongoing matter), a background filer saves it to the knowledge base after the reply, following the KB's own `INDEX.md` rules. The Gmail inbox watch files mail it is sure about the same way. The filer never messages anyone; what it changed, with a copy of each note before the edit, is in `data/capture/`. Set `NANO_CAPTURE=off` to turn off background filing (owner texts fall back to a main-turn reminder hint, and the inbox watch hands everything to the agent).
- **Routing your texts.** Before a model turn, each text gets one decision from the decision model (about 200 ms with Jev). A text that only closes the exchange ("thanks", 👍) gets no reply; slow multi-step work is handed to a background task; a new topic after 20 quiet minutes starts a fresh context window, carrying the last few messages over. Unsure or failed decisions change nothing. Answers and probabilities go to `data/router.jsonl`, never the text. `NANO_ROUTER=off` turns it off.
- **Gated checks.** A scheduled script can have a `gate`: it prints facts, and a decision on whether they are worth telling you runs before anything is sent or any agent starts. It drops what the job already told you.
- **Decisions.** Scripts and scheduled checks can ask `nano-decide` a typed question (yes/no, pick one, rate) about a file or stdin. It asks the decision model: any endpoint that speaks the System One API, for example Jev on OpenRouter (the default with an OpenRouter key, with zero data retention required) or a self-hosted Clef server (`NANO_DECIDE_URL` and `NANO_DECIDE_MODEL`, or a vault connection). It costs a fraction of a model turn. Every decision is logged to `data/decisions.jsonl` with its probabilities, never its input. The decision model may be a cloud service, so private material goes to `nano-local` instead.
- **Private work.** Work marked private runs only on the local model and is refused without one, but its final answer goes through the main model, so keep private instructions narrow.
- **Other programs can message you.** Drop a `.txt` file (sent as is) or a `.json` file (`{"text": "...", "kind": "message" | "task"}`, where `task` hands the text to the agent as instructions) into `data/outbox/`. Write to a temporary name and rename it, so a half-written file is never read.

## Travel and timezones

Text Nano “I'm in Seattle until Sunday” or “I'm back home.” A trip takes effect immediately and ends after the last day in the destination timezone, including on daylight saving weekends. Recurring jobs follow local time. A one-time reminder keeps the instant it was scheduled for.

Nano checks the active trip first, then the last valid answer from the optional `NANO_TZ_URL` (polled every five minutes), then home from `data/settings.json`, then `TZ` or UTC. Clear or expiry restores that order. Set the URL only if you want an external source to take precedence over home.

Packs can call `currentTimezone(config)` from `src/config.ts`. Scripts in Nano can use these commands without model credentials.

```sh
nano-tz show                                      # JSON with home, timezone, source and until
nano-tz current                                   # effective IANA zone only
nano-tz set America/Los_Angeles 2030-03-10         # through Sunday
nano-tz set Europe/Paris 2030-06-03T14:00+02:00   # exact cutoff
nano-tz clear
```

## Voice and personality

Put lasting preferences for Nano's voice and personality in the optional `data/SOUL.md`, or text Nano something like “Use dry humor in casual chats and save that as my default.” Nano reads the file when it opens a new conversation session. An absent or empty file uses the default voice, and background workers use their own instructions.

Deployment-specific operating instructions belong in `data/LOCAL.md`.
