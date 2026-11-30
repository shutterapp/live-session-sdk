import { LiveSessionClient } from "@shutter-studio/live-session-sdk";
import { ProducerAgent } from "./producer-agent.js";

async function main(): Promise<void> {
  try {
    process.loadEnvFile(new URL("../../.env", import.meta.url));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }

  const { STUDIO_BASE_URL: baseUrl, STUDIO_API_TOKEN: apiToken } = process.env;
  if (!baseUrl?.trim() || !apiToken?.trim()) {
    throw new Error(
      "Producer config requires STUDIO_BASE_URL and STUDIO_API_TOKEN. " +
        "Export them or set them in examples/.env using examples/.env.sample.",
    );
  }

  const client = new LiveSessionClient({ baseUrl, apiToken, name: "Producer agent" });
  try {
    const { shootId, roomId } = await client.createSession(process.argv[2] ?? "Portrait");
    const guestUrl = await client.getGuestInviteUrl(shootId);
    if (!guestUrl)
      throw new Error(`Shoot ${shootId} was created, but no guest invite is available.`);

    console.log(guestUrl);

    const room = await client.joinAsHost(roomId);
    console.error(`Producer joined as ${room.localParticipant.role} (${room.snapshot.area}).`);

    const producer = new ProducerAgent(client, room);
    const finish = () => producer.finish();
    process.on("SIGINT", finish);
    process.on("SIGTERM", finish);
    try {
      await producer.run();
    } finally {
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
    }
  } finally {
    await client.close();
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Producer failed.");
  process.exitCode = 1;
});
