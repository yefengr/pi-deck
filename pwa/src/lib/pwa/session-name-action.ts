import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from "@pi-air/protocol/session";
import { canonicalBase64Bytes, displayNameSchema, type RouteToOwner } from "@pi-air/protocol/outer";
import { sessionNameChangedFrameSchema, TOOL_DETAILS_CAPABILITY } from "@pi-air/protocol/session";
import { PeerChannel, type EndpointRouteIdentity } from "@/lib/pi-air/peer-channel";
import type { RelayClient } from "@/lib/pi-air/relay-client";
import type { ServerFrame } from "@/lib/pi-air/protocol-v2/frames";
import { decodeUtf8 } from "@/lib/pi-air/encoding";
import { OPERATION_CONFIRMATION_TIMEOUT_MS } from "./operation-feedback";

export type SessionNameTarget = EndpointRouteIdentity & { sessionId: string };
export type SessionNameScope = SessionNameTarget & { generation: number; controlRuntimeId: string };

export function normalizeSessionName(value: string): string | undefined {
  const result = displayNameSchema.safeParse(value.trim());
  return result.success ? result.data : undefined;
}

export function sessionNameEndpointKey({ deviceId, endpointId }: EndpointRouteIdentity): string {
  return JSON.stringify([deviceId, endpointId]);
}

export function matchesSessionNameScope(a: SessionNameScope, b: SessionNameScope): boolean {
  return a.generation === b.generation && a.controlRuntimeId === b.controlRuntimeId && a.deviceId === b.deviceId
    && a.endpointId === b.endpointId && a.runtimeInstanceId === b.runtimeInstanceId && a.sessionId === b.sessionId;
}

/** 非当前会话没有常驻 PeerChannel；只从成对且已核对的端点识别名称广播。 */
export function readSessionNameBroadcast(route: RouteToOwner, ownerId: string) {
  if (route.purpose !== "session" || route.target.kind !== "session" || route.target_owner_id !== ownerId) return null;
  const bytes = canonicalBase64Bytes(route.ct);
  if (!bytes) return null;
  try {
    const value: unknown = JSON.parse(decodeUtf8(bytes));
    if (typeof value !== "object" || value === null || !("type" in value) || value.type !== "session_name_changed") return null;
    const parsed = sessionNameChangedFrameSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

type RenameOptions = {
  relay: RelayClient;
  target: SessionNameTarget;
  name: string;
  channelId: string;
  nextId: () => string;
  authorize: () => boolean;
  onSend?: () => void;
  signal?: AbortSignal;
  timeoutMs?: number;
};

type NameResult = { name: string; leafId: string | null };

/** 临时握手只核对目标和叶节点，不接入对话、历史或队列；无论结果如何都不重发。 */
export async function requestSessionName({ relay, target, name, channelId, nextId, authorize, onSend, signal, timeoutMs = OPERATION_CONFIRMATION_TIMEOUT_MS }: RenameOptions): Promise<NameResult> {
  const requestedName = normalizeSessionName(name);
  const allowed = () => !signal?.aborted && relay.state === "open" && authorize();
  if (requestedName === undefined || !allowed()) throw new Error("Session rename is not available");
  return new Promise<NameResult>((resolve, reject) => {
    const helloId = nextId();
    let reply: { id: string; leafId: string | null } | null = null;
    let done = false;
    const finish = (result?: NameResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener("abort", abort);
      channel.close();
      if (result) resolve(result);
      else reject(new Error("Session rename was not confirmed"));
    };
    const abort = () => finish();
    const handleFrame = (frame: ServerFrame) => {
      if (done || !("target_channel_id" in frame) || frame.target_channel_id !== channel.channelId) return;
      if (!allowed()) { finish(); return; }
      if (frame.type === "session_ready" && reply === null && frame.in_reply_to === helloId) {
        if (frame.session_id !== target.sessionId || frame.tool_details !== TOOL_DETAILS_CAPABILITY) { finish(); return; }
        reply = { id: nextId(), leafId: frame.leaf_id };
        onSend?.();
        if (!channel.send({ protocol_version: WIRE_SESSION_VERSION, type: "session_name_set", id: reply.id, channel_id: channel.channelId,
          session_id: target.sessionId, leaf_id: reply.leafId, session_name: requestedName })) finish();
        return;
      }
      if (frame.type === "protocol_error" && frame.in_reply_to === (reply?.id ?? helloId)) { finish(); return; }
      if (!reply || (frame.type !== "action_ok" && frame.type !== "action_error") || frame.action !== "session_name_set" || frame.in_reply_to !== reply.id) return;
      if (frame.type === "action_error") { finish(); return; }
      if (frame.session_id !== target.sessionId) return;
      finish({ name: frame.session_name, leafId: reply.leafId });
    };
    const channel = new PeerChannel({ relay, endpoint: target, channelId, canSend: allowed, onFrame: handleFrame });
    const unsubscribe = relay.on("state", (state) => { if (state !== "open") finish(); });
    const timer = setTimeout(abort, timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    if (!channel.send({ protocol_version: WIRE_SESSION_VERSION, type: "session_hello", id: helloId, channel_id: channel.channelId, tool_details: TOOL_DETAILS_CAPABILITY })) finish();
  });
}
