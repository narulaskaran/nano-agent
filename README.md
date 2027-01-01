# Nano

A personal AI agent you text over iMessage, running on your own computer or home server.

Text it "remind me at 6 to call the dentist", "tell me when this drops below $50", or "compare these three hotels". It remembers what you tell it, does longer jobs in the background while you keep chatting, and texts you first when something needs your attention.

It runs in Docker and reaches iMessage through [Photon](https://photon.codes), so you don't need a Mac.

## Start it

You need a Linux or macOS machine with [Docker](https://docs.docker.com/get-started/get-docker/), a [Photon](https://app.photon.codes) account, and an API key for an AI model ([OpenRouter](https://openrouter.ai/settings/keys) by default).

Paste this to a coding agent, such as Claude Code, Codex or Cursor, on that machine:

> Set up Nano for me: clone https://github.com/narulaskaran/nano-agent and follow "Setting Nano up for someone" in its AGENTS.md. Walk me through getting each API key, one at a time.

Then text your Photon number. Nano introduces itself and asks your name, your timezone and what you want help with.

**Prefer to do it yourself?** Follow the [setup guide](docs/setup.md).

## Add more abilities

Extras come as [packs](packs/README.md) that you turn on in `.env`. With them, Nano can:

- read and send Gmail, and manage your Google Calendar
- buy things online, with each payment approved by you in Stripe's Link app
- log in to websites without seeing your passwords
- understand voice memos and reply out loud
- use any MCP server

You can also [write your own](AGENTS.md#packs).

## Good to know

- **Only list people you trust.** Nano answers only the numbers you allow, but anyone on that list can run commands through it.
- **Nano can read the keys in `.env`.** Use a dedicated model key with a spend limit.
- **Your data is stored on your machine** in `data/` and `vault/`, so back up both. Messages do pass through Photon and your model provider.
- **Updates, timezones and personality** are covered in the [setup guide](docs/setup.md#day-to-day) and [how Nano works](docs/how-it-works.md).
