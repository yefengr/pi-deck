import {
  CONTROL_VERSION, decodeControlRequest, decodePairRequest, encodeControlEvent, encodeControlResponse, encodePairOk, matchesSessionResourceResponse,
  type ControlRequest, type ControlResponse, type SessionResourceEvent,
} from "@pi-air/protocol/control";
import type { FileCallbacks } from "@/lib/pi-air/file-route";
import { decodeFileFrame, encodeFileFrame, type FileFrame, canonicalBase64Bytes, parseOuter, type DeviceState, type OwnerRoute, type RouteToOwner } from "@pi-air/protocol/outer";
import { decodeClientFrameV2, encodeServerFrameV2, type ServerFrame } from "@pi-air/protocol/session";
import { publicKeyToRelayId } from "@/lib/pi-air/crypto";
import { encodeBase64 } from "@/lib/pi-air/encoding";
import type { RelayClientEventMap, RelayClientOptions } from "@/lib/pi-air/relay-client";
import type { ControlFrame, ControlOutbound, RelayClientState } from "@/lib/pi-air/types";
import { validateDefaultRelayUrl } from "@/lib/pwa/runtime-config";
import { ConversationReplies } from "./conversation-replies";
import { DEMO_COMPUTER, DEMO_CONTROL_ID, DEMO_DEVICE_ID, DEMO_ENDPOINT, DEMO_PROJECT, DEMO_SLOT } from "./demo-data";
import { replyWithLaunchCatalog } from "./launch-catalog-fixture";
import {
  COMPANION_CONTROL_ID, COMPANION_DEVICE_ID, COMPANION_ENDPOINT, COMPANION_LEAF_ID, COMPANION_PROJECT,
  COMPANION_SESSION_ID, COMPANION_SLOT, COMPANION_TIMELINE, getRecordingScenario, RECORDING_PAIR_CODE,
} from "./recording-scenario";
import { SessionReplies } from "./session-replies";

type Event = keyof RelayClientEventMap;
type TrafficCounts = { requests: Record<string, number>; responses: Record<string, number> };
const newTraffic = (): TrafficCounts => ({ requests: {}, responses: {} });
const audit = {
  relayUrls: [] as string[], control: newTraffic(), session: newTraffic(),
  sessionResource: { ...newTraffic(), events: {} as Record<string, number> }, errors: [] as string[],
};
let activeConversation: (() => void) | null = null;
let activeCompanionDisconnect: (() => void) | null = null;
let heldPinReply: { promise: Promise<void>; release: () => void } | null = null;

/** 仅让下一次置顶回包等待录屏操作，稳定覆盖菜单退场后仍未确认的画面。 */
export function holdNextRecordingPin(): void {
  if (heldPinReply) throw new Error("已有置顶回包正在等待释放");
  const gate = Promise.withResolvers<void>();
  heldPinReply = { promise: gate.promise, release: () => gate.resolve() };
}

export function releaseRecordingPin(): void {
  if (!heldPinReply) throw new Error("没有等待中的置顶回包");
  heldPinReply.release();
  heldPinReply = null;
}

export function disconnectRecordingCompanion(): void {
  if (!activeCompanionDisconnect) throw new Error("尚无录屏电脑可断开");
  activeCompanionDisconnect();
}

function count(counts: Record<string, number>, type: string): void { counts[type] = (counts[type] ?? 0) + 1; }

/** 未观测到的类型无键。control 记录外层，sessionResource 单独记录嵌套帧。 */
export function recordingSnapshot() {
  return structuredClone(audit);
}

export function advanceRecordingConversation(): void {
  if (!activeConversation) throw new Error("尚无录屏会话可释放下一段输出");
  activeConversation();
}

const primary = { deviceId: DEMO_DEVICE_ID, controlId: DEMO_CONTROL_ID, endpoint: DEMO_ENDPOINT, project: DEMO_PROJECT, slot: DEMO_SLOT };
const companion = { deviceId: COMPANION_DEVICE_ID, controlId: COMPANION_CONTROL_ID, endpoint: COMPANION_ENDPOINT, project: COMPANION_PROJECT, slot: COMPANION_SLOT };
type RecordingDevice = typeof primary | typeof companion;
type ResourceRequest = Extract<ControlRequest, { type: "session_resource" }>;
const controlHeader = (request: ControlRequest) => ({
  control_version: CONTROL_VERSION, in_reply_to: request.request_id, target_channel_id: request.channel_id,
});

