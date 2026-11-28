import { readFile } from "node:fs/promises";
import type { RemoteParticipant, Room } from "@shutter-studio/live-session-sdk";
import { fileURLToPath } from "node:url";
import { CaptionChannel } from "@shutter-studio/caption-media/caption-channel";
import {
  defaultModelDirectory,
  ensureParakeetModel,
} from "@shutter-studio/caption-media/parakeet-model";
import { announceCaptionDevices } from "@shutter-studio/caption-media/devices";
import { ParakeetTranscriber } from "@shutter-studio/caption-media/parakeet";

export class ProducerMedia {
  guest?: RemoteParticipant;
  unsubscribe?: () => void;
  transcriber: ParakeetTranscriber;
  channel: CaptionChannel;
  generation = 0;

  constructor(
    private readonly room: Room,
    onTranscript: (text: string) => void,
  ) {
    this.transcriber = new ParakeetTranscriber(
      { modelDirectory: defaultModelDirectory },
      ({ participantId, text }) => {
        if (!this.guest || participantId !== this.guest.id) return;

        onTranscript(text);
        this.channel.update({ speaker: this.guest.name ?? "Guest", caption: text });
      },
      (operation, error) => {
        console.error(operation);
        if (error) this.channel.update({ transcriptionAvailable: false });
      },
    );
    this.channel = new CaptionChannel(
      (generation, samples) => {
        if (this.guest && generation === this.generation) {
          this.transcriber.accept({ participantId: this.guest.id, sampleRate: 16_000, samples });
        }
      },
      (event) => {
        if (this.guest && event.participantId === this.guest.id) this.transcriber.reset();
      },
      (operation) => console.error(operation),
    );
  }

  async start(signal: AbortSignal) {
    this.unsubscribe = this.room.on("roomStateChanged", () => this.selectGuest());
    this.selectGuest();

    await ensureParakeetModel(defaultModelDirectory, { signal });
    signal.throwIfAborted();
    await this.transcriber.start();
    signal.throwIfAborted();
    const config = await this.channel.start();
    const script = await readFile(new URL("./browser.js", import.meta.url), "utf8");

    await this.room.localParticipant.startMedia({
      sourceScript: `window.studioCaptionChannel = ${JSON.stringify(config)};\n${script}`,
      recordingDirectory: fileURLToPath(new URL("../recordings/", import.meta.url)),
      browserPermissions: ["local-network-access"],
      videoEncoding: {
        maxFramerate: 15,
        maxBitrate: 3_000_000,
        degradationPreference: "maintain-resolution",
      },
    });
    await this.room.waitUntilLive({ signal });
    announceCaptionDevices(this.room.localParticipant, "producer-camera", "Producer captions");
  }

  selectGuest() {
    const guest = [...this.room.remoteParticipants.values()].find(
      (p) => p.role === "Guest" && !p.isLegacy,
    );
    if (guest === this.guest) return;

    this.guest = guest;
    this.generation++;
    this.transcriber.reset();
    this.channel.update({ participantId: guest?.id ?? null, generation: this.generation });
  }

  async stop() {
    this.unsubscribe?.();
    await Promise.all([
      this.room.localParticipant.stopMedia(),
      this.channel.stop(),
      this.transcriber.stop(),
    ]);
  }
}
