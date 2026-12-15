import type { LiveSessionClient } from "./client.js";
import type { DeviceList, DeviceState } from "./devices.js";
import type { MediaOptions } from "./media.js";
import type { LocalParticipant, RemoteParticipant, RoomParticipant } from "./participants.js";
import type { EventHandler, JsonObject, SessionEvent } from "./protocol.js";
import type { ParticipantChange, RoomChangeHandler, RoomChangeMap, RoomState } from "./room-state.js";

export interface RoomProtocol {
  /** Listen by wire name, including custom messages. Call the returned function to unsubscribe. */
  on<T extends string>(type: T, listener: EventHandler<T>): () => void;
  /** Observe every wire and connection event, including resume. Returns an unsubscribe function. */
  onEvent(listener: EventHandler): () => void;
  /** Send a command that expects a reply. Rejects on timeout, rejection or connection loss. */
  command(cmd: string, args?: JsonObject): Promise<unknown>;
  /** Send a command without waiting for a reply. A successful send does not confirm its outcome. */
  sendCommand(cmd: string, args?: JsonObject): void;
  /** Publish in Live. Supply a participant ID for targeted delivery, or omit it to broadcast. */
  publish(type: string, data: unknown, recipientId?: string): void;
}

export type RoomConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected";
export type DisconnectReason =
  | "localLeave"
  | "roomClosed"
  | "duplicateSession"
  | "resumeFailed"
  | "connectionFailed"
  | "protocolError";

export interface CommandRejection {
  command: "record-start" | "record-stop";
  error: "forbidden" | "no-active-recording";
}

export type RoomEventMap = Record<ParticipantChange, [participant: RoomParticipant]> & {
  commandRejected: [rejection: CommandRejection];
  connectionStateChanged: [state: RoomConnectionState, reason?: DisconnectReason];
  roomRecordingChanged: [snapshot: RoomState];
  roomStateChanged: [snapshot: RoomState];
  participantSelectedDeviceChanged: [participant: RoomParticipant, kind: keyof DeviceState];
};
type RoomListener<K extends keyof RoomEventMap> = (...args: RoomEventMap[K]) => void | Promise<void>;

/** One room for the lifetime of a joined client, including admission and resume. */
export interface Room {
  /** Current signaling state. A connected participant may still be in WaitingRoom. */
  readonly connectionState: RoomConnectionState;
  /** Wait for both a connected session and Live admission. Abort cancels only this wait.
   * Resolves immediately if already live; rejects on terminal disconnect.
   */
  waitUntilLive(options?: { signal?: AbortSignal }): Promise<void>;
  /** Current immutable view. After disconnect it describes the last known room. */
  readonly snapshot: RoomState;
  /** The participant controlled by this client. Use it to publish devices or start media. */
  readonly localParticipant: LocalParticipant;
  /** Live roster keyed by participant ID, excluding self. Read it to discover peers already present. */
  readonly remoteParticipants: ReadonlyMap<string, RemoteParticipant>;
  /** Look up self or a remote participant by Live ID. Returns undefined after a remote peer leaves. */
  getParticipantById(id: string): RoomParticipant | undefined;
  /**
   * Subscribe to future changes. Participant events supply live handles; `connectionStateChanged`
   * supplies the new signaling state and, on terminal disconnect, the reason.
   * The roster is already updated when the listener runs. Call the returned function to unsubscribe.
   * Read a participant's initial `viewport` from the roster. `participantViewportChanged`
   * fires when an existing participant's visible report changes, including to null on resume.
   * @example
   * const off = room.on("participantSelectedDeviceChanged", (peer, kind) => {
   *   console.log(peer.name, kind, peer.selectedDevices?.[kind].current);
   * });
   */
  on<K extends keyof RoomEventMap>(type: K, listener: RoomListener<K>): () => void;
  /** Access wire messages and custom commands outside the typed room interface. */
  readonly protocol: RoomProtocol;
  /**
   * Ask Live to start recording the room. Live currently reads only the first `onBehalfOf` ID.
   * `commandRejected` reports server refusals. Observe `roomRecordingChanged` for changes from any caller.
   */
  startRecording(options?: { onBehalfOf?: string[] }): void;
  /**
   * Request a room-wide stop. Pass the ID you observed to identify your view of the current take.
   * `commandRejected` reports server refusals; a successful stop is visible through recording events.
   */
  stopRecording(id?: string): void;
  /** Receive immutable event-time values, useful across `await`. Returns an unsubscribe function. */
  onStateChange<K extends keyof RoomChangeMap>(type: K, listener: RoomChangeHandler<K>): () => void;
  /** @deprecated Use localParticipant.deviceId. */
  readonly deviceId: string | undefined;
  /** @deprecated Use localParticipant.publishDeviceList. */
  publishDeviceList(devices: DeviceList, recipientId?: string): void;
  /** @deprecated Use localParticipant.publishDeviceState. */
  publishDeviceState(state: DeviceState, recipientId?: string): void;
  /** @deprecated Use localParticipant.startMedia. */
  startMedia(options: MediaOptions): Promise<void>;
  /** @deprecated Use localParticipant.updateMedia. */
  updateMedia(state: JsonObject): Promise<void>;
  /** @deprecated Use localParticipant.stopMedia. */
  stopMedia(): Promise<void>;
}

