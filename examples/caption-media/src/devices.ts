import type { LocalParticipant } from "@shutter-studio/live-session-sdk";

export function announceCaptionDevices(
  participant: LocalParticipant,
  cameraId: string,
  label: string,
): void {
  participant.publishDeviceList({
    videoinput: [{ id: cameraId, label }],
    audioinput: [{ id: "silent-mic", label: "Silent microphone" }],
    audiooutput: [],
  });
  participant.publishDeviceState({
    audioinput: {
      current: "silent-mic",
      pending: null,
      paused: false,
      echoCancellation: false,
      noiseSuppression: false,
    },
    videoinput: { current: cameraId, pending: null, paused: false },
    audiooutput: { current: null, pending: null, paused: true },
  });
}
