# Setting up and running Nano

The easiest way is to let a coding agent do it: see [Start it](../README.md#start-it). These are the same steps by hand.

You need a Linux or macOS host with Docker (Compose v2) and about 1 GB of free RAM, a [Photon](https://app.photon.codes) account, and one model API key.

## Set up by hand

1. **Photon**: sign up at [app.photon.codes](https://app.photon.codes), create a project, enable iMessage, register your phone number, and copy the project ID and secret from its settings.
2. **Model key**: the default is OpenRouter (`OPENROUTER_API_KEY`). For another provider, set its key and `NANO_MODEL`.
3. **Clone and configure**:

   ```bash
   git clone https://github.com/narulaskaran/nano-agent.git nano && cd nano
   cp .env.example .env
   ```

   Edit `.env` and set `PHOTON_PROJECT_ID`, `PHOTON_PROJECT_SECRET`, `NANO_ALLOWED_USERS` (your own number, such as `+15551234567`) and your model key. If your host user is not uid 1000, also set `NANO_UID` and `NANO_GID` (`id -u`, `id -g`) so `./data` stays yours. Other settings are documented in the file.
4. **Build and check**. The first build is slow; it installs every pack's dependencies, including a browser.

   ```bash
   docker compose build
   docker compose run --rm nano node /app/src/index.ts --check   # must end with "nano: check ok"
   ```

   `--check` tests the model and its key, not Photon.
5. **Start and verify**:

   ```bash
   docker compose up -d
   docker compose logs -f nano    # expect "Spectrum started" and "nano: listening on photon"
   ```

   Text your Photon number from the allow-listed phone. The first reply, within about a minute, starts the onboarding chat.

### No reply?

Look in the logs for `ignoring message from non-allowed sender` (the number differs from `NANO_ALLOWED_USERS`) or a model error (missing or wrong key).

## Day to day

```bash
docker compose logs -f nano                # watch
docker compose up -d                       # after editing .env (restart does not reread it)
git pull && docker compose up -d --build   # update
docker compose down                        # stop
```

Two git-ignored directories hold everything that is yours, so **back up both**:

- `data/`: sessions, logs, profile, knowledge base, schedule state, and your own packs in `data/packs/`.
- `vault/`: credentials, used only by the `vault` pack.
