import type { JsonObject } from "./protocol.js";

/** Implemented by caller-supplied browser code, never by the SDK. */
export interface BrowserMediaSource {
  stream: MediaStream;
  /** Receive initial state, if supplied, and later `updateMedia()` calls in the browser. */
  update?(state: JsonObject): void | Promise<void>;
  /** Receive a remote peer's incoming track. Use the Live participant ID to select audio or video sources. */
  onRemoteTrack?(participantId: string, track: MediaStreamTrack): void;
  /** Observe this peer's WebRTC connection state independently of room admission or signaling. */
  onPeerState?(participantId: string, state: RTCPeerConnectionState): void;
  /** Release resources your source created. The SDK stops the stream's tracks after this returns. */
  stop(): void | Promise<void>;
}

export interface VideoEncodingOptions {
  maxBitrate?: number;
  maxFramerate?: number;
  scaleResolutionDownBy?: number;
  degradationPreference?: RTCDegradationPreference;
}

declare global {
  interface Window {
    studioMediaSource: BrowserMediaSource | Promise<BrowserMediaSource>;
    /** Send an event from the browser source to the caller's `MediaOptions.onEvent` callback. */
    studioMediaEmit(event: JsonObject): Promise<void>;
  }
}
