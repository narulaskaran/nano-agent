# Packs

A pack adds one capability. List the ones you want in `NANO_PACKS` in `.env` (for example `core,google`) and run `docker compose up -d`. A pack's own settings are in its `env.example`.

| Pack | What it adds |
|---|---|
| `core` | Scheduling patterns for reminders, monitors and heartbeats. |
| `google` | Gmail and Google Calendar, connected over chat. [Setup](google/README.md) |
| `travel` | [Automatic timezone changes after verified landings](travel/README.md). Requires `google`. |
| `apple-messages` | Streams, searches and reads the owner's synced Messages from a Mac, with on-demand attachments. [Setup](apple-messages/README.md) |
| `mcp` | Any MCP server listed in `data/pi/mcp.json`. [Setup](mcp/README.md) |
| `purchases` | A headless browser and Stripe Link for buying things; Link's own app approval is the gate. [Setup](purchases/README.md) |
| `vault` | Credentials the agent can use but not read, entered through a page on your tailnet. Needs `purchases`. [Setup](vault/README.md) |
| `speech` | Voice memo transcription and spoken replies. Needs `vault`. [Setup](speech/README.md) |
| `t3code` | Hands coding work to a T3 Code server. Needs `mcp`. [Setup](t3code/README.md) |
| `agentmail` | Hands AgentMail inbox events to Nano; adapts an existing monitor. [Setup](agentmail/README.md) |
| `webhooks` | Accepts authenticated Ombi and AgentMail webhooks for Nano. [Setup](webhooks/README.md) |

Your own workflows go in `data/packs/<name>/` and never leave your machine. To write a pack, see [AGENTS.md](../AGENTS.md#packs).
