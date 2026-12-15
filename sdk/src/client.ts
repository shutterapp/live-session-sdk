import { createRequire } from "node:module";
import type { AlwaysConnected as ConnectionManager, ConnectionStateChangeEvent } from "@deilux/websocket-js";
import { parseGuestUrl, type GuestSessionAddress } from "./guest-url.js";
import {
  object,
  participant,
  roomSnapshot,
  type EventHandler,
  type JsonObject,
  type RoomSnapshot,
  type SessionEvent,
} from "./protocol.js";
import type { MediaOptions, MediaPublisher } from "./media.js";
import type { DeviceList, DeviceState } from "./devices.js";
import { bindRoom, type DisconnectReason, type Room, type RoomConnectionState, type RoomEventMap } from "./room.js";
import { ParticipantRoster } from "./participants.js";
import {
  hydrateRoom,
  notifyRoomChanges,
  updateReport,
  updateRoom,
  type RoomChangeHandler,
  type RoomChangeMap,
  type RoomState,
} from "./room-state.js";
import {
  apiBase,
  createSession,
  getGuestInviteUrl,
  getHostJoinUrl,
  getSession,
  type ApiAccess,
  type CreateSessionOptions,
} from "./sessions.js";

export interface HostSession extends ApiAccess {
  roomId: string;
  sessionId?: string;
}

export interface AgentSession {
  /** Deployment base URL, for example the Arbor Capture origin. */
  baseUrl: string;
  /** The room ID is the `uid` on the Arbor sessions list item. */
  roomId: string;
  agentJoinToken: string;
}

type SessionAddress = Pick<GuestSessionAddress, "baseUrl" | "roomId"> & {
  sessionId?: string;
  guestToken?: string;
};

// Version 0.2.0's ESM entry has extensionless imports that Node cannot resolve.
const { AlwaysConnected, ConnectionState } = createRequire(import.meta.url)(
  "@deilux/websocket-js",
) as typeof import("@deilux/websocket-js");

export interface ClientOptions {
  name?: string;
  deviceId?: string;
  /** Defaults use same-origin API routes, not the legacy Collider endpoint. */
  roomsUrl?: string;
  webSocketUrl?: string;
  timeoutMs?: number;
  heartbeatMs?: number;
  /** A fresh invitation exchange otherwise creates a new anonymous participant/device. */
  logger?: (entry: { level: "info" | "error"; operation: string }) => void;
}

type ChangeListener = (
  name: keyof RoomEventMap,
  snapshot: RoomChangeMap[keyof RoomChangeMap] | undefined,
  args: RoomEventMap[keyof RoomEventMap],
) => void | Promise<void>;

interface PendingRequest {
  cmd: string;
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Owns the signaling connection for one session. Create another client to join again after leaving. */
export class LiveSessionClient {
  #address?: SessionAddress;
  #access?: ApiAccess;
  #hostToken?: string;
  #agentJoinToken?: string;
  #options: ClientOptions;
  #connection?: ConnectionManager;
  #connectionState: RoomConnectionState = "disconnected";
  /** Signaling state. A successful resume becomes connected after the room has been reconciled. */
  get connectionState(): RoomConnectionState {
    return this.#connectionState;
  }
  #snapshot?: RoomSnapshot;
  #roomState?: RoomState;
  #room?: Room;
  #participants = new ParticipantRoster();
  #changeListeners = new Set<ChangeListener>();
  #deviceId?: string;
  #accessToken?: string;
  #media?: MediaPublisher;
  #startingMedia = false;
  #listeners = new Set<EventHandler>();
  #stoppingMedia?: Promise<void>;
  #pending = new Map<string, PendingRequest>();
  #mid = 0;
  #latency = 0;
  #clockOffsetMs = 0;
  /** Estimated server time minus local time, in milliseconds. Zero until a heartbeat supplies a sample. */
  get clockOffsetMs(): number {
    return this.#clockOffsetMs;
  }
  #pingInFlight = false;
  #started = false;
  #closed = false;
  #abort = new AbortController();

