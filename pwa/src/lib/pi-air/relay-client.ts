import { FileRoutes, type FileCallbacks, type FileReply } from "./file-route";
import { decodeFilePayload, decodeFileRoute, rejectedFileReply, type FileFrame, LIMITS, PROTOCOL_VERSION } from "@pi-air/protocol/outer";
import type { OuterFrame, OwnerRoute, RouteToOwner } from "@pi-air/protocol/outer";
import { signChallenge, publicKeyToRelayId } from "./crypto";
import { decodeRelayFrame, encodeOwnerFrame } from "./protocol";
import { managedRelayWebSocketUrl, toWebSocketUrl, truncateUtf8 } from "./encoding";
import { isIncompatibleHost, lastDeviceProtocol, reduceDeviceDiscovery, type DiscoveredDevice } from "./device-discovery";
import type {
  ControlFrame,
  ControlOutbound,
  OwnerKeyPair,
  RelayClientState,
} from "./types";

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  binaryType?: BinaryType;
  readonly bufferedAmount?: number;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
}
export type WebSocketFactory = (url: string) => WebSocketLike;
export interface RelayClientOptions { relayUrl: string; identity: OwnerKeyPair; expectedRelayBuild?: number; webSocketFactory?: WebSocketFactory }
export interface RelayClientEventMap {
  state: (state: RelayClientState) => void;
  authenticated: () => void;
  route: (route: RouteToOwner) => void;
  file: (frame: FileReply) => void;
  fileInvalid: (value: { route: FileReply["route"]; in_reply_to: string }) => void;
  control: (frame: ControlFrame) => void;
  routeAck: (frame: RouteAck) => void;
  error: (error: Error) => void;
  close: (event: CloseEvent) => void;
}
type RouteAck = Extract<OuterFrame<"relayToOwner">, { type: "route_ack" }>;
type EventName = keyof RelayClientEventMap;
type EventCallback<K extends EventName> = RelayClientEventMap[K];
const OPEN = 1;
const APPLICATION_ERROR_CLOSE_CODE = 4002;
/** Socket establishment and Owner authentication share one bounded deadline. */
export const RELAY_CONNECTION_TIMEOUT_MS = 10_000;
/**
 * A route stays pending until its per-hop route_ack arrives. Per-hop admission
 * is not business completion, so an expired route is never resent here.
 */
export const ROUTE_ACK_TIMEOUT_MS = LIMITS.creditTimeoutMs;
const MAX_PENDING_ROUTE_ACKS = 256;

/** Browser-native authenticated Owner connection for device discovery and routes. */
export class RelayClient {
  private socket: WebSocketLike | null = null;
  private fileRoutes?: FileRoutes;
  private authenticated = false;
  private authenticationPhase: "challenge" | "signing" | "confirmation" = "challenge";
  private connectPromise: Promise<void> | null = null;
  private connectReject: ((reason?: unknown) => void) | null = null;
  private connectionGeneration = 0;
  private connectionTimer: ReturnType<typeof setTimeout> | null = null;
  private currentState: RelayClientState = "idle";
  private readonly pendingRouteAcks = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly discovered = new Map<string, ReadonlyMap<string, DiscoveredDevice>>();
  private readonly listeners: { [K in EventName]: Set<EventCallback<K>> } = {
    state: new Set(), authenticated: new Set(), route: new Set(), file: new Set(), fileInvalid: new Set(), control: new Set(), routeAck: new Set(), error: new Set(), close: new Set(),
  } as { [K in EventName]: Set<EventCallback<K>> };

