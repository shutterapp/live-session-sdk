import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { sessionServer, snapshot } from "../../../sdk/test/fixture.mjs";

const shootId = "42";
const roomId = "room-a";
const apiKey = "private-dashboard-key";
const agentToken = "private-agent-invite";
const guestToken = "private-guest-invite";
const admission = "opaque-admission/redeemed+by=rooms";
const detailsPath = `/api/arbor/v1/sessions/${shootId}`;
const roomsPath = "/api/rooms/v2/join-room";
const details = {
  id: shootId,
  guestShareUrl: `https://arbor.example.test/sessions/251?roomId=${roomId}&g=${guestToken}`,
  agentJoinToken: agentToken,
};

async function launch(t, peer) {
  const root = await mkdtemp(join(tmpdir(), "assistant-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dist = join(root, "assistant-agent", "dist");
  const model = join(root, "model");
  await mkdir(model);
  await cp(new URL("../dist/", import.meta.url), dist, { recursive: true });
  await symlink(fileURLToPath(new URL("../node_modules/", import.meta.url)), join(dist, "node_modules"), "junction");
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(root, ".env"), `STUDIO_BASE_URL=${peer.baseUrl}\nSTUDIO_API_TOKEN=${apiKey}\n`);
  // WaitingRoom keeps the recognizer unstarted while the CLI exercises signaling.
  for (const name of ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]) {
    await writeFile(join(model, name), "present");
  }

  const env = { ...process.env };
  delete env.STUDIO_BASE_URL;
  delete env.STUDIO_API_TOKEN;
  const cli = spawn(process.execPath, [join(dist, "cli.js"), shootId, "--parakeet-model", model], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(cli, "close");
  t.after(() => {
    if (cli.exitCode === null) cli.kill();
    return closed;
  });
  let output = "";
  cli.stdout.on("data", (chunk) => {
    output += chunk;
  });
  cli.stderr.on("data", (chunk) => {
    output += chunk;
  });
  return { closed, output: () => output };
}

test(
  "Assistant loads .env and exchanges the exact shoot's Agent invite under its room ID",
  { timeout: 10000 },
  async (t) => {
    const peer = await sessionServer(t, {
      responses: {
        [detailsPath]: details,
        [roomsPath]: { session: { role: "agent" }, ws: { token: admission } },
      },
      joinSnapshot: { ...snapshot, self: { ...snapshot.self, r: "Agent" } },
      waiting: true,
    });
    const knock = peer.waitFor("knock");

    const cli = await launch(t, peer);
    await Promise.race([knock, cli.closed.then(() => assert.fail("Assistant stopped before knocking"))]);
    peer.send({ type: "room.closed", data: {} });

    assert.deepEqual(await cli.closed, [0, null]);
    assert.deepEqual(
      peer.requests.map(({ method, path }) => [method, path]),
      [
        ["GET", detailsPath],
        ["POST", roomsPath],
      ],
    );
    const [lookup, exchange] = peer.requests;
    assert.equal(lookup.headers.authorization, `Bearer ${apiKey}`);
    assert.equal(exchange.headers.authorization, undefined);
    assert.equal(exchange.body.roomId, roomId);
    assert.equal(exchange.body.joinToken, agentToken);
    assert.equal(peer.messages[0].room, roomId);
    assert.equal(peer.messages[0].creds, admission);
    assert.doesNotMatch(cli.output(), /agent\.started/);
    for (const secret of [apiKey, agentToken, guestToken, admission]) {
      assert.equal(cli.output().includes(secret), false, "Assistant output exposed a credential");
    }
  },
);

test("Assistant stops after the targeted details return no Agent invite", { timeout: 10000 }, async (t) => {
  const peer = await sessionServer(t, {
    responses: { [detailsPath]: { ...details, agentJoinToken: null } },
  });

  const cli = await launch(t, peer);

  assert.deepEqual(await cli.closed, [1, null]);
  assert.match(cli.output(), /No Agent invite is available for this shoot/);
  assert.deepEqual(
    peer.requests.map(({ path }) => path),
    [detailsPath],
  );
  assert.equal(peer.messages.length, 0);
});