type Subscribe = <T>(
  register: (handler: (value: T) => void | Promise<void>) => () => void,
  listener: (value: T) => void | Promise<void>,
) => () => void;

export function bindRoom(
  client: LiveSessionClient,
  roster: Pick<Room, "getParticipantById" | "localParticipant" | "remoteParticipants">,
  on: Room["on"],
  subscribe: Subscribe = (register, listener) => register(listener),
): Room {
  const protocol: RoomProtocol = {
    onEvent(listener) {
      return subscribe((handler) => client.onEvent(handler), listener);
    },
    on<T extends string>(type: T, listener: EventHandler<T>) {
      return subscribe<SessionEvent<T>>((handler) => client.on(type, handler), listener);
    },
    command: client.command.bind(client),
    sendCommand: client.sendCommand.bind(client),
    publish: client.publish.bind(client),
  };
  return {
    protocol,
    get connectionState() {
      return client.connectionState;
    },
    waitUntilLive({ signal } = {}) {
      return waitUntilLive(client.room!, signal);
    },
    get snapshot() {
      return client.roomState!;
    },
    get localParticipant() {
      return roster.localParticipant;
    },
    get remoteParticipants() {
      return roster.remoteParticipants;
    },
    getParticipantById: roster.getParticipantById.bind(roster),
    on<K extends keyof RoomEventMap>(type: K, listener: RoomListener<K>) {
      return subscribe<RoomEventMap[K]>(
        (handler) => on(type, (...args) => handler(args)),
        (args) => listener(...args),
      );
    },
    get deviceId() {
      return client.deviceId;
    },
    onStateChange<K extends keyof RoomChangeMap>(type: K, listener: RoomChangeHandler<K>) {
      return subscribe((handler) => client.onStateChange(type, handler), listener);
    },
    startRecording: client.startRecording.bind(client),
    stopRecording: client.stopRecording.bind(client),
    publishDeviceList: client.publishDeviceList.bind(client),
    publishDeviceState: client.publishDeviceState.bind(client),
    startMedia: client.startMedia.bind(client),
    updateMedia: client.updateMedia.bind(client),
    stopMedia: client.stopMedia.bind(client),
  };
}

async function waitUntilLive(room: Room, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (room.connectionState === "disconnected") throw new Error("Live connection closed");
  const isLive = () => room.connectionState === "connected" && room.snapshot.area === "Live";
  if (isLive()) return;

  return new Promise<void>((resolve, reject) => {
    function cleanup() {
      offConnection();
      offState();
      signal?.removeEventListener("abort", abort);
    }
    function abort() {
      cleanup();
      reject(signal!.reason);
    }
    function checkAdmission() {
      if (!isLive()) return;
      cleanup();
      resolve();
    }

    const offState = room.on("roomStateChanged", checkAdmission);
    const offConnection = room.on("connectionStateChanged", (state, reason) => {
      if (state === "disconnected") {
        cleanup();
        reject(new Error(`Live connection closed: ${reason}`));
      } else checkAdmission();
    });
    signal?.addEventListener("abort", abort, { once: true });
  });
}