  /** Create an unconnected client. Supply API access to create sessions or join as host. */
  constructor(options?: ClientOptions | (ClientOptions & ApiAccess));
  /** Preselect a guest invitation or host session for the lower-level `connect()` and `knock()` flow. */
  constructor(target: string | HostSession, options?: ClientOptions);
  constructor(
    target: string | HostSession | ClientOptions | (ClientOptions & ApiAccess) = {},
    options: ClientOptions = {},
  ) {
    if (typeof target === "string") this.#address = parseGuestUrl(target);
    else if ("apiToken" in target || "baseUrl" in target) {
      const access = target as ApiAccess;
      this.#access = { baseUrl: apiBase(access), apiToken: access.apiToken };
      if ("roomId" in target) this.#setHost(target as HostSession);
      else options = target as ClientOptions;
    } else options = target;
    this.#options = options;
    for (const value of [options.timeoutMs ?? 15_000, options.heartbeatMs ?? 10_000]) {
      if (!Number.isFinite(value) || value <= 0) throw new Error("Timeouts must be positive numbers");
    }
  }

  /** Selected session address. Throws before a target is chosen; a guest address contains a credential. */
  get address(): SessionAddress {
    if (!this.#address) throw new Error("Choose a session with joinAsHost(), joinAsGuest(), or joinAsAgent()");
    return this.#address;
  }

  /** Create a session using configured API access. Pass its `roomId` to `joinAsHost()`. */
  async createSession(title: string, options?: CreateSessionOptions) {
    return createSession(this.#apiAccess(), title, options);
  }

  /** Thin wrapper around {@link getSession} that returns only the guest invite URL. Prefer `getSession` directly. */
  async getGuestInviteUrl(shootId: string) {
    return getGuestInviteUrl(this.#apiAccess(), shootId);
  }

  /** Fetch the latest session links and settings for a shoot without connecting to Live. */
  async getSession(shootId: string) {
    return getSession(this.#apiAccess(), shootId);
  }

  /** Thin wrapper around {@link getSession} that returns only the host join URL. Prefer `getSession` directly. */
  async getHostJoinUrl(shootId: string) {
    return getHostJoinUrl(this.#apiAccess(), shootId);
  }

  #apiAccess(): ApiAccess {
    if (!this.#access) throw new Error("Configure the client with baseUrl and apiToken");
    return this.#access;
  }

  /** Join with configured API access and return a live room handle. Use the room ID, not the shoot ID. */
  async joinAsHost(roomId: string): Promise<Room> {
    this.#requireUnused();
    this.#setHost({ ...this.#apiAccess(), roomId });
    return this.#connectAndKnock();
  }

  /** Join using the full guest invitation. The room can still be in WaitingRoom when this resolves. */
  async joinAsGuest(inviteUrl: string): Promise<Room> {
    this.#requireUnused();
    this.#address = parseGuestUrl(inviteUrl);
    this.#hostToken = undefined;
    return this.#connectAndKnock();
  }

  /** Exchange a room-bound Agent invite and request Live admission. The room may still be in WaitingRoom. */
  async joinAsAgent({ baseUrl, roomId, agentJoinToken }: AgentSession): Promise<Room> {
    this.#requireUnused();
    if (typeof roomId !== "string" || !roomId.trim()) throw new Error("An Agent room ID is required");
    if (typeof agentJoinToken !== "string" || !agentJoinToken.trim())
      throw new Error("An Agent join token is required");

    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new Error("Invalid Agent base URL");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error("Invalid Agent base URL");

    this.#address = { baseUrl: url.href.replace(/\/+$/, ""), roomId };
    this.#hostToken = undefined;
    this.#agentJoinToken = agentJoinToken;
    return this.#connectAndKnock();
  }

  #setHost(target: HostSession): void {
    const { roomId, sessionId } = target;
    if (!roomId?.trim() || (sessionId !== undefined && !/^[1-9]\d*$/.test(sessionId)))
      throw new Error("Invalid host session");
    this.#address = {
      baseUrl: apiBase(target),
      roomId,
      ...(sessionId !== undefined && { sessionId }),
    };
    this.#hostToken = target.apiToken;
  }

  async #connectAndKnock(): Promise<Room> {
    const snapshot = await this.connect();
    try {
      if (!this.#agentJoinToken || snapshot.area !== "Live") await this.knock();
      return this.room!;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  #requireUnused(): void {
    if (this.#started) throw new Error("Client already started; create a new client to connect again");
    if (this.#closed) throw new Error("Client is closed");
  }

  /** Latest immutable snapshot; remains readable as last-known state after disconnect. */
  get roomState(): RoomState | undefined {
    return this.#roomState;
  }
  /** The same room handle returned by the join methods, available after the first join response. */
  get room(): Room | undefined {
    if (!this.#roomState) return undefined;
    return (this.#room ??= bindRoom(this, this.#participants, this.#onRoomEvent.bind(this)));
  }
  /** Device ID from the credential exchange, if supplied. Distinct from the participant ID. */
  get deviceId(): string | undefined {
    return this.#deviceId;
  }

  /** Listen for all wire and connection events, including events during join. Returns an unsubscribe function. */
  onEvent(listener: EventHandler): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Subscribe to immutable state changes. Register before connecting to observe the initial snapshot. */
  onStateChange<K extends keyof RoomChangeMap>(type: K, listener: RoomChangeHandler<K>): () => void {
    return this.#listenForChange((name, value) => {
      if (name === type) return listener(value as RoomChangeMap[K]);
    });
  }

  #onRoomEvent<K extends keyof RoomEventMap>(type: K, listener: (...args: RoomEventMap[K]) => void | Promise<void>) {
    return this.#listenForChange((name, _value, args) => {
      if (name === type) return listener(...(args as RoomEventMap[K]));
    });
  }

  #listenForChange(handler: ChangeListener): () => void {
    this.#changeListeners.add(handler);
    return () => {
      this.#changeListeners.delete(handler);
    };
  }

  /** Listen by wire or connection event name. Use `room.on()` for typed participant changes. */
  on<T extends string>(type: T, listener: EventHandler<T>): () => void {
    return this.onEvent((event) => {
      if (event.type === type) return listener(event as SessionEvent<T>);
    });
  }

  /** For commands with a correlated server response. */
  async command(cmd: string, args: JsonObject = {}): Promise<unknown> {
    this.#requireJoined();
    this.#validateCommand(cmd, args);
    this.#log("room.command.started");
    try {
      const result = await this.#request(cmd, args);
      this.#log("room.command.completed");
      return result;
    } catch (error) {
      this.#log("room.command.failed", "error");
      throw error;
    }
  }

  /** For commands whose outcome is delivered as events, not RPC replies. */
  sendCommand(cmd: string, args: JsonObject = {}): void {
    this.#requireJoined();
    this.#validateCommand(cmd, args);
    this.#send(cmd, args);
    this.#log("room.command.sent");
  }

  /** Request a room recording. Live reads only the first `onBehalfOf` ID. Listen on `room` for server refusals. */
  startRecording(options: { onBehalfOf?: string[] } = {}): void {
    this.sendCommand("record-start", options.onBehalfOf ? { "on-behalf-of": options.onBehalfOf } : {});
  }

  /** Request a room-wide stop. The optional ID reports which take the caller believes is active. */
  stopRecording(id?: string): void {
    this.sendCommand("record-stop", id ? { id } : {});
  }

  /** Joins Setup; knock() requests entry to Live. A client instance is single-use. */
  async connect(): Promise<RoomState> {
    this.#requireUnused();
    const address = this.address;
    this.#started = true;
    this.#setConnectionState("connecting");
    try {
      const roomsUrl = this.#options.roomsUrl ?? `${address.baseUrl}/api/rooms/v2/join-room`;
      const httpUrl = new URL(roomsUrl);
      if (!["http:", "https:"].includes(httpUrl.protocol) || httpUrl.username || httpUrl.password) {
        throw new Error("Rooms endpoint must use HTTP(S) without user credentials");
      }
      const url = new URL(this.#options.webSocketUrl ?? `${address.baseUrl}/api/live/ws`);
      if (!this.#options.webSocketUrl) url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("WebSocket endpoint must use WS(S) without user credentials");
      }
      const exchange = this.#agentJoinToken ? "agent.exchange" : this.#hostToken ? "host.exchange" : "guest.exchange";
      if (
        this.#hostToken &&
        (httpUrl.origin !== new URL(address.baseUrl).origin || url.origin.replace(/^ws/, "http") !== httpUrl.origin)
      )
        throw new Error("Host endpoints must use the API origin");
      this.#log(`${exchange}.started`);
      const joined = await this.#exchange(httpUrl.toString());
      this.#deviceId = joined.deviceId;
      this.#accessToken = joined.accessToken ?? this.#hostToken;
      this.#log(`${exchange}.completed`);
      if (this.#closed) throw new Error("Client is closed");
      this.#log("websocket.connecting");
      await this.#open(url.toString(), joined.credentials);
      return this.#roomState!;
    } catch (error) {
      this.#log("connection.failed", "error");
      this.#shutdown("connectionFailed");
      throw error;
    }
  }

  /** Request admission after `connect()`. Check the returned area: the server may place you in WaitingRoom. */
  async knock(): Promise<RoomState> {
    this.#requireJoined();
    // Live replies to knock with cmd=join; correlation is by rid, not command name.
    await this.#request("knock", {});
    this.#log("room.knocked");
    return this.#roomState!;
  }

  /** Announce local devices in Live. Omit the recipient ID to broadcast to eligible participants. */
  publishDeviceList(devices: DeviceList, recipientId?: string): void {
    const list = (["videoinput", "audioinput", "audiooutput", "videooutput"] as const).flatMap((kind) =>
      (devices[kind] ?? []).map(({ id, label }) => ({ id, label, kind })),
    );
    this.publish("device.devices.list", list, recipientId);
  }

  /** Report the complete local device selections in Live, optionally to a single participant. */
  publishDeviceState(state: DeviceState, recipientId?: string): void {
    this.publish("device.devices.state", state, recipientId);
  }

  /** Sends a participant event. The server does not acknowledge pub commands. */
  publish(type: string, data: unknown, recipientId?: string): void {
    this.#requireJoined();
    if (this.#snapshot?.area !== "Live") throw new Error("Participant must be in Live to publish");
    this.#send("pub", { type, data, ...(recipientId ? { cid: recipientId } : {}) });
    if (this.#roomState) this.#setRoomState(updateReport(this.#roomState, this.#roomState.selfId, type, data));
    this.#log("participant.event.sent");
  }

  /** Can be prepared in Setup before knock, or started after entering Live. */
  async startMedia(options: MediaOptions): Promise<void> {
    this.#requireJoined();
    if (this.#media || this.#startingMedia) throw new Error("Media is already started");
    if (!options.sourceScript.trim()) throw new Error("A browser media source script is required");
    this.#startingMedia = true;
    try {
      const { MediaPublisher } = await import("./media.js");
      const iceServers =
        options.iceServers ??
        (await this.#loadIceServers(options.iceUrl ?? `${this.address.baseUrl}/api/legacy-rooms/ice`));
      this.#requireJoined();
      const client = this;
      this.#media = new MediaPublisher(
        {
          address: this.address,
          get clockOffsetMs() {
            return client.clockOffsetMs;
          },
          get snapshot() {
            return client.#snapshot;
          },
          onEvent: this.onEvent.bind(this),
          publish: this.publish.bind(this),
        },
        iceServers,
        (operation, error) => this.#log(operation, error ? "error" : "info"),
        options,
      );
      await this.#media.start();
      this.#requireJoined();
    } catch {
      await this.#media?.stop().catch(() => this.#log("media.stop.failed", "error"));
      this.#media = undefined;
      this.#log("media.start.failed", "error");
      throw new Error("Unable to start media; check the source script, Playwright Chromium and the ICE endpoint");
    } finally {
      this.#startingMedia = false;
    }
  }

  /** Stop local media without disconnecting. Await this to finish recorder cleanup. */
  async stopMedia(): Promise<void> {
    if (!this.#media) {
      await this.#stoppingMedia;
      return;
    }
    const media = this.#media;
    this.#media = undefined;
    this.#stoppingMedia = media.stop();
    await this.#stoppingMedia;
  }

  /** Pass state to the running browser source. Rejects if media has not started. */
  async updateMedia(state: JsonObject): Promise<void> {
    this.#requireJoined();
    if (!this.#media) throw new Error("Media is not started");
    await this.#media.update(state);
  }

  /** Leave without closing the room for others. Use `await close()` to wait for media cleanup. */
  disconnect(): void {
    this.#leave(false);
  }

  /** Sends the Host's leave-and-close command, then disconnects. Live sends no RPC acknowledgement. */
  closeRoom(): void {
    this.#requireJoined();
    if (this.#snapshot?.self.r !== "Host") throw new Error("Only a Host can close the room");
    this.#leave(true);
  }

  #leave(closeRoom: boolean): void {
    if (this.#closed) return;
    try {
      if (this.#snapshot && this.#connection?.state === ConnectionState.Connected) {
        this.#send("leave", { close: closeRoom });
        this.#log(closeRoom ? "room.close.requested" : "room.left");
      }
    } finally {
      this.#shutdown(closeRoom ? "roomClosed" : "localLeave");
    }
  }

  /** Disconnects and waits for media resources to finish closing. */
  async close(): Promise<void> {
    this.disconnect();
    await this.#stoppingMedia;
  }

  async #exchange(endpoint: string): Promise<{ credentials: string; deviceId?: string; accessToken?: string }> {
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "studio-live-session-sdk/0.1",
          ...(this.#hostToken && { Authorization: `Bearer ${this.#hostToken}` }),
        },
        signal: AbortSignal.any([this.#abort.signal, AbortSignal.timeout(this.#options.timeoutMs ?? 15_000)]),
        body: JSON.stringify({
          roomId: this.address.roomId,
          joinToken: this.#agentJoinToken ?? this.address.guestToken,
          deviceId: this.#options.deviceId,
          device: {
            id: this.#options.deviceId,
            platform: { implementation: "live-session-sdk", platform: "Node.js" },
            screenSize: { w: 0, h: 0 },
            cameras: { defaultCamera: "", cameras: [] },
          },
        }),
      });
    } catch {
      throw new Error(
        `Rooms ${this.#hostToken ? "host" : "invitation"} exchange failed (network, redirect, cancellation, or timeout)`,
      );
    }
    if (!response.ok)
      throw new Error(`Rooms ${this.#hostToken ? "host" : "invitation"} exchange rejected (HTTP ${response.status})`);
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new Error("Rooms returned invalid JSON");
    }
    if (
      !object(data) ||
      !object(data.ws) ||
      typeof data.ws.token !== "string" ||
      !data.ws.token ||
      (data.deviceId != null && typeof data.deviceId !== "string")
    ) {
      throw new Error("Rooms returned invalid participant credentials");
    }
    if (this.#hostToken && (!object(data.session) || data.session.role !== "host"))
      throw new Error("Rooms did not authorize Host access");
    if (this.#agentJoinToken && (!object(data.session) || data.session.role !== "agent"))
      throw new Error("Rooms did not authorize Agent access");
    // ws.url may advertise a legacy signaling server; Photo Session App also uses a configured Live URL.
    return {
      credentials: data.ws.token,
      deviceId: data.deviceId as string | undefined,
      accessToken: object(data.session) && typeof data.session.token === "string" ? data.session.token : undefined,
    };
  }

  async #loadIceServers(endpoint: string): Promise<RTCIceServer[]> {
    const url = new URL(endpoint);
    if (this.#hostToken && url.origin !== new URL(this.address.baseUrl).origin)
      throw new Error("Host ICE endpoint must use the API origin");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Invalid ICE endpoint");
    }
    this.#log("media.ice.fetch.started");
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(this.#accessToken ? { Authorization: `Bearer ${this.#accessToken}` } : {}),
      },
      body: "{}",
      signal: AbortSignal.any([this.#abort.signal, AbortSignal.timeout(this.#options.timeoutMs ?? 15_000)]),
    });
    if (!response.ok) throw new Error("ICE endpoint rejected request");
    const data: unknown = await response.json();
    if (
      !object(data) ||
      !Array.isArray(data.iceServers) ||
      !data.iceServers.every(
        (server) =>
          object(server) &&
          (typeof server.urls === "string" ||
            (Array.isArray(server.urls) && server.urls.every((url) => typeof url === "string"))),
      )
    ) {
      throw new Error("ICE endpoint returned invalid servers");
    }
    this.#log("media.ice.fetch.completed");
    return data.iceServers as RTCIceServer[];
  }

  #open(url: string, credentials: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("WebSocket connection timed out"));
        this.#shutdown("connectionFailed");
      }, this.#options.timeoutMs ?? 15_000);
      const connection = new AlwaysConnected(
        () => {
          const socket = new WebSocket(url);
          const opening = setTimeout(() => connection.handleWebSocketError(socket), this.#options.timeoutMs ?? 15_000);
          socket.addEventListener("open", () => {
            clearTimeout(opening);
            clearTimeout(timer);
            connection.handleWebSocketOpen();
          });
          socket.addEventListener("message", (event) => this.#receive(event.data));
          socket.addEventListener("error", () => connection.handleWebSocketError(socket));
          socket.addEventListener("close", () => {
            clearTimeout(opening);
            connection.handleWebSocketClosed(socket);
          });
          return socket;
        },
        async () => {
          const socket = connection.websocket;
          try {
            await (this.#snapshot
              ? this.#request("resume", { sid: this.#snapshot.sid })
              : this.#request("join", {
                  room: this.address.roomId,
                  creds: credentials,
                  name: this.#options.name ?? "AI agent",
                }));
            return true;
          } catch (error) {
            if (connection.websocket !== socket || connection.state === ConnectionState.Reconnecting) return false;
            clearTimeout(timer);
            reject(error);
            this.#shutdown(this.#snapshot ? "resumeFailed" : "connectionFailed");
            return false;
          }
        },
        () => this.#heartbeat(),
        {
          heartbeatInterval: this.#options.heartbeatMs ?? 10_000,
          reconnectDelay: 2_000,
          connectionTimeout: this.#options.timeoutMs ?? 15_000,
        },
      );
      this.#connection = connection;
      connection.addEventListener("connectiontimeout", () => {
        if (this.#snapshot) return;
        reject(new Error("Live join response timed out"));
        this.#shutdown("connectionFailed");
      });
      connection.addEventListener("statechange", (event) => {
        const { state } = event as ConnectionStateChangeEvent;
        if (this.#closed) return;
        if (state === ConnectionState.Reconnecting) {
          this.#rejectPending();
          this.#setConnectionState("reconnecting");
          this.#log("websocket.reconnecting");
          this.#emit({ type: "reconnecting", data: {} });
        } else if (state === ConnectionState.Connected) {
          clearTimeout(timer);
          this.#setConnectionState("connected");
          this.#log("room.joined");
          this.#emit({ type: "joined", data: this.#snapshot });
          resolve();
        }
      });
      this.#abort.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("Live connection closed"));
        },
        { once: true },
      );
      connection.activate();
    });
  }

  #send(cmd: string, args: JsonObject): string {
    const socket = this.#connection?.websocket as WebSocket | null | undefined;
    if (socket?.readyState !== WebSocket.OPEN) throw new Error("WebSocket is not connected");
    const mid = String(++this.#mid);
    socket.send(JSON.stringify({ ...args, cmd, mid }));
    return mid;
  }

  #request(cmd: string, args: JsonObject): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const mid = String(this.#mid + 1);
      const timer = setTimeout(() => {
        this.#pending.delete(mid);
        reject(new Error(`Live ${cmd} response timed out`));
      }, this.#options.timeoutMs ?? 15_000);
      this.#pending.set(mid, { cmd, resolve, reject, timer });
      try {
        this.#send(cmd, args);
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(mid);
        reject(error);
      }
    });
  }

  #receive(raw: unknown): void {
    if (this.#closed) return;
    let message: unknown;
    try {
      message = JSON.parse(String(raw));
    } catch {
      this.#log("protocol.invalid-json", "error");
      this.#shutdown("protocolError");
      return;
    }
    if (!object(message)) {
      this.#log("protocol.invalid-message", "error");
      this.#shutdown("protocolError");
      return;
    }
    if (message.type === "resp") {
      const request = this.#pending.get(String(message.rid));
      if (request) {
        clearTimeout(request.timer);
        this.#pending.delete(String(message.rid));
        if (message.error != null) request.reject(new Error("Live command was rejected by the server"));
        else if (["join", "resume", "knock"].includes(request.cmd)) {
          try {
            this.#acceptSnapshot(message.data);
            request.resolve(this.#snapshot);
            if (request.cmd === "knock") this.#emit({ type: "joined", data: this.#snapshot });
          } catch (error) {
            request.reject(error instanceof Error ? error : new Error("Invalid room snapshot"));
            if (request.cmd === "knock") this.#shutdown("protocolError");
          }
        } else request.resolve(message.data);
      } else if (message.cmd === "join" || message.cmd === "resume") {
        try {
          this.#acceptSnapshot(message.data);
          this.#log("room.joined");
          this.#emit({ type: "joined", data: this.#snapshot });
        } catch {
          this.#log("protocol.invalid-admission", "error");
          this.#shutdown("protocolError");
        }
      } else if (
        (message.cmd === "record-start" || message.cmd === "record-stop") &&
        (message.error === "forbidden" || message.error === "no-active-recording")
      ) {
        this.#log("room.command.rejected", "error");
        this.#notifyChange("commandRejected", undefined, [{ command: message.cmd, error: message.error }]);
      }
      return;
    }
    const payload = object(message.event) ? message.event : message;
    if (typeof payload.type !== "string") return;
    const sender = message.p ?? payload.p;
    const event: SessionEvent = {
      type: payload.type,
      data: payload.data,
      ...(typeof sender === "string" ? { participantId: sender } : {}),
    };
    this.#updateSnapshot(event);
    if (this.#roomState) this.#setRoomState(updateRoom(this.#roomState, event));
    this.#emit(event);
    if (event.type === "room.closed") this.#shutdown("roomClosed");
    if (event.type === "duplicate-session") this.#shutdown("duplicateSession");
  }

  #acceptSnapshot(data: unknown): void {
    const snapshot = roomSnapshot(data);
    if (this.#hostToken && snapshot.self.r !== "Host") throw new Error("Live did not authorize Host access");
    if (this.#agentJoinToken) {
      if (snapshot.self.r !== "Agent") throw new Error("Live did not authorize Agent access");
      // Live session IDs start with the room ID, followed by a separator and a session UUID.
      if (!snapshot.sid.startsWith(`${this.address.roomId}|`))
        throw new Error("Live returned an Agent admission for a different room");
    }
    this.#snapshot = snapshot;
    this.#setRoomState(hydrateRoom(snapshot, this.#roomState));
  }

  #setRoomState(next: RoomState): void {
    const previous = this.#roomState;
    if (previous === next) return;

    const departed = this.#participants.update(next, this);
    this.#roomState = next;

    notifyRoomChanges(previous, next, (name, value) => {
      let args: RoomEventMap[keyof RoomEventMap];
      if ("selfId" in value) {
        args = [value];
      } else if ("participant" in value) {
        args = [this.#participants.getParticipantById(value.participant.id)!, value.kind];
      } else if (name === "participantLeft") {
        args = [departed.get(value.id)!];
      } else {
        args = [this.#participants.getParticipantById(value.id)!];
      }

      this.#notifyChange(name, value, args);
    });
  }

  #notifyChange(...change: Parameters<ChangeListener>): void {
    for (const listener of this.#changeListeners) {
      try {
        void Promise.resolve(listener(...change)).catch(() => this.#log("event.handler.failed", "error"));
      } catch {
        this.#log("event.handler.failed", "error");
      }
    }
  }

  #updateSnapshot(event: SessionEvent): void {
    const snapshot = this.#snapshot;
    if (!snapshot) return;
    if (event.type === "room.joined" && participant(event.data)) {
      const joined = event.data;
      snapshot.pts = [...(snapshot.pts ?? []).filter((p) => p.cid !== joined.cid), joined];
    } else if (event.type === "room.left" && object(event.data)) {
      const cid = event.data.cid;
      snapshot.pts = snapshot.pts?.filter((p) => p.cid !== cid);
    } else if (event.type === "room.session.updated" && object(event.data)) {
      snapshot.session = event.data;
    } else if (event.type === "recording.started" && object(event.data)) {
      snapshot.recording = event.data;
    } else if (event.type === "recording.stopped") {
      delete snapshot.recording;
    }
  }

  #heartbeat(): void {
    if (this.#closed || this.#pingInFlight) return;
    this.#pingInFlight = true;
    const socket = this.#connection?.websocket;
    const sentAt = Date.now();
    void this.#request("ping", { ts: sentAt, latency: this.#latency })
      .then((data) => {
        const received = Date.now();
        this.#latency = Math.round((received - sentAt) / 2);
        if (object(data) && typeof data.ts === "number") this.#clockOffsetMs = data.ts + this.#latency - received;
      })
      .catch(() => {
        if (
          this.#closed ||
          this.#connection?.websocket !== socket ||
          this.#connection?.state !== ConnectionState.Connected
        )
          return;
        this.#log("heartbeat.failed", "error");
        this.#connection.handleWebSocketHeartbeatTimeout();
      })
      .finally(() => {
        this.#pingInFlight = false;
      });
  }

  #requireJoined(): void {
    if (!this.#snapshot || this.#closed || this.#connection?.state !== ConnectionState.Connected) {
      throw new Error("Client is not joined");
    }
  }

  #validateCommand(cmd: string, args: JsonObject): void {
    if (!cmd.trim() || ["join", "resume", "knock", "leave", "pub", "ping"].includes(cmd.toLowerCase())) {
      throw new Error("Use the dedicated lifecycle or publish method for this command");
    }
    if ("cmd" in args || "mid" in args) throw new Error("Command arguments cannot override protocol fields");
  }

  #setConnectionState(state: RoomConnectionState, reason?: DisconnectReason): void {
    if (state === this.#connectionState) return;
    this.#connectionState = state;
    this.#notifyChange("connectionStateChanged", undefined, [state, reason]);
  }

  #shutdown(reason: DisconnectReason): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#setConnectionState("disconnected", reason);
    void this.stopMedia().catch(() => this.#log("media.stop.failed", "error"));
    this.#accessToken = undefined;
    this.#abort.abort();
    this.#rejectPending();
    this.#connection?.shutdown();
    this.#log("connection.closed");
    this.#emit({ type: "disconnected", data: {} });
  }

  #rejectPending(): void {
    for (const request of this.#pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("Live connection closed"));
    }
    this.#pending.clear();
  }

  #emit(event: SessionEvent): void {
    for (const listener of this.#listeners) {
      try {
        void Promise.resolve(listener(event)).catch(() => this.#log("event.handler.failed", "error"));
      } catch {
        this.#log("event.handler.failed", "error");
      }
    }
  }

  #log(operation: string, level: "info" | "error" = "info"): void {
    this.#options.logger?.({ level, operation });
  }
}
