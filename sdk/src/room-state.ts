import { isDeepStrictEqual } from "node:util";
import {
  object,
  participant,
  type JsonObject,
  type Participant,
  type RoomArea,
  type RoomSnapshot,
  type SessionEvent,
} from "./protocol.js";
import type { DeviceSelection, DeviceState, SessionDevice } from "./devices.js";

export interface ParticipantRecording {
  readonly id: string;
  readonly status: "idle" | "recording" | "stopped" | "failed";
  readonly startedAt?: number;
  readonly error?: string;
}

/** A tile in the reporting participant's video grid, in CSS pixels relative to the grid. */
export interface ParticipantViewportTile {
  /** Live ID of the participant shown in this tile. */
  readonly cid: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** The web publisher omits this for visible tiles and sends false for hidden tiles. */
  readonly visible?: boolean;
}

/** A reported video-grid layout. Dimensions are in CSS pixels. */
export interface ParticipantViewport {
  /** The selected layout, which can be `"auto"`. */
  readonly layout: string;
  /** The layout applied by the reporting client. */
  readonly effectiveLayout: string;
  readonly width: number;
  readonly height: number;
  readonly tiles: readonly ParticipantViewportTile[];
}

type DeviceKind = keyof DeviceState | "videooutput";
export interface RoomParticipantState {
  readonly id: string;
  readonly name: string | null;
  readonly role: Participant["r"];
  readonly isLegacy: boolean;
  readonly recording: ParticipantRecording | null;
  readonly devices: readonly (Readonly<SessionDevice> & { readonly kind: DeviceKind })[] | null;
  readonly selectedDevices: { readonly [K in keyof DeviceState]: Readonly<DeviceState[K]> } | null;
  readonly battery: { readonly level: number; readonly charging?: boolean } | null;
  readonly storage: {
    readonly bytes: number;
    readonly compressed?: number;
    readonly raw?: number;
  } | null;
  /** Latest visible video-grid report, or null when unavailable. */
  readonly viewport: ParticipantViewport | null;
}

export interface RoomState {
  readonly area: RoomArea;
  readonly selfId: string;
  readonly recording: { readonly id: string; readonly startedAt?: string } | null;
  readonly participants: Readonly<Record<string, RoomParticipantState>>;
}

const fields = {
  name: "participantNameChanged",
  role: "participantRoleChanged",
  recording: "participantRecordingChanged",
  devices: "participantDevicesChanged",
  selectedDevices: "participantSelectedDevicesChanged",
  battery: "participantBatteryChanged",
  storage: "participantStorageChanged",
  viewport: "participantViewportChanged",
} as const;
export type ParticipantChange =
  | (typeof fields)[keyof typeof fields]
  | "participantJoined"
  | "participantLeft";
export type RoomChangeMap = Record<ParticipantChange, RoomParticipantState> & {
  roomRecordingChanged: RoomState;
  roomStateChanged: RoomState;
  participantSelectedDeviceChanged: { participant: RoomParticipantState; kind: keyof DeviceState };
};
export type RoomChangeHandler<K extends keyof RoomChangeMap> = (
  value: RoomChangeMap[K],
) => void | Promise<void>;

function recordingId(value: unknown): string | null {
  if (typeof value === "string" && value) return value;
  return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : null;
}

function readRecording(value: unknown): RoomState["recording"] {
  if (!object(value)) return null;
  const id = recordingId(value.id);
  return id
    ? Object.freeze({
        id,
        ...(typeof value.startedAt === "string" && { startedAt: value.startedAt }),
      })
    : null;
}

function selection(value: unknown): value is DeviceSelection & JsonObject {
  return (
    object(value) &&
    typeof value.paused === "boolean" &&
    (value.current === null || typeof value.current === "string") &&
    (value.pending === null || typeof value.pending === "string")
  );
}

function deviceKind(value: unknown): value is DeviceKind {
  return (
    value === "audioinput" ||
    value === "audiooutput" ||
    value === "videoinput" ||
    value === "videooutput"
  );
}

