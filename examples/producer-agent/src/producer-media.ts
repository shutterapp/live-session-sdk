import { readFile } from "node:fs/promises";
import type { RemoteParticipant, Room, RoomParticipant } from "@shutter-studio/live-session-sdk";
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
  private unsubscribe: Array<() => void> = [];
  transcriber: ParakeetTranscriber;
  channel: CaptionChannel;
  generation = 0;
  private viewerAspectRange: [number, number] | null = null;
  private viewerAspects = new Map<string, Set<number>>();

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
    const updateRoster = (participant: RoomParticipant) => {
      if (participant.isLocal) return;

      this.selectGuest();
      this.updateViewerAspectRange();
    };
    this.unsubscribe = [
      this.room.on("participantJoined", updateRoster),
      this.room.on("participantLeft", updateRoster),
      this.room.on("participantViewportChanged", (participant) => {
        if (!participant.isLocal) this.updateViewerAspectRange();
      }),
      this.room.on("participantRoleChanged", (participant) => {
        if (!participant.isLocal) this.selectGuest();
      }),
      this.room.on("connectionStateChanged", (state) => {
        if (state === "connected") this.selectGuest();
      }),
    ];
    this.selectGuest();
    this.updateViewerAspectRange();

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

  private updateViewerAspectRange() {
    // On resume, the roster already includes every change in the server snapshot.
    const selfId = this.room.localParticipant.id;
    let narrowest = Infinity;
    let widest = 0;
    const viewerAspects = new Map<string, Set<number>>();
    for (const viewer of this.room.remoteParticipants.values()) {
      if (!viewer.viewport) continue;

      const previous = this.viewerAspects.get(viewer.id);
      const aspects = new Set<number>();
      for (const tile of viewer.viewport.tiles) {
        if (tile.cid !== selfId || tile.visible === false) continue;

        const aspect = tile.width / tile.height;
        if (aspect <= 0 || !Number.isFinite(aspect) || aspects.has(aspect)) continue;

        aspects.add(aspect);
        narrowest = Math.min(narrowest, aspect);
        widest = Math.max(widest, aspect);
        if (!previous?.has(aspect)) {
          console.error(
            JSON.stringify({
              event: "producer.viewerViewport",
              viewerId: viewer.id,
              viewerName: viewer.name,
              aspectRatio: aspect,
            }),
          );
        }
      }
      if (aspects.size) viewerAspects.set(viewer.id, aspects);
    }
    this.viewerAspects = viewerAspects;

    const previous = this.viewerAspectRange;
    if (narrowest === (previous?.[0] ?? Infinity) && widest === (previous?.[1] ?? 0)) return;

    this.viewerAspectRange = widest ? [narrowest, widest] : null;
    this.channel.update({ viewerAspectRange: this.viewerAspectRange });
  }

  async stop() {
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    await Promise.all([
      this.room.localParticipant.stopMedia(),
      this.channel.stop(),
      this.transcriber.stop(),
    ]);
  }
}