function controlReply(request: ControlRequest, device: RecordingDevice, showSession: boolean, pins: ReadonlyMap<string, number>): ControlResponse | undefined {
  const header = { ...controlHeader(request), status: "ok" as const };
  if (request.type === "list_projects") return { ...header, type: "list_projects_result", result: { items: [device.project] } };
  if (request.type === "list_slots") {
    const pinnedAt = pins.get(device.deviceId);
    const slot = { ...device.slot, ...(pinnedAt === undefined ? {} : { pinned_at: pinnedAt }) };
    return { ...header, type: "list_slots_result", result: { items: showSession ? [slot] : [] } };
  }
  return replyWithLaunchCatalog(request, [device.project.project_id]);
}

/** 只替换 Relay I/O：真实应用控制通道及 PeerChannel 继续收发正式 wire payload。 */
export class MemoryRelayClient {
  readonly ownerId: string;
  private currentState: RelayClientState = "idle";
  private generation = 0;
  private readonly scenario = getRecordingScenario();
  private readonly replies = new SessionReplies();
  private readonly companionReplies = new SessionReplies({ sessionId: COMPANION_SESSION_ID, leafId: COMPANION_LEAF_ID, timeline: COMPANION_TIMELINE });
  private readonly pairAttempts = new Map<string, string>();
  private working = false;
  private readonly pins = new Map<string, number>();
  private readonly disconnected = new Set<string>();
  private pinClock = 0;
  private conversationRoute?: OwnerRoute;
  private readonly advanceFromRecording = () => this.advanceConversation();
  private readonly conversation = this.scenario === "03-conversation" ? new ConversationReplies({
    setWorking: (working) => {
      this.working = working;
      this.emitControl({ type: "endpoint_upserted", device_id: primary.deviceId, control_runtime_id: primary.controlId, endpoint: this.primaryEndpoint() });
    },
    publish: (frame) => {
      const route = this.conversationRoute;
      if (!route || this.state !== "open") return;
      try { this.emitSessionFrame(route, frame); } catch (error) { this.reportFixtureError(error); }
    },
  }) : null;
  private readonly listeners: { [K in Event]: Set<RelayClientEventMap[K]> } = {
    state: new Set(), authenticated: new Set(), route: new Set(), file: new Set(), fileInvalid: new Set(), control: new Set(), routeAck: new Set(), error: new Set(), close: new Set(),
  };

  constructor({ relayUrl, identity }: RelayClientOptions) {
    const { hostname } = new URL(validateDefaultRelayUrl(relayUrl));
    if (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "[::1]") throw new Error("Recording Relay must use loopback");
    this.ownerId = publicKeyToRelayId(identity.publicKey);
    audit.relayUrls.push(relayUrl);
  }

  get state(): RelayClientState { return this.currentState; }

  on<K extends Event>(event: K, listener: RelayClientEventMap[K]): () => void {
    this.listeners[event].add(listener);
    return () => { this.listeners[event].delete(listener); };
  }

  async connect(): Promise<void> {
    if (this.state === "open") return;
    this.setState("open");
    if (this.conversation) activeConversation = this.advanceFromRecording;
    activeCompanionDisconnect = () => {
      this.disconnected.add(companion.deviceId);
      this.companionReplies.close();
      this.emitControl({ type: "device_offline", device_id: companion.deviceId, control_runtime_id: companion.controlId });
    };
    this.emit("authenticated");
    this.emitControl({ type: "relay_info", version: "recording", relay_build: 0 });
  }

  close(): void {
    this.generation++;
    this.replies.close();
    this.companionReplies.close();
    this.conversation?.close();
    if (activeConversation === this.advanceFromRecording) activeConversation = null;
    this.conversationRoute = undefined;
    this.pairAttempts.clear();
    this.setState("closed");
  }

  subscribeDevices(deviceIds: string[]): boolean {
    return this.sendControl({ type: "subscribe_devices", device_ids: [...new Set(deviceIds)] });
  }

  sendControl(frame: ControlOutbound): boolean {
    if (this.state !== "open") return false;
    parseOuter("ownerToRelay", frame);
    count(audit.control.requests, frame.type);
    const generation = this.generation;
    queueMicrotask(() => {
      if (generation !== this.generation || this.state !== "open") return;
      if (frame.type === "resolve_pairing_code") this.resolvePairing(frame);
      else for (const deviceId of frame.device_ids) this.emitControl(this.deviceState(deviceId));
    });
    return true;
  }

