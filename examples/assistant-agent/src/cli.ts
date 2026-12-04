#!/usr/bin/env node
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { getArborAgentSession, runAgent } from "@shutter-studio/live-session-sdk";
import { defaultModelDirectory, ensureParakeetModel } from "@shutter-studio/caption-media/parakeet-model";
import { createAssistantAgent } from "./assistant-agent.js";

const usage = `Usage: live-session '<shoot ID>' [--name 'Assistant agent']

Looks up an Arbor session by its shoot ID and joins as Agent.
Set STUDIO_BASE_URL and STUDIO_API_TOKEN in examples/.env or export them.
Host speech is transcribed locally and displayed as video captions.
Completed transcripts are printed to stdout as JSON.
Room and participant state is printed to stderr on admission and whenever it changes.
Requires Chromium. Missing model files are downloaded before joining.
--parakeet-model DIR overrides the model directory.
--stt-threads N sets inference threads (default 2, range 1-16).
Ctrl+C leaves without closing the room.`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      name: { type: "string" },
      "parakeet-model": { type: "string" },
      "stt-threads": { type: "string" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [shootId] = positionals;
  if (positionals.length !== 1 || !shootId || !/^[1-9]\d*$/.test(shootId)) throw new Error(usage);
  try {
    process.loadEnvFile(new URL("../../.env", import.meta.url));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }

  const { STUDIO_BASE_URL: baseUrl, STUDIO_API_TOKEN: apiToken } = process.env;
  if (!baseUrl?.trim() || !apiToken?.trim()) {
    throw new Error(
      "Assistant config requires STUDIO_BASE_URL and STUDIO_API_TOKEN. " +
        "Export them or set them in examples/.env using examples/.env.sample.",
    );
  }

  const modelDirectory = values["parakeet-model"]
    ? resolve(process.env.INIT_CWD ?? process.cwd(), values["parakeet-model"])
    : defaultModelDirectory;
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  const log = (operation: string, error = false) => {
    console.error(`${error ? "ERROR" : "INFO"} ${operation}`);
    if (error && !shutdown.signal.aborted) process.exitCode = 1;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const agentSession = await getArborAgentSession({ baseUrl, apiToken }, shootId);
    if (shutdown.signal.aborted) return;
    if (!agentSession) throw new Error("No Agent invite is available for this shoot.");

    try {
      await ensureParakeetModel(modelDirectory, {
        signal: shutdown.signal,
        onProgress: ({ file, received, total }) => {
          console.error(`INFO stt.model.download ${file} ${Math.floor((received / total) * 100)}%`);
        },
      });
    } catch (error) {
      if (shutdown.signal.aborted) return;
      throw error;
    }

    const agent = createAssistantAgent(
      {
        modelDirectory,
        numThreads: values["stt-threads"] ? Number(values["stt-threads"]) : undefined,
      },
      log,
    );
    await runAgent(agent, {
      agentSession,
      signal: shutdown.signal,
      connection: {
        name: values.name ?? "Assistant agent",
        logger: (entry) => log(entry.operation, entry.level === "error"),
      },
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

void main().catch((error) => {
  // parseArgs errors may echo arguments; never print the raw exception.
  console.error(error instanceof Error && !("code" in error) ? error.message : "Invalid CLI arguments; use --help");
  process.exitCode = 1;
});
