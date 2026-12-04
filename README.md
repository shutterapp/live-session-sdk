# Shutter Studio Live Session SDK

TypeScript SDK for joining Shutter Studio Live Sessions, exchanging participant
events and sending or receiving audio/video. Includes an assistant agent example
that transcribes the host and displays captions in the room.

The SDK is in `sdk/`; the assistant agent is in `examples/assistant-agent/`. Both are experimental
and not published to npm.

## Run the example

Requires mise, Node.js 22.12+, pnpm 10.17.1 and an Arbor photo shoot.
Set `STUDIO_BASE_URL` to the Arbor Capture origin and `STUDIO_API_TOKEN` to a
Dashboard API key for the shoot's account. The assistant reads [`examples/.env`](examples/.env.sample)
and prefers exported values. Allow about 661 MB for the speech model.

```sh
git clone https://github.com/shutterapp/live-session-sdk.git
cd live-session-sdk
pnpm install --frozen-lockfile
pnpm install:chromium
mise trust
mise run example:assistant -- '<shoot ID>'
```

On Linux, if Chromium reports missing system libraries, run
`pnpm --filter @shutter-studio/live-session-sdk exec playwright install --with-deps chromium`.

`mise run example:assistant` builds the project and downloads missing model files before joining.
Later runs reuse the downloaded files. Keep optional dependencies enabled
for the example.

The assistant fetches that shoot from `GET /api/arbor/v1/sessions/{shootId}`,
joins as Agent, requests admission to Live, and transcribes the host's
English speech locally. It sends a 1280×720 Matrix-style caption video and a
silent audio track. Captions appear after speech pauses. The listening indicator
shows whether host audio is arriving.

Completed transcripts are printed to stdout alongside session events:

```json
{"event":"transcript","participantId":"host-id","text":"Hello everyone."}
```

Operational logs go to stderr. Captions are visible to room participants;
redirecting stdout also saves transcripts.

Press Ctrl+C to leave without closing the room.

### Options

| Option | Meaning |
|---|---|
| `--name NAME` | Display name, default `Assistant agent` |
| `--parakeet-model DIR` | Model directory, default `models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8` |
| `--stt-threads N` | Inference threads, default `2`, range `1`–`16` |

Relative model paths resolve from the directory where you run the command.
The default model directory is inside this checkout.

The example uses [English Parakeet TDT 0.6B v2 INT8](https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8),
based on [NVIDIA Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2),
licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

## Use the SDK

See the [examples guide](examples/README.md) to configure credentials, create a session and print its guest URL.

Build and install the SDK into another local project:

```sh
# In this checkout:
pnpm --filter @shutter-studio/live-session-sdk build

# In your project:
pnpm add /absolute/path/to/live-session-sdk/sdk
```

### Define an agent

```ts
import { defineAgent, getArborAgentSession, runAgent } from "@shutter-studio/live-session-sdk";

const agent = defineAgent({
  entry: async ({ room }) => {
    room.on("participantJoined", participant => {
      console.log("Participant joined:", participant.id, participant.role);
    });

    room.on("roomRecordingChanged", snapshot => {
      console.log("Active recording:", snapshot.recording?.id);
    });
  },
});

const shutdown = new AbortController();
const agentSession = await getArborAgentSession({ baseUrl, apiToken }, shootId);
if (!agentSession) throw new Error("No Agent invite is available for this shoot.");
await runAgent(agent, {
  agentSession,
  connection: { name: "My agent" },
  signal: shutdown.signal,
});
```

The Dashboard API key authorizes the details lookup. Agent admission uses the
returned Agent invitation.
To run the same definition with a guest invitation, pass `{ guestUrl, connection, signal }`.

Abort the controller to stop a run. The SDK connects, requests Live admission,
then calls `entry()` once. Returning from `entry()` finishes setup; the run stays
active until shutdown or room closure. Reconnection resumes the same run without
calling `entry()` again.

`ctx.room` provides the current snapshot, events, commands and media methods.
Use `ctx.onShutdown()` to register application cleanup, and `ctx.signal` to cancel
ongoing work. Register cleanup before starting asynchronous work. Call
`ctx.shutdown()` to request an end to the run.

`runAgent()` waits for cleanup, event handlers and media shutdown before returning.
Entry or event-handler failures end the run and reject its promise. Application
work must honor cancellation; the SDK does not forcibly terminate your code.

See [`examples/assistant-agent/src/assistant-agent.ts`](examples/assistant-agent/src/assistant-agent.ts) for
the assistant agent definition.

### Connect directly

