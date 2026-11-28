# Live Session SDK examples

Run these commands from the repository root with Node.js 22.12+ and pnpm 10.17.1. Install dependencies once with `pnpm install --frozen-lockfile`.

## Create a session and print its links

Set `STUDIO_BASE_URL` and `STUDIO_API_TOKEN` in `examples/.env` using the sample below, then run:

```sh
pnpm --filter @shutter-studio/live-session-sdk build
node --env-file=examples/.env examples/create-session.mjs "Portrait"
```

The script does not join the room. Keep the one-hour host link private.

## Run the producer agent

Copy the [sample](.env.sample) to `examples/.env`:

```sh
cp examples/.env.sample examples/.env
```

In `examples/.env`, set `STUDIO_BASE_URL` to your deployment’s HTTPS URL and `STUDIO_API_TOKEN` to your Dashboard API key.

```sh
pnpm install:chromium
pnpm producer "Portrait"
```

Each run creates a new session, prints its guest invitation URL to stdout, then joins as Host. Press Ctrl+C to leave.

## Run the assistant agent

The [assistant agent](assistant-agent/) takes a guest URL as its argument. It joins the session and captions host speech.

When the host starts a recording, the assistant records its outgoing caption video and silent audio. It keeps the WebM in `examples/assistant-agent/recordings/` and uploads it to the session as the assistant's track.

```sh
pnpm install:chromium
pnpm start '<guest URL>'
```

Press Ctrl+C to leave the room.