  constructor(private readonly options: RelayClientOptions) {}
  get state(): RelayClientState { return this.currentState; }
  get ownerId(): string { return publicKeyToRelayId(this.options.identity.publicKey); }
  get pendingRouteCount(): number { return this.pendingRouteAcks.size; }
  on<K extends EventName>(event: K, callback: EventCallback<K>): () => void {
    this.listeners[event].add(callback);
    return () => this.listeners[event].delete(callback);
  }
  async connect(): Promise<void> {
    if (this.currentState === "open") return;
    if (this.connectPromise) return this.connectPromise;
    this.setState("connecting");
    const generation = ++this.connectionGeneration;
    const promise = new Promise<void>((resolve, reject) => {
      this.connectReject = reject;
      const factory = this.options.webSocketFactory ?? ((url: string) => new WebSocket(url));
      let socket: WebSocketLike;
      try {
        const { relayUrl, expectedRelayBuild } = this.options;
        socket = factory(expectedRelayBuild === undefined ? toWebSocketUrl(relayUrl) : managedRelayWebSocketUrl(relayUrl, expectedRelayBuild));
      } catch (error) { this.setState("closed"); reject(error); return; }
      socket.binaryType = "arraybuffer";
      this.socket = socket;
      this.fileRoutes = new FileRoutes(socket);
      this.authenticated = false;
      const isCurrent = () => this.socket === socket && this.connectionGeneration === generation;
      this.connectionTimer = setTimeout(() => {
        if (isCurrent()) this.failConnection(socket, new Error("Relay connection timed out"), reject);
      }, RELAY_CONNECTION_TIMEOUT_MS);
      socket.onopen = () => {
        if (!isCurrent()) return;
        this.setState("authenticating");
        try {
          socket.send(encodeOwnerFrame({
            type: "hello",
            protocol_version: PROTOCOL_VERSION,
            role: "owner",
            pubkey: this.ownerId,
          }));
        } catch (error) { this.failConnection(socket, error, reject); }
      };
      socket.onmessage = (event) => { if (isCurrent()) void this.handleMessage(socket, generation, event.data, resolve, reject); };
      socket.onerror = () => {
        if (!isCurrent()) return;
        this.failConnection(socket, new Error("Relay WebSocket error"), reject);
      };
      socket.onclose = (event) => {
        if (!isCurrent()) return;
        const wasAuthenticated = this.authenticated;
        const pendingReject = this.connectReject;
        this.clearSocketState(socket);
        this.connectionGeneration += 1;
        this.setState("closed");
        this.emit("close", event);
        if (!wasAuthenticated) pendingReject?.(new Error("Relay closed during authentication"));
      };
    });
    this.connectPromise = promise;
    try { await promise; } finally {
      if (this.connectPromise === promise) {
        this.connectPromise = null;
        this.connectReject = null;
      }
    }
  }
  /**
   * Sends one Owner route to the Relay. The returned flag means the frame left
   * this client; `routeAck` reports per-hop admission and never business success.
   */
  sendRoute(route: OwnerRoute): boolean {
    if (!this.socket || this.socket.readyState !== OPEN || !this.authenticated) return false;
    if (route.purpose !== "pairing" && this.blocksDevice(route.device_id)) return false;
    const leaked = route as { target_owner_id?: unknown; source_owner_id?: unknown; delivery_id?: unknown };
    if (leaked.target_owner_id !== undefined || leaked.source_owner_id !== undefined || leaked.delivery_id !== undefined) return false;
    let encoded: string;
    try { encoded = encodeOwnerFrame(route); } catch (error) { this.emitError(error); return false; }
    try { this.socket.send(encoded); } catch (error) { this.emitError(error); return false; }
    this.trackRouteAck(route.route_id);
    return true;
  }
  sendFile(frame: FileFrame<"ownerToRelay">, callbacks: FileCallbacks, valid: () => boolean): boolean {
    const socket = this.socket;
    if (!socket || !this.fileRoutes) return false;
    return this.fileRoutes.send(frame, callbacks, () => this.socket === socket && socket.readyState === OPEN &&
      this.authenticated && !this.blocksDevice(frame.route.device_id) && valid());
  }
  subscribeDevices(deviceIds: string[]): boolean {
    return this.sendControl({ type: "subscribe_devices", device_ids: [...new Set(deviceIds)] });
  }
  sendControl(frame: ControlOutbound): boolean {
    if (!this.socket || this.socket.readyState !== OPEN || !this.authenticated) return false;
    try { this.socket.send(encodeOwnerFrame(frame)); } catch (error) { this.emitError(error); return false; }
    if (frame.type === "subscribe_devices") {
      const deviceIds = new Set(frame.device_ids);
      for (const id of this.discovered.keys()) if (!deviceIds.has(id)) this.discovered.delete(id);
      for (const id of deviceIds) if (!this.discovered.has(id)) this.discovered.set(id, new Map());
    }
    return true;
  }
  close(code = 1000, reason = "client closing"): void {
    const socket = this.socket;
    const reject = this.connectReject;
    this.connectionGeneration += 1;
    this.clearSocketState(socket);
    this.connectReject = null;
    this.connectPromise = null;
    this.setState(socket ? "closing" : "closed");
    reject?.(new Error("Relay connection closed by client"));
    if (!socket) return;
    try { socket.close(code === 1002 ? APPLICATION_ERROR_CLOSE_CODE : code, truncateUtf8(reason, 123)); } catch (error) { this.emitError(error); } finally { this.setState("closed"); }
  }
  private async handleMessage(socket: WebSocketLike, generation: number, raw: unknown, resolve: () => void, reject: (reason?: unknown) => void): Promise<void> {
    const phase = this.authenticationPhase;
    if (this.socket !== socket || this.connectionGeneration !== generation) return;
    if (typeof raw !== "string") {
      if (!this.authenticated || !(raw instanceof ArrayBuffer)) return this.failConnection(socket, new Error("Unexpected binary frame"), reject);
      try {
        const envelope = decodeFileRoute("relayToOwner", new Uint8Array(raw));
        const { route } = envelope;
        try {
          if (route.target_owner_id !== this.ownerId || this.blocksDevice(route.device_id)) return;
          let frame: FileReply;
          try { frame = decodeFilePayload<"relayToOwner">(envelope); }
          catch (error) {
            const id = rejectedFileReply(envelope.header);
            if (id) this.emit("fileInvalid", { route, in_reply_to: id });
            throw error;
          }
          this.emit("file", frame);
        } finally {
          if (this.socket === socket && this.connectionGeneration === generation) this.sendCredit(route.delivery_id);
        }
      } catch (error) { this.emitError(error); }
      return;
    }
    const text = raw;
    if (!this.authenticated) {
      if (phase === "confirmation" && this.authenticationPhase === "confirmation") {
        let frame: OuterFrame<"relayToOwner">;
        try { frame = decodeRelayFrame(text); } catch { return this.failConnection(socket, new Error("Expected Relay registration confirmation"), reject); }
        if (frame.type !== "relay_info") return this.failConnection(socket, new Error("Expected Relay registration confirmation"), reject);
        if (!this.matchesRelayBuild(frame.relay_build)) return this.failConnection(socket, new Error("Unexpected Relay build"), reject);
        this.clearConnectionTimer();
        this.authenticated = true;
        this.setState("open");
        this.emit("authenticated");
        resolve();
        this.emit("control", frame);
        return;
      }
      if (phase !== "challenge" || this.authenticationPhase !== "challenge") return this.failConnection(socket, new Error("Unexpected Relay authentication message"), reject);
      let challenge: OuterFrame<"relayToOwner">;
      try { challenge = decodeRelayFrame(text); } catch { return this.failConnection(socket, new Error("Expected Relay challenge"), reject); }
      if (challenge.type !== "challenge") return this.failConnection(socket, new Error("Expected Relay challenge"), reject);
      this.authenticationPhase = "signing";
      try {
        const signature = await signChallenge(this.options.identity.privateKey, challenge.nonce);
        if (this.socket !== socket || this.connectionGeneration !== generation) return;
        socket.send(encodeOwnerFrame({ type: "auth", sig: signature }));
        if (this.socket !== socket || this.connectionGeneration !== generation) return;
        this.authenticationPhase = "confirmation";
      } catch (error) {
        if (this.socket === socket && this.connectionGeneration === generation) this.failConnection(socket, error, reject);
      }
      return;
    }
    let frame: OuterFrame<"relayToOwner">;
    try { frame = decodeRelayFrame(text); } catch (error) { return this.failConnection(socket, error, reject); }
    if (frame.type === "challenge") return this.failConnection(socket, new Error("Unexpected Relay challenge"), reject);
    if (frame.type === "relay_info" && !this.matchesRelayBuild(frame.relay_build)) return this.failConnection(socket, new Error("Unexpected Relay build"), reject);
    if (frame.type === "device_state" || frame.type === "device_offline") {
      const current = this.discovered.get(frame.device_id);
      if (current) {
        // 与 registry 共用代次判断，但传输层不需要复制业务端点。
        this.discovered.set(frame.device_id, reduceDeviceDiscovery(current, frame.type === "device_state" && frame.online ? { ...frame, endpoints: [] } : frame));
      }
    }
    if ((frame.type === "endpoint_upserted" || frame.type === "endpoint_removed") && this.blocksDevice(frame.device_id)) return;
    if (frame.type === "route") {
      // 忽略错配设备的业务帧也归还 credit；配对域另外校验预约发布的协议。
      try {
        if (frame.purpose === "pairing" || !this.blocksDevice(frame.device_id)) this.emit("route", frame);
      } catch (error) { this.emitError(error); } finally { this.sendCredit(frame.delivery_id); }
      return;
    }
    if (frame.type === "route_ack") {
      this.fileRoutes?.ack(frame);
      this.settleRouteAck(frame.route_id);
      this.emit("routeAck", frame);
    }
    this.emit("control", frame);
  }
  private matchesRelayBuild(build: number): boolean {
    return this.options.expectedRelayBuild === undefined || this.options.expectedRelayBuild === build;
  }
  private blocksDevice(id: string): boolean {
    const current = this.discovered.get(id);
    return current !== undefined && isIncompatibleHost(lastDeviceProtocol(current, id));
  }
  private sendCredit(deliveryId: string): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN || !this.authenticated) return;
    try { socket.send(encodeOwnerFrame({ type: "route_credit", delivery_id: deliveryId })); } catch (error) { this.emitError(error); }
  }
  private trackRouteAck(routeId: string): void {
    const existing = this.pendingRouteAcks.get(routeId);
    if (existing !== undefined) clearTimeout(existing);
    else if (this.pendingRouteAcks.size >= MAX_PENDING_ROUTE_ACKS) {
      const oldest = this.pendingRouteAcks.keys().next().value;
      if (oldest !== undefined) this.settleRouteAck(oldest);
    }
    const timer = setTimeout(() => {
      if (this.pendingRouteAcks.get(routeId) !== timer) return;
      this.pendingRouteAcks.delete(routeId);
    }, ROUTE_ACK_TIMEOUT_MS);
    this.pendingRouteAcks.set(routeId, timer);
  }
  private settleRouteAck(routeId: string): void {
    const timer = this.pendingRouteAcks.get(routeId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.pendingRouteAcks.delete(routeId);
  }
  private clearPendingRouteAcks(): void {
    for (const timer of this.pendingRouteAcks.values()) clearTimeout(timer);
    this.pendingRouteAcks.clear();
  }
  private emitError(value: unknown): void {
    const error = value instanceof Error ? value : new Error(String(value));
    try { this.emit("error", error); } catch { /* listener failures must not break transport cleanup */ }
  }
  private failConnection(socket: WebSocketLike, error: unknown, reject: (reason?: unknown) => void): void {
    if (this.socket !== socket) return;
    const normalized = error instanceof Error ? error : new Error(String(error));
    this.connectionGeneration += 1;
    this.clearSocketState(socket);
    this.setState("closed");
    this.emitError(normalized);
    reject(normalized);
    try { socket.close(APPLICATION_ERROR_CLOSE_CODE, truncateUtf8(normalized.message, 123)); } catch (closeError) { this.emitError(closeError); }
  }
  private clearSocketState(socket: WebSocketLike | null): void {
    if (socket !== null && this.socket !== socket) return;
    this.clearConnectionTimer();
    this.clearPendingRouteAcks();
    this.discovered.clear();
    this.authenticated = false;
    this.authenticationPhase = "challenge";
    this.socket = null;
    const files = this.fileRoutes;
    this.fileRoutes = undefined;
    files?.close();
  }
  private clearConnectionTimer(): void {
    if (this.connectionTimer !== null) clearTimeout(this.connectionTimer);
    this.connectionTimer = null;
  }
  private setState(state: RelayClientState): void { if (this.currentState !== state) { this.currentState = state; this.emit("state", state); } }
  private emit<K extends EventName>(event: K, ...args: Parameters<RelayClientEventMap[K]>): void { for (const callback of this.listeners[event]) (callback as (...values: Parameters<RelayClientEventMap[K]>) => void)(...args); }
}
