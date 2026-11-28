import assert from "node:assert/strict";
import test from "node:test";
import { LiveSessionClient, LocalParticipant, RemoteParticipant } from "../dist/index.js";
import { self, sessionServer, snapshot } from "./fixture.mjs";

const host = { cid: "100|1", uid: 100, did: 1, r: "Host", p: { name: "Host" } };
const mic = { id: "mic-1", label: "USB microphone", kind: "audioinput" };
const selection = { current: null, pending: null, paused: false };
const selected = {
  audioinput: { ...selection, current: mic.id, echoCancellation: true, noiseSuppression: false },
  audiooutput: selection,
  videoinput: selection,
};

function once(client, type) {
  return new Promise((resolve) => {
    const off = client.on(type, (event) => {
      off();
      resolve(event);
    });
  });
}

test("admission hydrates the roster, device reports and the local recording assignment", async (t) => {
  const peer = await sessionServer(t, {
    participants: [host, self],
    joinSnapshot: {
      ...snapshot,
      recording: { id: 42, track: { status: "recording" } },
      state: {
        [host.cid]: {
          "device.devices.list": [mic],
          "device.devices.state": selected,
          "device.battery.status": { level: 0, charging: true },
          "device.storage.status": { bytes: 0, raw: 0, compressed: 0 },
        },
      },
    },
  });
  const client = new LiveSessionClient(peer.guestUrl);
  t.after(() => client.disconnect());
  assert.equal(client.roomState, undefined);
  await client.connect();
  await client.knock();

  const state = client.roomState;
  assert.deepEqual(Object.keys(state.participants).sort(), [host.cid, self.cid]);
  assert.equal(state.selfId, self.cid);
  assert.deepEqual(state.recording, { id: "42" });
  assert.deepEqual(state.participants[self.cid].recording, { id: "42", status: "recording" });
  assert.deepEqual(state.participants[host.cid], {
    id: host.cid,
    name: "Host",
    role: "Host",
    isLegacy: false,
    devices: [mic],
    selectedDevices: selected,
    battery: { level: 0, charging: true },
    storage: { bytes: 0, compressed: 0, raw: 0 },
    recording: null,
  });
  assert.throws(() => {
    state.participants[host.cid].selectedDevices.audioinput.current = "changed";
  }, TypeError);
});

test("live reports publish granular changes once, after the snapshot changes", async (t) => {
  const peer = await sessionServer(t, { participants: [host] });
  const client = new LiveSessionClient(peer.guestUrl);
  t.after(() => client.disconnect());
  await client.connect();
  await client.knock();
  const initial = client.roomState;
  const seen = [];
  for (const type of [
    "participantBatteryChanged",
    "participantDevicesChanged",
    "participantSelectedDevicesChanged",
    "participantStorageChanged",
    "participantNameChanged",
    "participantRecordingChanged",
    "roomRecordingChanged",
    "participantLeft",
  ]) {
    client.onStateChange(type, (value) => seen.push([type, value, client.roomState]));
  }
  async function deliver(type, data, sender) {
    const received = once(client, type);
    peer.send({ p: sender, event: { type, data } });
    await received;
  }
  await deliver("device.battery.status", { level: 0 }, host.cid);
  const withBattery = client.roomState;
  await deliver("device.battery.status", { level: 0 }, host.cid);
  await deliver("device.battery.status", { level: "invalid" }, host.cid);
  await deliver("webrtc.p2p.offer", {}, host.cid);
  assert.equal(client.roomState, withBattery);
  assert.equal(initial.participants[host.cid].battery, null);
  assert.equal(initial.participants[self.cid], withBattery.participants[self.cid]);
  assert.equal(seen[0][1], withBattery.participants[host.cid]);
  assert.equal(seen[0][2], withBattery);

  await deliver("device.devices.list", [mic], host.cid);
  await deliver("device.devices.state", selected, host.cid);
  await deliver("device.storage.status", { bytes: 12 }, host.cid);
  await deliver("room.joined", { ...host, p: { name: "Alice" } });
  assert.equal(client.roomState.participants[host.cid].battery.level, 0);
  await deliver("recording.started", { id: "42", tracks: {} });
  await deliver("local-recording.state", { id: "42", state: "started", startedAt: 100 }, host.cid);
  assert.equal(client.roomState.participants[host.cid].recording.status, "recording");
  await deliver("local-recording.state", { state: "stopped", error: "disk full" }, host.cid);
  assert.equal(client.roomState.participants[host.cid].recording.status, "failed");
  assert.equal(client.roomState.recording.id, "42");
  await deliver("recording.stopped", {});
  await deliver("room.left", { cid: host.cid });
  await deliver("device.battery.status", { level: 33 }, host.cid);
  assert.equal(client.roomState.participants[host.cid], undefined);
  assert.deepEqual(
    seen.map(([type]) => type),
    [
      "participantBatteryChanged",
      "participantDevicesChanged",
      "participantSelectedDevicesChanged",
      "participantStorageChanged",
      "participantNameChanged",
      "roomRecordingChanged",
      "participantRecordingChanged",
      "participantRecordingChanged",
      "roomRecordingChanged",
      "participantRecordingChanged",
      "participantLeft",
    ],
  );
});

