import { LiveSessionClient } from "@shutter-studio/live-session-sdk";

async function main(): Promise<void> {
  try {
    process.loadEnvFile(new URL("../../.env", import.meta.url));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }

  const { STUDIO_BASE_URL: baseUrl, STUDIO_API_TOKEN: apiToken } = process.env;
  if (!baseUrl?.trim() || !apiToken?.trim()) {
    throw new Error(
      "Session creation requires STUDIO_BASE_URL and STUDIO_API_TOKEN. " +
        "Export them or set them in examples/.env using examples/.env.sample.",
    );
  }

  const client = new LiveSessionClient({ baseUrl, apiToken });
  const { shootId, roomUrl } = await client.createSession(process.argv[2] ?? "Portrait");
  const guestUrl = await client.getGuestInviteUrl(shootId);

  console.log(`Host:  ${roomUrl ?? "Not available"}`);
  console.log(`Guest: ${guestUrl ?? "Not available"}`);
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Session creation failed.");
  process.exitCode = 1;
});