function pickSelection({ current, pending, paused }: DeviceSelection): DeviceSelection {
  return { current, pending, paused };
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function readViewport(data: JsonObject): ParticipantViewport | null {
  const { layout, effectiveLayout, width, height, tiles } = data;
  if (
    typeof layout !== "string" ||
    typeof effectiveLayout !== "string" ||
    !finiteNumber(width) ||
    width <= 0 ||
    !finiteNumber(height) ||
    height <= 0 ||
    !Array.isArray(tiles)
  )
    return null;

  const parsedTiles = [];
  for (const tile of tiles) {
    if (!object(tile)) return null;
    const { cid, x, y, width, height, visible } = tile;
    if (
      typeof cid !== "string" ||
      !finiteNumber(x) ||
      !finiteNumber(y) ||
      !finiteNumber(width) ||
      width < 0 ||
      !finiteNumber(height) ||
      height < 0 ||
      (visible !== undefined && typeof visible !== "boolean")
    )
      return null;
    parsedTiles.push(
      Object.freeze({ cid, x, y, width, height, ...(visible !== undefined && { visible }) }),
    );
  }
  return Object.freeze({
    layout,
    effectiveLayout,
    width,
    height,
    tiles: Object.freeze(parsedTiles),
  });
}

/** Decode both join-state entries and live reports. An invalid report leaves the last valid value intact. */
function applyReport(
  p: RoomParticipantState,
  type: string,
  data: unknown,
  take: RoomState["recording"],
): RoomParticipantState {
  if (type === "device.devices.list" && Array.isArray(data)) {
    const devices = [];
    for (const device of data) {
      if (
        !object(device) ||
        typeof device.id !== "string" ||
        typeof device.label !== "string" ||
        !deviceKind(device.kind)
      )
        return p;
      devices.push(Object.freeze({ id: device.id, label: device.label, kind: device.kind }));
    }
    return { ...p, devices: Object.freeze(devices) };
  }
  if (!object(data)) return p;
  switch (type) {
    case "device.devices.state": {
      const { audioinput, audiooutput, videoinput } = data;
      if (
        !selection(audioinput) ||
        !selection(audiooutput) ||
        !selection(videoinput) ||
        typeof audioinput.echoCancellation !== "boolean" ||
        typeof audioinput.noiseSuppression !== "boolean"
      )
        return p;
      const selectedDevices = Object.freeze({
        audioinput: Object.freeze({
          ...pickSelection(audioinput),
          echoCancellation: audioinput.echoCancellation,
          noiseSuppression: audioinput.noiseSuppression,
        }),
        audiooutput: Object.freeze(pickSelection(audiooutput)),
        videoinput: Object.freeze(pickSelection(videoinput)),
      });
      return { ...p, selectedDevices };
    }
    case "device.battery.status":
      if (typeof data.level !== "number") return p;
      return {
        ...p,
        battery: Object.freeze({
          level: data.level,
          ...(typeof data.charging === "boolean" && { charging: data.charging }),
        }),
      };
    case "device.storage.status": {
      const bytes = data.bytes ?? data.availableBytes;
      if (typeof bytes !== "number") return p;
      const storage = Object.freeze({
        bytes,
        ...(typeof data.raw === "number" && { raw: data.raw }),
        ...(typeof data.compressed === "number" && { compressed: data.compressed }),
      });
      return { ...p, storage };
    }
    case "device.viewport": {
      const viewport = readViewport(data);
      return viewport ? { ...p, viewport } : p;
    }
    case "local-recording.state": {
      // Older stop reports omit the recording ID.
      const id =
        data.state === "stopped" && data.id === undefined
          ? (take?.id ?? p.recording?.id)
          : recordingId(data.id);
      if (!id || (take && take.id !== id)) return p;
      if (data.state === "init") return { ...p, recording: Object.freeze({ id, status: "idle" }) };
      if (data.state === "started" && typeof data.startedAt === "number") {
        return {
          ...p,
          recording: Object.freeze({ id, status: "recording", startedAt: data.startedAt }),
        };
      }
      if (data.state === "stopped") {
        if (typeof data.error === "string" && data.error) {
          return { ...p, recording: Object.freeze({ id, status: "failed", error: data.error }) };
        }
        return { ...p, recording: Object.freeze({ id, status: "stopped" }) };
      }
    }
  }
  return p;
}

function profile(info: Participant, previous?: RoomParticipantState): RoomParticipantState {
  return {
    recording: null,
    devices: null,
    selectedDevices: null,
    battery: null,
    storage: null,
    viewport: null,
    ...previous,
    id: info.cid,
    role: info.r,
    isLegacy: info.l === true,
    name: typeof info.p.name === "string" ? info.p.name : null,
  };
}

function roster(previous?: RoomState["participants"]): Record<string, RoomParticipantState> {
  return Object.assign(Object.create(null), previous);
}

function stable<T>(previous: T | undefined, next: T): T {
  return previous !== undefined && isDeepStrictEqual(previous, next) ? previous : next;
}

export function hydrateRoom(snapshot: RoomSnapshot, previous?: RoomState): RoomState {
  const recording = stable(previous?.recording ?? null, readRecording(snapshot.recording));
  const participants = roster();
  for (const info of [...(snapshot.pts ?? []), snapshot.self]) {
    const isSelf = info.cid === snapshot.self.cid;
    const old = previous?.participants[info.cid];
    // Live omits our own telemetry on resume. Our local publishes are still its source of truth.
    let p = profile(info, isSelf ? old : undefined);
    if (p.recording) p = { ...p, recording: null };
    const track = snapshot.recording?.track;
    if (isSelf && recording && object(track)) {
      const status = track.status;
      if (
        status === "idle" ||
        status === "recording" ||
        status === "stopped" ||
        status === "failed"
      ) {
        p = { ...p, recording: Object.freeze({ id: recording.id, status }) };
      }
    }
    const reports = snapshot.state?.[info.cid];
    if (object(reports)) {
      for (const [type, data] of Object.entries(reports)) p = applyReport(p, type, data, recording);
    }
    participants[info.cid] = Object.freeze(stable(old, p));
  }
  const next = Object.freeze({
    area: snapshot.area,
    selfId: snapshot.self.cid,
    recording,
    participants: Object.freeze(participants),
  });
  return stable(previous, next);
}

function withParticipant(state: RoomState, p: RoomParticipantState): RoomState {
  if (isDeepStrictEqual(state.participants[p.id], p)) return state;
  const participants = roster(state.participants);
  participants[p.id] = Object.freeze(p);
  return Object.freeze({ ...state, participants: Object.freeze(participants) });
}

export function updateReport(state: RoomState, id: string, type: string, data: unknown): RoomState {
  const p = state.participants[id];
  return p ? withParticipant(state, applyReport(p, type, data, state.recording)) : state;
}

function updateRecording(state: RoomState, event: SessionEvent): RoomState {
  const recording = event.type === "recording.started" ? readRecording(event.data) : null;
  if (event.type === "recording.started" && !recording) return state;
  const tracks = object(event.data) && event.data.tracks;
  const participants = roster(state.participants);
  for (const p of Object.values(participants)) {
    if (recording && p.recording?.id === recording.id) continue;
    const local =
      recording && object(tracks) && Object.hasOwn(tracks, p.id)
        ? Object.freeze({ id: recording.id, status: "idle" as const })
        : null;
    if (p.recording !== local) participants[p.id] = Object.freeze({ ...p, recording: local });
  }
  const current = recording && state.recording?.id === recording.id ? state.recording : recording;
  return stable(
    state,
    Object.freeze({ ...state, recording: current, participants: Object.freeze(participants) }),
  );
}

export function updateRoom(state: RoomState, event: SessionEvent): RoomState {
  if (event.participantId) return updateReport(state, event.participantId, event.type, event.data);
  switch (event.type) {
    case "room.joined":
      return participant(event.data)
        ? withParticipant(state, profile(event.data, state.participants[event.data.cid]))
        : state;
    case "room.left": {
      if (
        !object(event.data) ||
        typeof event.data.cid !== "string" ||
        event.data.cid === state.selfId ||
        !state.participants[event.data.cid]
      )
        return state;
      const participants = roster(state.participants);
      delete participants[event.data.cid];
      return Object.freeze({ ...state, participants: Object.freeze(participants) });
    }
    case "recording.started":
    case "recording.stopped":
      return updateRecording(state, event);
    default:
      return state;
  }
}

export function notifyRoomChanges(
  previous: RoomState | undefined,
  next: RoomState,
  emit: <K extends keyof RoomChangeMap>(type: K, value: RoomChangeMap[K]) => void,
): void {
  if (previous === next) return;
  if (previous) {
    if (!isDeepStrictEqual(previous.recording, next.recording)) emit("roomRecordingChanged", next);
    for (const p of Object.values(previous.participants)) {
      if (!next.participants[p.id]) emit("participantLeft", p);
    }
    for (const p of Object.values(next.participants)) {
      const old = previous.participants[p.id];
      if (old === p) continue;
      if (!old) {
        emit("participantJoined", p);
        continue;
      }
      for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
        if (!isDeepStrictEqual(old[key], p[key])) emit(fields[key], p);
      }
      if (old.selectedDevices !== p.selectedDevices) {
        for (const kind of ["audioinput", "audiooutput", "videoinput"] as const) {
          if (!isDeepStrictEqual(old.selectedDevices?.[kind], p.selectedDevices?.[kind])) {
            emit("participantSelectedDeviceChanged", { participant: p, kind });
          }
        }
      }
    }
  }
  emit("roomStateChanged", next);
}