To create a photo session and share the guest invite before entering the room:

```ts
import { createSession, getGuestInviteUrl, LiveSessionClient } from "@shutter-studio/live-session-sdk";

const access = { baseUrl, apiToken };
const session = await createSession(access, "Portrait");
const invite = await getGuestInviteUrl(access, session.shootId);
if (invite) await sendInvite(invite); // Your delivery method.
```

Open `session.roomUrl` to join as Host in the browser without signing in.
It contains a one-hour access token, so keep it private. Older servers can
return `null`. Use `client.getHostJoinUrl(shootId)` to fetch a fresh link to the
shoot's latest session.

Pass `{ arborWorkspaceId: "your-workspace-id" }` as the optional last argument
to `createSession` to select where Arbor creates the Story.
Set `arborAutoUpload: true` in the same options to publish eligible recordings
automatically. `false`, `null`, or omission leaves auto-publish off.

`client.getSession(shootId)` fetches `guestShareUrl`, `hostJoinUrl`,
`arborAutoUpload`, and `arborWorkspaceId` in one request. Missing values are
`null`. Use this when you need both links or want to read the stored settings.

The guest invite opens the latest session for the shoot. On a deployment with
Rooms API-key support, join as Host using the same credentials:

```ts
const host = new LiveSessionClient(access);
const room = await host.joinAsHost(session.roomId);
console.log(room.localParticipant.role, room.snapshot.area);
// When finished:
await host.close();
```

The API key must belong to the shoot's account.

Use `LiveSessionClient` when you want to manage the connection and lifecycle yourself:

```ts
import { LiveSessionClient } from "@shutter-studio/live-session-sdk";

const client = new LiveSessionClient({ name: "My participant" });
const room = await client.joinAsGuest(guestUrl);
const unsubscribe = room.on("participantNameChanged", p => console.log(p.name));

if (room.snapshot.area === "Live") {
  room.protocol.publish("agent.status", { state: "ready" });
}

// When finished:
unsubscribe();
client.disconnect();
```

For direct Agent admission, pass the Arbor room ID and Agent join token:

```ts
const client = new LiveSessionClient({ name: "My agent" });
const room = await client.joinAsAgent({
  baseUrl,
  roomId: arborSession.uid,
  agentJoinToken: arborSession.agentJoinToken,
});
await room.waitUntilLive({ signal });
```

`joinAsAgent()` exchanges the token with Rooms without a host API key and
requires Agent authorization from Rooms and Live. `joinAsGuest()`,
`joinAsHost()`, and `joinAsAgent()` return a `Room`. A participant can still be
in `WaitingRoom` when the promise resolves. Keep the room handle: its getters
reflect later admission and resume. To prepare media in Setup before requesting
admission, use the lower-level `client.connect()` and `client.knock()`.
`room.protocol.publish(type, data, recipientId?)`
sends a participant event in Live, optionally addressed to one participant.
Publishing has no acknowledgement.

`room.connectionState` describes signaling. `room.snapshot.area` describes the
last admission decision. A guest can be connected in `WaitingRoom`, or
reconnecting with a last-known area of `Live`. Read the current state first;
the event reports later transitions.

```ts
showConnection(room.connectionState);
const off = room.on("connectionStateChanged", (state, reason) => showConnection(state, reason));

// Optional: wait only if the next operation requires Live admission.
await room.waitUntilLive({ signal });
```

Aborting the wait leaves the connection alone. A terminal disconnect rejects
pending waits and supplies a reason to the event listener, such as `localLeave`,
`roomClosed`, or `resumeFailed`.

The client reconnects after transport loss and resumes the existing session.
It emits `reconnecting` during recovery and `joined` with the refreshed snapshot
after resuming. Pending commands fail and are not replayed; publishing during
recovery throws.

Disconnect, room closure, duplicate-session and protocol rejection stop the
client. Create a new client for a new connection.
Use `await client.close()` to also wait for media shutdown.

### Read room state

Direct joins and managed agent entry provide the same `Room` interface.
`room.snapshot` is read-only. `participants` is keyed by Live participant ID
and includes `selfId`. `room.localParticipant` is the current participant;
`room.remoteParticipants` is a live map of `RemoteParticipant` objects, keyed
by the same ID. `room.getParticipantById(id)` looks up either kind and returns
`undefined` for an unknown ID. Keep a participant handle to follow changes.
Keep `participant.state` for an immutable point-in-time view. After a remote
participant leaves, its handle retains its last state; rejoining creates a new handle.
The SDK updates the snapshot before notifying listeners. Repeated reads and
duplicate reports return the same object; an older snapshot never changes.