  sendFile(input: FileFrame<"ownerToRelay">, callbacks: FileCallbacks, valid: () => boolean): boolean {
    const { route, header } = decodeFileFrame("ownerToRelay", encodeFileFrame("ownerToRelay", input));
    const device = this.findDevice(route.device_id);
    if (route.op !== "read" || header.type !== "read" || !device || route.target.control_runtime_id !== device.controlId
      || header.slot_id !== device.slot.slot_id || !valid()) return false;
    count(audit.sessionResource.requests, header.type);
    callbacks.sent();
    callbacks.admitted("accepted");
    void this.sessionReplies(device).readBlock(header).then(({ bytes, sha256 }) => {
      if (!valid() || callbacks.signal.aborted) return;
      const packet = encodeFileFrame("relayToOwner", {
        route: { ...route, op: "data", target_owner_id: this.ownerId, delivery_id: crypto.randomUUID(), route_id: crypto.randomUUID() },
        header: { type: "data", protocol_version: CONTROL_VERSION, target_channel_id: header.channel_id, in_reply_to: header.id,
          slot_id: header.slot_id, session_id: header.session_id, transfer_id: header.transfer_id, offset: header.offset, length: header.length, sha256 },
        bytes,
      });
      count(audit.sessionResource.responses, "data");
      this.emit("file", decodeFileFrame("relayToOwner", packet));
    }).catch(error => this.reportFixtureError(error));
    return true;
  }

  sendRoute(route: OwnerRoute): boolean {
    if (this.state !== "open") return false;
    const device = this.findDevice(route.device_id);
    if (!device || this.disconnected.has(route.device_id)) return false;
    parseOuter("ownerToRelay", route);
    const target = route.target;
    if (target.kind === "control") {
      if (target.control_runtime_id !== device.controlId) return false;
      if (route.purpose === "pairing") return this.replyPairing(route);
      if (route.purpose !== "control") return false;
      const request = decodeControlRequest(route.ct);
      count(audit.control.requests, request.type);
      if (request.type === "session_resource") {
        count(audit.sessionResource.requests, request.frame.type);
        this.admit(route, (isCurrent) => this.replyResource(route, device, request, isCurrent));
        return true;
      }
      if (request.type === "set_session_pin") {
        if (request.slot_id !== device.slot.slot_id || request.session_id !== device.slot.session_id) return false;
        const gate = heldPinReply;
        this.admit(route, async (isCurrent) => {
          await gate?.promise;
          if (!isCurrent()) return;
          if (request.pinned) this.pins.set(device.deviceId, ++this.pinClock);
          else this.pins.delete(device.deviceId);
          const pinnedAt = this.pins.get(device.deviceId);
          const response = { ...controlHeader(request), type: "set_session_pin_result", status: "ok",
            result: { slot_id: request.slot_id, session_id: request.session_id, ...(pinnedAt === undefined ? {} : { pinned_at: pinnedAt }) } } as const;
          this.emitRoute(route, encodeControlResponse(response), audit.control, response.type);
        });
        return true;
      }
      const response = controlReply(request, device, this.scenario !== "01-onboarding", this.pins);
      if (!response) return false;
      this.admit(route, () => this.emitRoute(route, encodeControlResponse(response), audit.control, response.type));
      return true;
    }
    if (route.purpose !== "session" || this.scenario === "01-onboarding" || target.endpoint_id !== device.endpoint.endpoint_id
      || target.runtime_instance_id !== device.endpoint.runtime_instance_id) return false;
    const bytes = canonicalBase64Bytes(route.ct);
    if (!bytes) return false;
    const request = decodeClientFrameV2(bytes);
    count(audit.session.requests, request.type);
    const replies = this.sessionReplies(device);
    if (this.conversation && request.type === "session_hello") this.conversationRoute = route;
    this.admit(route, async (isCurrent) => {
      const responses = await replies.reply(request);
      if (!isCurrent()) return;
      for (const response of responses) this.emitSessionFrame(route, response);
    });
    return true;
  }

  private sessionReplies(device: RecordingDevice): SessionReplies {
    return device === companion ? this.companionReplies : this.conversation ?? this.replies;
  }

  private async replyResource(route: OwnerRoute, device: RecordingDevice, request: ResourceRequest, isCurrent: () => boolean): Promise<void> {
    const header = { ...controlHeader(request), type: "session_resource_result" as const };
    const { slot_id, session_id } = request;
    if (this.scenario === "01-onboarding" || slot_id !== device.slot.slot_id || session_id !== device.slot.session_id) {
      const response = { ...header, status: "error", error: { code: "not_found" } } as const;
      this.emitRoute(route, encodeControlResponse(response), audit.control, response.type);
      return;
    }
    const { frame, events } = await this.sessionReplies(device).replyResource(request.frame);
    if (!isCurrent()) return;
    const response = { ...header, status: "ok", result: { slot_id, session_id, ...(frame && { frame }) } } as const;
    if (!matchesSessionResourceResponse(request, response)) throw new Error("Recording resource reply did not match its request");
    this.emitRoute(route, encodeControlResponse(response), audit.control, response.type);
    if (frame) count(audit.sessionResource.responses, frame.type);
    for (const frame of events ?? []) {
      if (!isCurrent()) return;
      const event: SessionResourceEvent = { type: "session_resource_event", control_version: CONTROL_VERSION, target_channel_id: request.channel_id, slot_id, session_id, frame };
      this.emitRoute(route, encodeControlEvent(event), audit.control, event.type);
      count(audit.sessionResource.events, frame.type);
    }
  }

