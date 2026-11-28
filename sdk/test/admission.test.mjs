import assert from "node:assert/strict";
import test from "node:test";
import { LiveSessionClient } from "../dist/index.js";
import { sessionServer } from "./fixture.mjs";

async function join(t, options) {
  const peer = await sessionServer(t, options);
  const client = new LiveSessionClient();
  t.after(() => client.close());
  const room = await client.joinAsGuest(peer.guestUrl);
  return { peer, client, room };
}

test("a connected guest can wait for admission without another connection transition", async (t) => {
  const { peer, room } = await join(t, { waiting: true });
  const transitions = [];
  const off = room.on("connectionStateChanged", (state) => transitions.push(state));
  assert.equal(room.connectionState, "connected");
  assert.equal(room.snapshot.area, "WaitingRoom");

  const admitted = room.waitUntilLive();
  peer.admit();
  await admitted;
  await room.waitUntilLive();
  off();

  assert.equal(room.snapshot.area, "Live");
  assert.deepEqual(transitions, []);
});

test("aborting an admission wait leaves the guest connected", async (t) => {
  const { room } = await join(t, { waiting: true });
  const controller = new AbortController();
  const wait = room.waitUntilLive({ signal: controller.signal });
  controller.abort();

  await assert.rejects(wait, { name: "AbortError" });
  assert.equal(room.connectionState, "connected");
});

test("room closure notifies the guest and rejects pending and future waits", async (t) => {
  const { room, peer } = await join(t, { waiting: true });
  const changes = [];
  room.on("connectionStateChanged", (state, reason) =>
    changes.push([state, reason, room.connectionState]),
  );
  const wait = room.waitUntilLive();

  peer.send({ type: "room.closed", data: {} });

  await assert.rejects(wait, /roomClosed/);
  await assert.rejects(room.waitUntilLive(), /closed/);
  assert.deepEqual(changes, [["disconnected", "roomClosed", "disconnected"]]);
});

test(
  "a retained Live snapshot does not settle an admission wait until signaling resumes",
  { timeout: 10000 },
  async (t) => {
    const { room, peer, client } = await join(t);
    const lost = Promise.withResolvers();
    const changes = [];
    room.on("connectionStateChanged", (state, reason) => {
      changes.push([state, reason]);
      if (state === "reconnecting") lost.resolve();
    });
    peer.close();
    await lost.promise;
    assert.equal(room.snapshot.area, "Live");

    await room.waitUntilLive();
    assert.equal(room.connectionState, "connected");
    await client.close();

    assert.deepEqual(changes, [
      ["reconnecting", undefined],
      ["connected", undefined],
      ["disconnected", "localLeave"],
    ]);
  },
);

test(
  "a rejected resume ends the admission wait even with a last-known Live area",
  { timeout: 10000 },
  async (t) => {
    const { room, peer } = await join(t, { rejectResume: true });
    const lost = Promise.withResolvers();
    room.on("connectionStateChanged", (state) => {
      if (state === "reconnecting") lost.resolve();
    });
    peer.close();
    await lost.promise;

    await assert.rejects(room.waitUntilLive(), /resumeFailed/);
    assert.equal(room.connectionState, "disconnected");
  },
);