```ts
for (const participant of room.remoteParticipants.values()) {
  console.log(participant.name, participant.selectedDevices?.audioinput.current);
}
const unsubscribe = room.on("participantSelectedDeviceChanged", (participant, kind) => {
  console.log(participant.id, kind, participant.selectedDevices?.[kind].current);
});
```

Use `roomStateChanged` for the whole snapshot or `roomRecordingChanged` for
the room's active take. Participant events carry the affected participant:
`participantJoined`, `participantLeft`, `participantNameChanged`,
`participantRoleChanged`, `participantRecordingChanged`, `participantDevicesChanged`,
`participantSelectedDevicesChanged`, `participantBatteryChanged`,
`participantStorageChanged`, and `participantViewportChanged`. `participantLeft`
carries the departed handle.
For event-time values in an asynchronous participant listener, use
`room.onStateChange(...)`, which delivers immutable snapshots.

The first snapshot emits `roomStateChanged`. Later admission and resume replies
reconcile membership and visible state. Unreported or scope-filtered fields are
`null`; a reported empty device list is `[]`. The room's active recording and
an individual recorder's status are separate. Live does not include remote
recorder status on resume, so it stays unknown until reported again.
The snapshot remains readable as last-known state after disconnect.

`participant.viewport` (also in `participant.state` and `room.snapshot`)
describes the participant's reported video grid in CSS pixels. A tile's `cid`
identifies who is shown, and `x` and `y` are offsets from the grid's origin.
The web client omits `visible` for visible tiles and sends `false` for hidden
ones. Live shares the broadcast and stored reports with Host and Agent
participants (`participants:read`). Read the initial value after admission;
`participantViewportChanged` reports later changes, including to `null` if a
resume reply no longer includes the report.

### Commands and events

Read `room.snapshot` for current state. Use `room.protocol` for custom commands and wire events:

```ts
room.protocol.on("layout.changed", event => handleLayout(event.data));
room.protocol.onEvent(event => handleAnyEvent(event));

const response = await room.protocol.command("custom-command", { setting: "value" });
room.protocol.sendCommand("custom-notification", { setting: "value" });

room.startRecording();
room.stopRecording();
```

`protocol.on()` filters events by name and types established protocol payloads.
`protocol.onEvent()` receives all wire and lifecycle events.

Use `command()` only for commands with server replies. `sendCommand()` sends
without awaiting a reply. Recording commands are send-only: listen for
`recording.started` and `recording.stopped` to observe state changes.
The server controls authorization.

### Send and receive media

Install Chromium with `pnpm install:chromium`. Supply a trusted browser script
that defines `window.studioMediaSource`, either directly or as a promise:

```ts
interface BrowserMediaSource {
  stream: MediaStream; // One audio track, one video track, or both.
  update?(state: Record<string, unknown>): void | Promise<void>;
  onRemoteTrack?(participantId: string, track: MediaStreamTrack): void;
  onPeerState?(participantId: string, state: RTCPeerConnectionState): void;
  stop(): void | Promise<void>;
}
```

Load that script when starting media:

```ts
import { readFile } from "node:fs/promises";

await room.localParticipant.startMedia({
  sourceScript: await readFile("./my-browser-source.js", "utf8"),
  initialState: { message: "Ready" },
  onEvent: event => console.log(event),
});

await room.localParticipant.updateMedia({ message: "Updated" });
await room.localParticipant.stopMedia(); // Leave signaling connected.
```

`updateMedia()` calls the source's `update()` method. The browser source can
send events back through `window.studioMediaEmit(event)`.

Use `videoEncoding` to set `maxBitrate`, `maxFramerate`, `scaleResolutionDownBy`
or `degradationPreference`. Use `iceUrl` to override ICE discovery, or supply
`iceServers` directly. Disconnecting stops media and calls the source's `stop()`.
`browserPermissions` grants requested permissions to the media page automatically;
for example, `["local-network-access"]` allows a source to connect to local services.

See [`examples/assistant-agent/src/browser-entry.ts`](examples/assistant-agent/src/browser-entry.ts) for
a complete media source.

## Recording

The example participates in the room but does not upload recordings. Remove it
before starting a production recording, or an assigned recording track may
remain incomplete.

## Development

Run from the repository root:

```sh
pnpm format:check
pnpm build
pnpm test
```

Run `pnpm format` to format SDK source, tests and example code with oxfmt.

To enable local secret scanning:

```sh
mise trust
mise install
mise exec -- pnpm secrets:scan
pnpm hooks:install
```
