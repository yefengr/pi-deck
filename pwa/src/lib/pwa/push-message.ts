import { MAX_NOTIFICATION_PAYLOAD_BYTES, notificationPayloadSchema, type NotificationPayload } from "@pi-air/protocol/control";
import { AIR_PUSH_SCOPE, AIR_PUSH_SCRIPT, isAppPath } from "../../release/resource-paths";

export const PUSH_MESSAGE_VERSION = 1;
export const CLICK_PARAM = "air-push";
export const CLICK_TTL_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const validHandle = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
export const pushScope = (id: string): string => `${AIR_PUSH_SCOPE}${id}/`;
export const pushScript = (origin: string): string => `${origin}/${AIR_PUSH_SCRIPT}`;

export function scopeId(url: string, origin: string): string | null {
  if (!url.startsWith(`${origin}${AIR_PUSH_SCOPE}`) || !url.endsWith("/")) return null;
  const id = url.slice(origin.length + AIR_PUSH_SCOPE.length, -1);
  return validHandle(id) ? id : null;
}

export function isPushAppClient(url: string, origin: string): boolean {
  try {
    const candidate = new URL(url);
    return candidate.origin === origin && isAppPath(candidate.pathname);
  } catch { return false; }
}

export type PushTarget = Omit<NotificationPayload, "title" | "body">;
export function pushTarget({ v, device_id, project_id, slot_id, session_id, pairing_id, binding_id, result_id }: NotificationPayload): PushTarget {
  return { v, device_id, project_id, slot_id, session_id, pairing_id, binding_id, result_id };
}

export function genericPushCopy(locale = ""): { title: string; body: string } {
  return { title: "Pi Air", body: locale.toLowerCase().startsWith("zh") ? "有一条会话通知。" : "There is a session notification." };
}

export function targetPayload(value: unknown): NotificationPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 8
      || "title" in value || "body" in value) return null;
  const parsed = notificationPayloadSchema.safeParse({ ...value, ...genericPushCopy() });
  return parsed.success ? parsed.data : null;
}

export function parsePushPayload(bytes: ArrayBuffer): NotificationPayload | null {
  if (bytes.byteLength > MAX_NOTIFICATION_PAYLOAD_BYTES) return null;
  try {
    const parsed = notificationPayloadSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export function pushSignal(value: unknown, kind: string): value is { kind: string; v: number; scopeId?: unknown; handle?: unknown } {
  return !!value && typeof value === "object" && "kind" in value && value.kind === kind && "v" in value && value.v === PUSH_MESSAGE_VERSION;
}
