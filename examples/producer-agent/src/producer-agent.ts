import type { LiveSessionClient, Room, RoomState } from "@shutter-studio/live-session-sdk";
import { ProducerMedia } from "./producer-media.js";

export class ProducerAgent {
  private readonly shutdown = new AbortController();
  private startRequested = false;

  constructor(
    private readonly client: LiveSessionClient,
    private readonly room: Room,
  ) {}

  finish() {
    if (this.shutdown.signal.aborted) return;

    if (this.room.snapshot.recording || this.startRequested) this.room.stopRecording();
    this.client.closeRoom();
  }

  private handleTranscript(text: string) {
    if (this.shutdown.signal.aborted) return;
    const recording = this.room.snapshot.recording;
    const command = text
      .trimStart()
      .replace(/[\s\p{P}]+$/u, "")
      .toLowerCase();

    switch (command) {
      case "start recording":
        if (!recording && !this.startRequested) {
          this.room.startRecording();
          this.startRequested = true;
        }
        break;
      case "stop recording":
        if (recording || this.startRequested) this.room.stopRecording(recording?.id);
        break;
      case "finish session":
        this.finish();
    }
  }

  async run() {
    const disconnected = new Promise<void>((resolve) =>
      this.client.on("disconnected", () => {
        this.shutdown.abort();
        resolve();
      }),
    );
    const resetStartRequest = this.client.onEvent(({ type }) => {
      if (["recording.started", "recording.stopped", "joined"].includes(type))
        this.startRequested = false;
    });
    const media = new ProducerMedia(this.room, (text) => this.handleTranscript(text));

    let lastRecordingId: string | null | undefined;
    const logRecording = (snapshot: RoomState) => {
      const recordingId = snapshot.recording?.id ?? null;
      if (recordingId === lastRecordingId) return;
      lastRecordingId = recordingId;
      console.error(
        recordingId === null
          ? "INFO room.recording idle"
          : `INFO room.recording active id=${recordingId}`,
      );
    };
    const unsubscribeRecording = this.room.on("roomRecordingChanged", logRecording);

    try {
      logRecording(this.room.snapshot);
      await media.start(this.shutdown.signal);
      await disconnected;
    } catch (error) {
      if (!this.shutdown.signal.aborted) throw error;
    } finally {
      unsubscribeRecording();
      resetStartRequest();
      await media.stop();
    }
  }
}
