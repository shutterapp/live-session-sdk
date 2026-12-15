import { test } from "node:test";
import assert from "node:assert/strict";
import { defineAgent, LiveSessionClient, runAgent } from "../dist/index.js";
import { sessionServer, snapshot } from "./fixture.mjs";

for (const { command, error, idForm, send, responseId } of [
  {
    command: "record-start",
    error: "forbidden",
    idForm: "string rid",
    send: (room) => room.startRecording(),
    responseId: (mid) => ({ rid: mid }),
  },
  {
    command: "record-start",
    error: "forbidden",
    idForm: "omitted rid",
    send: (room) => room.startRecording(),
    responseId: () => ({}),
  },
  {
    command: "record-stop",
    error: "no-active-recording",
    idForm: "numeric rid",
    send: (room) => room.stopRecording(),
    responseId: (mid) => ({ rid: Number(mid) }),
  },
]) {
  test(`direct Room reports ${command} rejection: ${error} with ${idForm}`, { timeout: 5000 }, async (t) => {
    const peer = await sessionServer(t);
    const client = new LiveSessionClient();
    t.after(() => client.close());
    const room = await client.joinAsGuest(peer.guestUrl);
    const before = room.snapshot;
    const rejected = Promise.withResolvers();
    room.on("commandRejected", rejected.resolve);
    const sent = peer.waitFor(command);

    const result = send(room);
    const { mid } = await sent;
    peer.send({ type: "resp", cmd: command, ...responseId(mid), error });

    assert.equal(result, undefined);
    assert.deepEqual(await rejected.promise, { command, error });
    assert.equal(room.snapshot, before);
    assert.equal(room.connectionState, "connected");
  });
}

test(
  "a pending recording RPC receives its rejection without emitting commandRejected",
  { timeout: 5000 },
  async (t) => {
    const peer = await sessionServer(t);
    const client = new LiveSessionClient();
    t.after(() => client.close());
    const room = await client.joinAsGuest(peer.guestUrl);
    const rejections = [];
    room.on("commandRejected", (rejection) => rejections.push(rejection));
    const sent = peer.waitFor("record-start");

    const rejected = assert.rejects(room.protocol.command("record-start"), /Live command was rejected by the server/);
    const { mid } = await sent;
    peer.send({ type: "resp", cmd: "record-start", rid: Number(mid), error: "forbidden" });
    await rejected;

    assert.deepEqual(rejections, []);
  },
);

test("recording success events update the Room without emitting commandRejected", { timeout: 5000 }, async (t) => {
  const peer = await sessionServer(t);
  const client = new LiveSessionClient();
  t.after(() => client.close());
  const room = await client.joinAsGuest(peer.guestUrl);
  const rejections = [];
  room.on("commandRejected", (rejection) => rejections.push(rejection));
  const recordingChanged = Promise.withResolvers();
  room.on("roomRecordingChanged", recordingChanged.resolve);
  const sent = peer.waitFor("record-start");

  room.startRecording();
  await sent;
  peer.send({ type: "recording.started", data: { id: "take-42" } });

  assert.deepEqual((await recordingChanged.promise).recording, { id: "take-42" });
  assert.deepEqual(rejections, []);
});

test("unrelated, unknown, and successful responses do not emit commandRejected", { timeout: 5000 }, async (t) => {
  const peer = await sessionServer(t, { command: "barrier" });
  const client = new LiveSessionClient();
  t.after(() => client.close());
  const room = await client.joinAsGuest(peer.guestUrl);
  const rejections = [];
  room.on("commandRejected", (rejection) => rejections.push(rejection));

  peer.send({ type: "resp", cmd: "custom-command", error: "forbidden" });
  peer.send({ type: "resp", cmd: "record-start", error: "other-error" });
  peer.send({ type: "resp", cmd: "record-stop", data: {} });
  await room.protocol.command("barrier");

  assert.deepEqual(rejections, []);
});

test("managed Agent Room delivers recording rejections through its subscription", { timeout: 5000 }, async (t) => {
  const peer = await sessionServer(t, {
    responses: { "/api/rooms/v2/join-room": { session: { role: "agent" }, ws: { token: "agent-credentials" } } },
    joinSnapshot: { ...snapshot, area: "Live", self: { ...snapshot.self, r: "Agent" } },
  });
  const shutdown = new AbortController();
  t.after(() => shutdown.abort());
  const rejected = Promise.withResolvers();
  const sent = peer.waitFor("record-stop");
  const definition = defineAgent({
    entry: async (ctx) => {
      ctx.room.on("commandRejected", (rejection) => {
        rejected.resolve(rejection);
        ctx.shutdown();
      });
      ctx.room.stopRecording();
    },
  });

  const done = runAgent(definition, {
    agentSession: { baseUrl: peer.baseUrl, roomId: "room-a", agentJoinToken: "agent-invite" },
    signal: shutdown.signal,
  });
  const { mid } = await sent;
  peer.send({ type: "resp", cmd: "record-stop", rid: mid, error: "forbidden" });
  await done;

  assert.deepEqual(await rejected.promise, { command: "record-stop", error: "forbidden" });
});
