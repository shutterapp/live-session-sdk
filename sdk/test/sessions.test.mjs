import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveSessionClient } from "../dist/index.js";
import { sessionServer, snapshot } from "./fixture.mjs";

test("create and share an invite using Dashboard HTTP alone", async (t) => {
  const url = "https://capture.example.com/sessions/17?roomId=studio-room&g=guest";
  const peer = await sessionServer(t, {
    responses: {
      "/api/v1/platform/sessions": {
        shootId: "42",
        sessionId: "17",
        roomId: "studio-room",
        roomUrl: null,
      },
      "/api/v1/platform/shoots/42": { guestShareUrl: url },
    },
  });
  const client = new LiveSessionClient({ baseUrl: peer.baseUrl, apiToken: "test-key" });
  const session = await client.createSession("Portrait");
  assert.deepEqual(session, {
    shootId: "42",
    sessionId: "17",
    roomId: "studio-room",
    roomUrl: null,
  });
  assert.equal(await client.getGuestInviteUrl(session.shootId), url);
  assert.deepEqual(
    peer.requests.map((r) => [r.method, r.path, r.headers.authorization]),
    [
      ["POST", "/api/v1/platform/sessions", "Bearer test-key"],
      ["GET", "/api/v1/platform/shoots/42", "Bearer test-key"],
    ],
  );
  assert.equal(peer.requests[0].body.inviteSubjectLater, true);
  assert.equal("arborWorkspaceId" in peer.requests[0].body, false);
  assert.equal("arborAutoUpload" in peer.requests[0].body, false);
  assert.deepEqual(peer.messages, []);
});

for (const arborAutoUpload of [true, false, null]) {
  test(`createSession sends arborAutoUpload=${arborAutoUpload}`, async (t) => {
    const peer = await sessionServer(t, {
      responses: {
        "/api/v1/platform/sessions": { shootId: "42", sessionId: "17", roomId: "studio-room" },
      },
    });
    const client = new LiveSessionClient({ baseUrl: peer.baseUrl, apiToken: "test-key" });

    await client.createSession("Portrait", { arborAutoUpload });

    assert.equal(peer.requests[0].body.arborAutoUpload, arborAutoUpload);
  });
}

test("createSession returns the browser host URL supplied by Dashboard", async (t) => {
  const roomUrl = "https://capture.example.com/sessions/17?roomId=studio-room&t=host-token";
  const peer = await sessionServer(t, {
    responses: {
      "/api/v1/platform/sessions": {
        shootId: "42",
        sessionId: "17",
        roomId: "studio-room",
        roomUrl,
      },
    },
  });
  const client = new LiveSessionClient({ baseUrl: peer.baseUrl, apiToken: "test-key" });

  const session = await client.createSession("Portrait", { arborWorkspaceId: "workspace-custom" });

  assert.equal(session.roomUrl, roomUrl);
  assert.equal(peer.requests[0].body.arborWorkspaceId, "workspace-custom");
});

const hostResponse = { session: { role: "host" }, ws: { token: "server-issued" } };
test("getSession reads both links and the stored Arbor settings without joining", async (t) => {
  const guestShareUrl = "https://capture.example.com/sessions/18?roomId=studio-room&g=guest-token";
  const hostJoinUrl = "https://capture.example.com/sessions/18?roomId=studio-room&t=host-token";
  const peer = await sessionServer(t, {
    responses: {
      "/api/v1/platform/shoots/42": {
        guestShareUrl,
        hostJoinUrl,
        arborAutoUpload: false,
        arborWorkspaceId: "workspace-custom",
      },
    },
  });
  const client = new LiveSessionClient({ baseUrl: peer.baseUrl, apiToken: "test-key" });

  const session = await client.getSession("42");

  assert.deepEqual(session, {
    shootId: "42",
    guestShareUrl,
    hostJoinUrl,
    arborAutoUpload: false,
    arborWorkspaceId: "workspace-custom",
  });
  assert.deepEqual(
    peer.requests.map((r) => [r.method, r.path, r.headers.authorization]),
    [["GET", "/api/v1/platform/shoots/42", "Bearer test-key"]],
  );
  assert.deepEqual(peer.messages, []);
});

