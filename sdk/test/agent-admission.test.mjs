import assert from "node:assert/strict";
import test from "node:test";
import { defineAgent, getArborAgentSession, LiveSessionClient, runAgent } from "@shutter-studio/live-session-sdk";
import { sessionServer, snapshot } from "./fixture.mjs";

const invite = "private-agent-invite";
const credential = "opaque-admission/redeemed+by=rooms";
const hostToken = "private-host-api-key";
const agentSnapshot = { ...snapshot, self: { ...snapshot.self, r: "Agent" } };
const roomsPath = "/api/rooms/v2/join-room";
const agentExchange = { session: { role: "agent" }, ws: { token: credential } };

test("Arbor Agent lookup refuses a response for a different shoot", async (t) => {
  const path = "/api/arbor/v1/sessions/42";
  const peer = await sessionServer(t, {
    responses: {
      [path]: {
        id: "57",
        guestShareUrl: "https://arbor.example.test/sessions/251?roomId=room-a&g=private-guest-invite",
        agentJoinToken: invite,
      },
    },
  });

  await assert.rejects(
    getArborAgentSession({ baseUrl: peer.baseUrl, apiToken: hostToken }, "42"),
    /Dashboard returned a different shoot/,
  );

  assert.equal(peer.requests.length, 1);
  assert.equal(peer.requests[0].path, path);
});

test("Arbor Agent lookup reports denied Dashboard access without attempting admission", async (t) => {
  const peer = await sessionServer(t, { httpStatus: 403 });

  await assert.rejects(
    getArborAgentSession({ baseUrl: peer.baseUrl, apiToken: hostToken }, "42"),
    /Dashboard request rejected \(HTTP 403\)/,
  );

  assert.equal(peer.requests.length, 1);
  assert.equal(peer.messages.length, 0);
});

function assignment(peer) {
  return { baseUrl: peer.baseUrl, roomId: "room-a", agentJoinToken: invite };
}

test("joinAsAgent exchanges the invite without host credentials and knocks as Agent", async (t) => {
  const peer = await sessionServer(t, {
    responses: { [roomsPath]: agentExchange },
    joinSnapshot: agentSnapshot,
  });
  const logs = [];
  const client = new LiveSessionClient(
    { baseUrl: peer.baseUrl, roomId: "host-room", apiToken: hostToken },
    { logger: (entry) => logs.push(entry) },
  );
  t.after(() => client.close());

  const room = await client.joinAsAgent(assignment(peer));

  assert.equal(room.localParticipant.role, "Agent");
  assert.equal(room.snapshot.area, "Live");
  assert.equal(peer.requests.length, 1);
  const [request] = peer.requests;
  assert.equal(request.method, "POST");
  assert.equal(request.path, roomsPath);
  assert.equal(request.headers.authorization, undefined);
  assert.equal(request.body.roomId, "room-a");
  assert.equal(request.body.joinToken, invite);
  assert.deepEqual(
    peer.messages.map((message) => message.cmd),
    ["join", "knock"],
  );
  assert.equal(peer.messages[0].room, "room-a");
  assert.equal(peer.messages[0].creds, credential);
  for (const secret of [invite, credential, hostToken]) assert.equal(JSON.stringify(logs).includes(secret), false);
});

test("runAgent waits for Agent admission before starting the definition", { timeout: 5000 }, async (t) => {
  const peer = await sessionServer(t, {
    responses: { [roomsPath]: agentExchange },
    joinSnapshot: agentSnapshot,
    waiting: true,
  });
  const knock = peer.waitFor("knock");
  const shutdown = new AbortController();
  t.after(() => shutdown.abort());
  const entries = [];
  const agent = defineAgent({
    entry: async (ctx) => {
      entries.push([ctx.room.localParticipant.role, ctx.room.snapshot.area]);
      ctx.shutdown();
    },
  });

  const run = runAgent(agent, { agentSession: assignment(peer), signal: shutdown.signal });
  await knock;
  const entriesBeforeAdmission = entries.length;
  peer.admit();
  await run;

  assert.equal(entriesBeforeAdmission, 0);
  assert.deepEqual(entries, [["Agent", "Live"]]);
  assert.equal(peer.messages.filter((message) => message.cmd === "knock").length, 1);
});

test("runAgent reports Rooms denial and never enters the definition", async (t) => {
  const peer = await sessionServer(t, { httpStatus: 403 });
  const agent = defineAgent({ entry: async () => assert.fail("Unexpected Agent entry") });

  await assert.rejects(
    runAgent(agent, { agentSession: assignment(peer) }),
    /Rooms invitation exchange rejected \(HTTP 403\)/,
  );

  assert.equal(peer.messages.length, 0);
});

test("joinAsAgent rejects a Rooms Subject exchange before opening Live", async (t) => {
  const peer = await sessionServer(t);
  const client = new LiveSessionClient();
  t.after(() => client.close());

  await assert.rejects(client.joinAsAgent(assignment(peer)), /Rooms did not authorize Agent access/);

  assert.equal(peer.requests.length, 1);
  assert.equal(peer.messages.length, 0);
  assert.equal(client.room, undefined);
});

for (const { scenario, response, error } of [
  {
    scenario: "denies the credential",
    response: { joinError: true },
    error: /Live command was rejected/,
  },
  {
    scenario: "assigns the Guest role",
    response: { joinSnapshot: snapshot },
    error: /Live did not authorize Agent access/,
  },
  {
    scenario: "returns admission for a different room",
    response: { joinSnapshot: { ...agentSnapshot, sid: "other-room|private-sid" } },
    error: /Live returned an Agent admission for a different room/,
  },
]) {
  test(`joinAsAgent refuses to knock when Live ${scenario}`, async (t) => {
    const peer = await sessionServer(t, { responses: { [roomsPath]: agentExchange }, ...response });
    const client = new LiveSessionClient();
    t.after(() => client.close());

    await assert.rejects(client.joinAsAgent(assignment(peer)), error);

    assert.deepEqual(
      peer.messages.map((message) => message.cmd),
      ["join"],
    );
    assert.equal(client.room, undefined);
    assert.equal(client.connectionState, "disconnected");
  });
}
