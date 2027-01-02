import { canonicalBase64Bytes } from "@pi-air/protocol/outer";
import type { OwnerRoute, RouteToOwner } from "@pi-air/protocol/outer";
import { decodeUtf8, encodeBase64 } from "./encoding";
import { decodeServerFrameV2, encodeClientFrameV2 } from "./protocol-v2";
import type { ClientFrame, ServerFrame } from "./protocol-v2/frames";
import type { SendUpload, UploadHeader } from "./file-route";
import type { RelayClient } from "./relay-client";

export type EndpointRouteIdentity = { deviceId: string; endpointId: string; runtimeInstanceId: string };
export type PeerTrafficClass = "normal" | "bulk";
export interface PeerChannelOptions {
  relay: RelayClient;
  endpoint: EndpointRouteIdentity;
  channelId?: string;
  onFrame?: (frame: ServerFrame) => void;
  canSend?: (frame: ClientFrame | UploadHeader) => boolean;
  onMalformed?: (reason: string) => void;
}

function makeUuid(): string {
  if (!globalThis.crypto?.randomUUID) throw new Error("Web Crypto UUID source is unavailable");
  return globalThis.crypto.randomUUID();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEnvelope(bytes: Uint8Array): unknown {
  try { return JSON.parse(decodeUtf8(bytes)); } catch { return undefined; }
}

/** Strict Owner session route adapter. Every inbound route must be a session route for this endpoint. */
export class PeerChannel {
  private readonly channel: string;
  private readonly unsubscribe: () => void;
  private hasClosed = false;
  constructor(private readonly options: PeerChannelOptions) {
    this.channel = options.channelId ?? makeUuid();
    this.unsubscribe = options.relay.on("route", (route) => this.handleRoute(route));
  }
  get channelId(): string { return this.channel; }
  get endpoint(): EndpointRouteIdentity { return this.options.endpoint; }
  get closed(): boolean { return this.hasClosed; }
  send(frame: ClientFrame, trafficClass: PeerTrafficClass = "normal"): boolean {
    if (this.hasClosed || this.options.canSend?.(frame) === false) return false;
    try {
      const ct = encodeBase64(encodeClientFrameV2(frame), "standard");
      const route: OwnerRoute = {
        type: "route",
        purpose: "session",
        device_id: this.options.endpoint.deviceId,
        target: {
          kind: "session",
          endpoint_id: this.options.endpoint.endpointId,
          runtime_instance_id: this.options.endpoint.runtimeInstanceId,
        },
        route_id: makeUuid(),
        traffic_class: trafficClass,
        ct,
      };
      return this.options.relay.sendRoute(route);
    } catch (error) {
      this.options.onMalformed?.(error instanceof Error ? error.message : "Invalid client frame");
      return false;
    }
  }
  readonly sendUpload: SendUpload = (header, bytes, callbacks) => {
    const endpoint = this.endpoint;
    if (header.channel_id !== this.channel) return false;
    return this.options.relay.sendFile({
      route: { type: "route", op: "upload", purpose: "session", traffic_class: "bulk", device_id: endpoint.deviceId,
        route_id: makeUuid(), target: { kind: "session", endpoint_id: endpoint.endpointId, runtime_instance_id: endpoint.runtimeInstanceId } },
      header, bytes,
    }, callbacks, () => !this.hasClosed && this.options.canSend?.(header) !== false);
  };
  close(): void {
    if (this.hasClosed) return;
    this.hasClosed = true;
    this.unsubscribe();
  }
  private handleRoute(route: RouteToOwner): void {
    if (this.hasClosed) return;
    const endpoint = this.options.endpoint;
    if (route.purpose !== "session" || route.target.kind !== "session") return;
    if (route.device_id !== endpoint.deviceId) return;
    if (route.target.endpoint_id !== endpoint.endpointId || route.target.runtime_instance_id !== endpoint.runtimeInstanceId) return;
    if (route.target_owner_id !== this.options.relay.ownerId) return;
    const bytes = canonicalBase64Bytes(route.ct);
    if (bytes === null) return this.options.onMalformed?.("Route ct must be canonical standard Base64");
    const envelope = parseEnvelope(bytes);
    // 其他同 Owner channel 的 direct 帧不属于本连接；匹配本 channel 的帧仍必须严格解码。
    if (isRecord(envelope) && typeof envelope.target_channel_id === "string" && envelope.target_channel_id !== this.channel) return;
    let frame: ServerFrame;
    try { frame = decodeServerFrameV2(bytes); } catch (error) {
      this.options.onMalformed?.(error instanceof Error ? error.message : "Malformed Protocol v2 session route");
      return;
    }
    if ("target_channel_id" in frame && frame.target_channel_id !== this.channel) return;
    this.options.onFrame?.(frame);
  }
}