test("getSession returns null for missing links and settings", async (t) => {
  const peer = await sessionServer(t, { responses: { "/api/v1/platform/shoots/42": {} } });
  const client = new LiveSessionClient({ baseUrl: peer.baseUrl, apiToken: "test-key" });

  assert.deepEqual(await client.getSession("42"), {
    shootId: "42",
    guestShareUrl: null,
    hostJoinUrl: null,
    arborAutoUpload: null,
    arborWorkspaceId: null,
  });
});

test("getHostJoinUrl reads the shoot's browser host URL without joining", async (t) => {
  const hostJoinUrl = "https://capture.example.com/sessions/18?roomId=studio-room&t=host-token";
  const peer = await sessionServer(t, {
    responses: { "/api/v1/platform/shoots/42": { hostJoinUrl } },
  });
  const client = new LiveSessionClient({ baseUrl: peer.baseUrl, apiToken: "test-key" });

  assert.equal(await client.getHostJoinUrl("42"), hostJoinUrl);
  assert.deepEqual(
    peer.requests.map((r) => [r.method, r.path, r.headers.authorization]),
    [["GET", "/api/v1/platform/shoots/42", "Bearer test-key"]],
  );
  assert.deepEqual(peer.messages, []);
});

test("host joins with an explicit base URL, room ID and API token", async (t) => {
  const peer = await sessionServer(t, {
    responses: { "/api/rooms/v2/join-room": hostResponse },
    joinSnapshot: { ...snapshot, self: { ...snapshot.self, r: "Host" } },
  });
  const client = new LiveSessionClient({ baseUrl: peer.baseUrl, apiToken: "test-key" });
  t.after(() => client.close());
  const room = await client.joinAsHost("studio-room");
  assert.equal(room.snapshot.area, "Live");
  assert.equal(room.localParticipant.role, "Host");
  assert.equal(room, client.room);
  assert.equal(peer.requests[0].headers.authorization, "Bearer test-key");
  assert.equal(peer.requests[0].body.roomId, "studio-room");
  assert.equal("joinToken" in peer.requests[0].body, false);
  assert.equal(peer.messages[0].creds, "server-issued");
  assert.equal(peer.messages[0].room, "studio-room");
  assert.ok(!JSON.stringify(peer.messages).includes("test-key"));
});

test("joinAsGuest returns the server's waiting-room decision", async (t) => {
  const peer = await sessionServer(t, { waiting: true });
  const client = new LiveSessionClient({
    name: "Visitor",
    baseUrl: "https://studio.example",
    apiToken: "host-only",
  });
  t.after(() => client.close());

  const room = await client.joinAsGuest(peer.guestUrl);

  assert.equal(room.snapshot.area, "WaitingRoom");
  assert.equal(room.localParticipant.role, "Guest");
  assert.equal(peer.messages[0].name, "Visitor");
  assert.equal(peer.requests[0].headers.authorization, undefined);
});

test("host join rejects a Guest role from Live", async (t) => {
  const peer = await sessionServer(t, { responses: { "/api/rooms/v2/join-room": hostResponse } });
  const client = new LiveSessionClient({
    baseUrl: peer.baseUrl,
    apiToken: "test-key",
    sessionId: "17",
    roomId: "studio-room",
  });
  await assert.rejects(client.connect(), /Host access/);
});

test("Host closes the room with a single leave command before disconnecting", async (t) => {
  const peer = await sessionServer(t, {
    responses: { "/api/rooms/v2/join-room": hostResponse },
    joinSnapshot: { ...snapshot, self: { ...snapshot.self, r: "Host" } },
  });
  const client = new LiveSessionClient({ baseUrl: peer.baseUrl, apiToken: "test-key" });
  await client.joinAsHost("studio-room");
  const leave = peer.waitFor("leave");

  client.closeRoom();
  await client.close();

  assert.equal((await leave).close, true);
  assert.deepEqual(
    peer.messages.map((m) => m.cmd),
    ["join", "knock", "leave"],
  );
});
