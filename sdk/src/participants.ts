import type { LiveSessionClient } from "./client.js";
import type { DeviceList, DeviceState } from "./devices.js";
import type { MediaOptions } from "./media.js";
import type { JsonObject } from "./protocol.js";
import type { RoomParticipantState, RoomState } from "./room-state.js";

const replaceState = Symbol("replaceState");

/** A live participant handle. Retain `state` for a point-in-time view. */
export abstract class RoomParticipant implements RoomParticipantState {
  abstract readonly isLocal: boolean;
  #state: RoomParticipantState;

  /** The SDK creates handles from the roster; obtain them from the room. */
  protected constructor(state: RoomParticipantState) {
    this.#state = state;
  }

  /** Current immutable snapshot. Save this value before an `await` to retain what you saw. */
  get state() {
    return this.#state;
  }
  /** Live participant ID used as the key in the room roster. */
  get id() {
    return this.state.id;
  }
  /** Display name, or null if none was supplied. Names need not be unique. */
  get name() {
    return this.state.name;
  }
  /** Current room role. A remote participant can be a host, guest or agent. */
  get role() {
    return this.state.role;
  }
  /** Whether Live identifies this participant as a legacy media peer. */
  get isLegacy() {
    return this.state.isLegacy;
  }
  /** This participant's known recorder assignment and status, separate from the room's active take. */
  get recording() {
    return this.state.recording;
  }
  /** Reported devices; null means unknown, an empty list means none were reported available. */
  get devices() {
    return this.state.devices;
  }
  /** Most recent device selections visible to this client, or null if unknown. */
  get selectedDevices() {
    return this.state.selectedDevices;
  }
  /** Latest visible battery report. A missing report is null, distinct from zero charge. */
  get battery() {
    return this.state.battery;
  }
  /** Latest visible storage report, or null if the participant has not reported one to this client. */
  get storage() {
    return this.state.storage;
  }
  /** Latest visible video-grid report. Null means no report is available to this client. */
  get viewport() {
    return this.state.viewport;
  }

  [replaceState](state: RoomParticipantState): void {
    this.#state = state;
  }
}

/** Another participant. Its handle retains the last known state after it leaves. */
export class RemoteParticipant extends RoomParticipant {
  readonly isLocal = false;
  /** Obtain remote handles from `room.remoteParticipants` to receive live updates. */
  constructor(state: RoomParticipantState) {
    super(state);
  }
}

/** This client's own participant and its browser media source. */
export class LocalParticipant extends RoomParticipant {
  readonly isLocal = true;
  #client: LiveSessionClient;

  /** Obtain the connected handle from `room.localParticipant`. */
  constructor(state: RoomParticipantState, client: LiveSessionClient) {
    super(state);
    this.#client = client;
  }

  /** Device ID returned by the credential exchange, if supplied. Use `id` for roster lookups. */
  get deviceId() {
    return this.#client.deviceId;
  }
  /** Announce available devices after Live admission. Pass a recipient ID for targeted delivery. */
  publishDeviceList(devices: DeviceList, recipientId?: string) {
    this.#client.publishDeviceList(devices, recipientId);
  }
  /** Report the full current selections in Live. This reports choices; it does not switch hardware. */
  publishDeviceState(state: DeviceState, recipientId?: string) {
    this.#client.publishDeviceState(state, recipientId);
  }
  /** Launch Chromium with your media source. May start in Setup; stop existing media before starting again. */
  startMedia(options: MediaOptions) {
    return this.#client.startMedia(options);
  }
  /** Pass state to the running browser source's `update` callback. Await `startMedia` first. */
  updateMedia(state: JsonObject) {
    return this.#client.updateMedia(state);
  }
  /** Release the browser and finish pending recording cleanup while staying in the room. */
  stopMedia() {
    return this.#client.stopMedia();
  }
}

export class ParticipantRoster {
  localParticipant!: LocalParticipant;
  readonly remoteParticipants = new Map<string, RemoteParticipant>();
  getParticipantById(id: string): RoomParticipant | undefined {
    return this.localParticipant.id === id
      ? this.localParticipant
      : this.remoteParticipants.get(id);
  }

  update(next: RoomState, client: LiveSessionClient): Map<string, RoomParticipant> {
    const departed = new Map<string, RoomParticipant>();
    const self = next.participants[next.selfId]!;

    if (this.localParticipant?.id === self.id) {
      this.localParticipant[replaceState](self);
    } else {
      if (this.localParticipant) departed.set(this.localParticipant.id, this.localParticipant);
      this.localParticipant = new LocalParticipant(self, client);
    }

    for (const [id, participant] of this.remoteParticipants) {
      if (next.participants[id] && id !== next.selfId) continue;

      departed.set(id, participant);
      this.remoteParticipants.delete(id);
    }

    for (const state of Object.values(next.participants)) {
      if (state.id === next.selfId) continue;

      const remote = this.remoteParticipants.get(state.id);
      if (remote) {
        remote[replaceState](state);
      } else {
        this.remoteParticipants.set(state.id, new RemoteParticipant(state));
      }
    }

    return departed;
  }
}