test("resume reconciles membership and scoped telemetry while retaining locally published devices", async (t) => {
  const peer = await sessionServer(t, { participants: [host] });
  const client = new LiveSessionClient(peer.guestUrl);
  t.after(() => client.disconnect());
  await client.connect();
  await client.knock();
  client.publishDeviceState(selected);
  const local = client.roomState.participants[self.cid];
  assert.deepEqual(local.selectedDevices, selected);
  const battery = once(client, "device.battery.status");
  peer.send({ type: "device.battery.status", p: host.cid, data: { level: 75 } });
  await battery;
  const joined = once(client, "room.joined");
  peer.send({ type: "room.joined", data: { ...host, cid: "88|1", r: "Agent" } });
  await joined;
  const removed = [];
  client.onStateChange("participantLeft", (p) => removed.push(p.id));
  const resumed = once(client, "joined");
  peer.close();
  await resumed;
  assert.deepEqual(removed, ["88|1"]);
  assert.equal(client.roomState.participants[host.cid].battery, null);
  assert.equal(client.roomState.participants[self.cid], local);
});

test(
  "the joined room stays current across admission, participant changes and resume",
  { timeout: 8000 },
  async (t) => {
    const legacy = { ...host, cid: "101|1", l: true };
    const peer = await sessionServer(t, { waiting: true, participants: [self, host, legacy] });
    const client = new LiveSessionClient();
    t.after(() => client.close());
    const room = await client.joinAsGuest(peer.guestUrl);
    const waiting = room.snapshot;
    const admission = once(room.protocol, "joined");
    peer.admit();
    await admission;
    assert.equal(waiting.area, "WaitingRoom");
    assert.equal(room.snapshot.area, "Live");
    assert.equal(room.remoteParticipants.has(room.localParticipant.id), false);
    assert.equal(room.remoteParticipants.get(legacy.cid).isLegacy, true);
    const remotes = room.remoteParticipants;
    const retained = remotes.get(legacy.cid);
    const originalHost = remotes.get(host.cid);
    assert.ok(room.localParticipant instanceof LocalParticipant);
    assert.ok(originalHost instanceof RemoteParticipant);
    assert.equal(room.getParticipantById(self.cid), room.localParticipant);
    assert.equal(originalHost.state, room.snapshot.participants[host.cid]);

    const left = once(room, "participantLeft");
    peer.send({ type: "room.left", data: { cid: host.cid } });
    assert.equal(await left, originalHost);
    assert.equal(remotes.has(host.cid), false);
    const resume = once(room.protocol, "joined");
    peer.close();
    await resume;
    assert.equal(client.room, room);
    assert.equal(room.remoteParticipants, remotes);
    assert.equal(room.getParticipantById(legacy.cid), retained);
    assert.notEqual(room.getParticipantById(host.cid), originalHost);
    assert.equal(room.remoteParticipants.get(host.cid).role, "Host");
    assert.equal(room.snapshot.area, "Live");
  },
);

test("a local speaker switch emits its kind and live handle once while the old snapshot stays readable", async (t) => {
  const peer = await sessionServer(t);
  const client = new LiveSessionClient();
  t.after(() => client.close());
  const room = await client.joinAsGuest(peer.guestUrl);
  const me = room.localParticipant;
  me.publishDeviceState(selected);
  const before = me.state;
  const changes = [];
  const off = room.on("participantSelectedDeviceChanged", (p, kind) => {
    changes.push([p, kind, p.selectedDevices[kind].current]);
  });
  const switched = { ...selected, audiooutput: { ...selection, current: "speaker" } };
  me.publishDeviceState(switched);
  me.publishDeviceState(switched);
  off();
  me.publishDeviceState(selected);
  assert.deepEqual(changes, [[me, "audiooutput", "speaker"]]);
  assert.equal(before.selectedDevices.audiooutput.current, null);
});
