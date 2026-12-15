import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { defineAgent, type JsonObject, type Room, type RoomState } from "@shutter-studio/live-session-sdk";
import { ParakeetTranscriber, type ParakeetOptions } from "@shutter-studio/caption-media/parakeet";
import { CaptionChannel } from "@shutter-studio/caption-media/caption-channel";
import { announceCaptionDevices } from "@shutter-studio/caption-media/devices";

function dumpRoomState(state: RoomState): void {
  console.error(
    "Room state:\n%s",
    inspect(state, {
      depth: null,
      colors: Boolean(process.stderr.isTTY),
      compact: false,
      maxArrayLength: null,
    }),
  );
}

export function createAssistantAgent(options: ParakeetOptions, log: (operation: string, error?: boolean) => void) {
  return defineAgent({
    entry: async ({ room, signal, onShutdown }) => {
      const assistant = new AssistantAgent(room, options, log);
      onShutdown(() => assistant.stop());
      await assistant.start(signal);
    },
  });
}

export class AssistantAgent {
  #room: Room;
  #unsubscribe?: () => void;
  #unsubscribeState?: () => void;
  #unsubscribeRecording?: () => void;
  #unsubscribeCommandRejected?: () => void;
  #mediaReady = false;
  #transcriber: ParakeetTranscriber;
  #channel: CaptionChannel;
  #hostId?: string;
  #generation = 0;
  #stopped = false;
  #log: (operation: string, error?: boolean) => void;

  constructor(room: Room, options: ParakeetOptions, log: (operation: string, error?: boolean) => void) {
    this.#room = room;
    this.#log = log;
    this.#channel = new CaptionChannel(
      (generation, samples) => {
        if (this.#stopped || !this.#hostId || generation !== this.#generation) return;
        this.#transcriber.accept({ participantId: this.#hostId, sampleRate: 16_000, samples });
      },
      (event) => this.#onMediaEvent(event),
      log,
    );
    this.#transcriber = new ParakeetTranscriber(
      options,
      (result) => {
        if (this.#stopped || result.participantId !== this.#hostId) return;
        this.#update({ caption: result.text });
        console.log(
          JSON.stringify({
            event: "transcript",
            participantId: result.participantId,
            text: result.text,
          }),
        );

        const phrase = result.text.toLowerCase().replace(/[\p{P}\s]+/gu, " ").trim();
        if (phrase !== "start recording" && phrase !== "stop recording") return;

        const command = phrase === "start recording" ? "record-start" : "record-stop";
        this.#log(`room.recording.requested command=${command}`);
        try {
          if (command === "record-start") this.#room.startRecording();
          else this.#room.stopRecording();
        } catch {
          this.#log(`room.recording.send-failed command=${command}`, true);
        }
      },
      (operation, error) => {
        this.#log(operation, error);
        if (error) this.#update({ transcriptionAvailable: false, listening: false, caption: "" });
      },
    );
  }

  async start(signal?: AbortSignal): Promise<void> {
    dumpRoomState(this.#room.snapshot);
    let lastRecordingId: string | null | undefined;
    const logRecording = (snapshot: RoomState) => {
      const recordingId = snapshot.recording?.id ?? null;
      if (recordingId === lastRecordingId) return;
      lastRecordingId = recordingId;
      this.#log(recordingId === null ? "room.recording idle" : `room.recording active id=${recordingId}`);
    };
    this.#unsubscribeRecording = this.#room.on("roomRecordingChanged", logRecording);
    this.#unsubscribeCommandRejected = this.#room.on("commandRejected", ({ command, error }) => {
      this.#log(`room.recording.rejected command=${command} error=${error}`, true);
    });
    logRecording(this.#room.snapshot);
    this.#unsubscribeState = this.#room.on("roomStateChanged", (state) => {
      dumpRoomState(state);
      this.syncParticipants();
    });
    this.#unsubscribe = this.#room.protocol.onEvent((event) => {
      console.log(JSON.stringify({ event: event.type, participantId: event.participantId }));
      if (event.type === "joined" && this.#mediaReady) this.#announceDevices();
    });
    this.syncParticipants();

    const sourceScript = await readFile(new URL("./browser.js", import.meta.url), "utf8");
    signal?.throwIfAborted();
    const config = await this.#channel.start();
    await this.#transcriber.start();
    signal?.throwIfAborted();
    if (this.#stopped) return;

    await this.#room.localParticipant.startMedia({
      sourceScript: `window.studioCaptionChannel = ${JSON.stringify(config)};\n${sourceScript}`,
      recordingDirectory: fileURLToPath(new URL("../recordings/", import.meta.url)),
      browserPermissions: ["local-network-access"],
      videoEncoding: {
        maxBitrate: 3_000_000,
        maxFramerate: 15,
        scaleResolutionDownBy: 1,
        degradationPreference: "maintain-resolution",
      },
    });
    await this.#room.waitUntilLive({ signal });

    this.#mediaReady = true;
    this.syncParticipants();
    this.#announceDevices();
    console.log(
      JSON.stringify({
        status: "connected",
        participantId: this.#room.localParticipant.id,
        role: this.#room.localParticipant.role,
        area: this.#room.snapshot.area,
      }),
    );
  }

  syncParticipants(): void {
    const id = [...this.#room.remoteParticipants.values()].find((p) => p.role === "Host" && !p.isLegacy)?.id;
    if (id === this.#hostId) return;

    this.#hostId = id;
    this.#generation++;
    this.#transcriber.reset();
    this.#update({
      participantId: id ?? null,
      generation: this.#generation,
      hostPresent: Boolean(id),
      caption: "",
      listening: false,
      level: 0,
    });
    this.#log(id ? "stt.host.selected" : "stt.host.cleared");
  }

  #onMediaEvent(event: JsonObject): void {
    if (this.#stopped || event.participantId !== this.#hostId) return;
    if (event.type === "audio.dropped") {
      this.#transcriber.reset();
      this.#log("stt.audio.dropped");
    } else if (event.type === "audio.stopped") {
      this.#transcriber.reset();
    } else if (event.type === "audio.failed") {
      this.#log("stt.audio.failed", true);
      this.#update({ transcriptionAvailable: false, listening: false });
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#unsubscribe?.();
    this.#unsubscribeState?.();
    this.#unsubscribeRecording?.();
    this.#unsubscribeCommandRejected?.();
    await Promise.all([this.#room.localParticipant.stopMedia(), this.#transcriber.stop(), this.#channel.stop()]);
  }

  #announceDevices(): void {
    if (this.#room.snapshot.area !== "Live") return;
    announceCaptionDevices(this.#room.localParticipant, "matrix-camera", "Matrix captions");
  }

  #update(state: JsonObject): void {
    if (this.#stopped) return;
    this.#channel.update(state);
  }
}