  private advanceConversation(): void {
    if (!this.conversationRoute || !this.conversation || this.state !== "open") throw new Error("录屏会话尚未握手");
    this.conversation.advance();
  }

  private primaryEndpoint() {
    return { ...DEMO_ENDPOINT, metadata: { ...DEMO_ENDPOINT.metadata, working: this.working } };
  }

  private findDevice(id: string): RecordingDevice | undefined {
    if (id === primary.deviceId) return primary;
    if (this.scenario === "02-workspace" && id === companion.deviceId) return companion;
    return undefined;
  }

  private deviceState(device_id: string): DeviceState {
    const device = this.findDevice(device_id);
    if (!device || this.disconnected.has(device_id)) return { type: "device_state", device_id, online: false };
    return { type: "device_state", device_id, online: true, control_runtime_id: device.controlId,
      control_version: CONTROL_VERSION, session_version: 3, host_build: 0, endpoints: this.scenario === "01-onboarding" ? [] : [device === primary ? this.primaryEndpoint() : device.endpoint] };
  }

  private resolvePairing(frame: Extract<ControlOutbound, { type: "resolve_pairing_code" }>): void {
    if (this.scenario !== "01-onboarding" || frame.code !== RECORDING_PAIR_CODE) {
      this.emitControl({ type: "pairing_target", in_reply_to: frame.request_id, found: false });
      return;
    }
    const attempt = this.pairAttempts.get(frame.request_id) ?? crypto.randomUUID();
    this.pairAttempts.set(frame.request_id, attempt);
    this.emitControl({ type: "pairing_target", in_reply_to: frame.request_id, device_id: primary.deviceId,
      control_runtime_id: primary.controlId, pair_attempt_id: attempt, control_version: CONTROL_VERSION, session_version: 3 });
  }

  private replyPairing(route: OwnerRoute): boolean {
    if (this.scenario !== "01-onboarding" || route.device_id !== primary.deviceId) return false;
    const request = decodePairRequest(route.ct);
    count(audit.control.requests, request.type);
    if (!route.pair_attempt_id || request.code !== RECORDING_PAIR_CODE || this.pairAttempts.get(request.request_id) !== route.pair_attempt_id) return false;
    const reply = encodePairOk({ type: "pair_ok", control_version: CONTROL_VERSION, in_reply_to: request.request_id, device_id: primary.deviceId, hostname: DEMO_COMPUTER });
    this.admit(route, () => this.emitRoute(route, reply, audit.control, "pair_ok"));
    return true;
  }

  private admit(route: OwnerRoute, respond: (isCurrent: () => boolean) => void | Promise<void>): void {
    const generation = this.generation;
    const isCurrent = () => this.state === "open" && this.generation === generation;
    queueMicrotask(() => {
      if (!isCurrent()) return;
      const ack = { type: "route_ack", route_id: route.route_id, outcome: "accepted" } as const;
      parseOuter("relayToOwner", ack);
      this.emit("routeAck", ack);
      this.emit("control", ack);
      void Promise.resolve().then(() => isCurrent() && respond(isCurrent)).catch((error: unknown) => this.reportFixtureError(error, isCurrent()));
    });
  }

  private reportFixtureError(error: unknown, current = true): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    audit.errors.push(failure.message);
    if (current) this.emit("error", failure);
  }

  private emitSessionFrame(route: OwnerRoute, frame: ServerFrame): void {
    this.emitRoute(route, encodeBase64(encodeServerFrameV2(frame)), audit.session, frame.type);
  }

  private emitRoute(request: OwnerRoute, ct: string, counts: TrafficCounts, type: string): void {
    const route: RouteToOwner = { ...request, target_owner_id: this.ownerId, delivery_id: crypto.randomUUID(), ct };
    parseOuter("relayToOwner", route);
    count(counts.responses, type);
    this.emit("route", route);
  }

  private emitControl(frame: ControlFrame): void {
    parseOuter("relayToOwner", frame);
    count(audit.control.responses, frame.type);
    this.emit("control", frame);
  }

  private setState(state: RelayClientState): void {
    if (state === this.currentState) return;
    this.currentState = state;
    this.emit("state", state);
  }

  private emit<K extends Event>(event: K, ...args: Parameters<RelayClientEventMap[K]>): void {
    for (const listener of this.listeners[event]) (listener as (...values: Parameters<RelayClientEventMap[K]>) => void)(...args);
  }
}

export { MemoryRelayClient as RelayClient };
