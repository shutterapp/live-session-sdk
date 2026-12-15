# Live Session SDK examples

Run these commands from the repository root with Node.js 22.12+ and pnpm 10.17.1. Install dependencies once with `pnpm install --frozen-lockfile`.
For the agent launch tasks, install mise and run `mise trust` once from the repository root.

## Create a session and print its links

Set `STUDIO_BASE_URL` to your deployment’s HTTPS URL and `STUDIO_API_TOKEN` to your Dashboard API key. The Producer and this example both read `examples/.env` if it exists. Use the [sample](.env.sample) to set it up. Exported values take precedence.

```sh
pnpm --filter @shutter-studio/create-session start "Portrait"
```

This command builds the SDK and example, creates the session, and prints the links without joining the Room. Omit the title to use `Portrait`. Keep the one-hour host link private.

## Run the producer agent

Use the same `STUDIO_BASE_URL` and `STUDIO_API_TOKEN` settings as above.

```sh
pnpm install:chromium
mise run example:producer -- "Portrait"
```

Each run creates a new session, prints its guest invitation URL to stdout, then joins as Host. Press Ctrl+C to leave.

The Producer keeps its video at 1280×720 and fits its graphics and captions inside the shared area of the centered crops implied by viewers' visible Producer tiles. When no tile dimensions are available, it uses the full frame.

On stderr, `producer.viewerViewport` logs the viewer’s ID, name, and tile aspect ratio when first observed or changed. Hidden, zero-sized, and repeated ratios are skipped.

## Run the assistant agent

The [assistant agent](assistant-agent/) joins as Agent and captions host speech.
Set `STUDIO_BASE_URL` and `STUDIO_API_TOKEN` in `examples/.env` or export them as
for the Producer. Pass the Arbor session's numeric shoot ID. The assistant
looks up that photo shoot's details and joins using its Agent invitation.
The Arbor Dashboard API must return `agentJoinToken` on the details response.

The Host can say “start recording” or “stop recording” as a standalone phrase. The assistant sends the room command once the Host's transcript is final. Capitalization, punctuation, and extra whitespace are ignored for matching. The transcript still appears in the captions and on stdout. Recording requests and server refusals are logged to stderr.

When the room assigns the assistant a recording track, it records its outgoing caption video and silent audio. It keeps the WebM in `examples/assistant-agent/recordings/` and uploads it to the session as the assistant's track.

```sh
pnpm install:chromium
mise run example:assistant -- '<shoot ID>'
```

Press Ctrl+C to leave the room.
