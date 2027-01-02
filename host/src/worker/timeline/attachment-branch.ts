import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  ATTACHMENT_METADATA_TYPE, ATTACHMENT_MESSAGE_TYPE,
  attachmentMetadataSchema, attachmentMessageBindingSchema, type AttachmentMetadata,
} from "@pi-air/protocol/session";
import { MarkerSchemaV2, scanTargetAfterMarker, TIMELINE_MARKER_NAME } from "./marker.js";

type CustomEntry = Extract<SessionEntry, { type: "custom" }>;
type MetadataRecord = { ids: string[]; position: number; data?: AttachmentMetadata };
type BindingRecord = { entry: CustomEntry; position: number; metadataKey?: string };
type VerifiedBinding = { markerId: string; key: string; metadata: AttachmentMetadata };
type Claim = { record: BindingRecord; verified?: VerifiedBinding };

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** 读到的键只用于定位并拒绝异常记录；授权仍使用严格 schema 的解析结果。 */
function recordKey(value: Record<string, unknown>): string | undefined {
  const { sender_ref, client_request_id } = value;
  return typeof sender_ref === "string" && typeof client_request_id === "string"
    ? JSON.stringify([sender_ref, client_request_id]) : undefined;
}

function collectSidecars(branch: readonly SessionEntry[], hidden: Set<string>) {
  const metadata = new Map<string, MetadataRecord>();
  const bindings = new Map<string, BindingRecord[]>();
  for (const [position, entry] of branch.entries()) {
    if (entry.type !== "custom") continue;
    if (entry.customType === ATTACHMENT_METADATA_TYPE) {
      const key = recordKey(fields(entry.data));
      const parsed = attachmentMetadataSchema.safeParse(entry.data);
      if (!parsed.success) hidden.add(entry.id);
      if (key === undefined) continue;
      const previous = metadata.get(key);
      if (!previous) {
        metadata.set(key, { ids: [entry.id], position, data: parsed.data });
        continue;
      }
      previous.ids.push(entry.id);
      // 相同重试记录不会误伤；同键内容分歧时不能任选一份输出或开放原件。
      if (!parsed.success || JSON.stringify(previous.data) !== JSON.stringify(parsed.data)) delete previous.data;
    } else if (entry.customType === ATTACHMENT_MESSAGE_TYPE) {
      const data = fields(entry.data);
      if (typeof data.message_id !== "string") { hidden.add(entry.id); continue; }
      const record = { entry, position, metadataKey: recordKey(data) };
      const group = bindings.get(data.message_id);
      if (group) group.push(record);
      else bindings.set(data.message_id, [record]);
    }
  }
  return { metadata, bindings };
}

/** 只有正式绑定才可展示或用于原件读取；可定位但未经验证的消息用原生 ID 标记为不可用。 */
export function collectBranchAttachments(branch: readonly SessionEntry[], positions = new Map(branch.map((entry, index) => [entry.id, index]))) {
  const messages = new Map<string, AttachmentMetadata>();
  const unavailable = new Set<string>();
  const hidden = new Set<string>();
  const { metadata, bindings } = collectSidecars(branch, hidden);
  const orphanedKeys = new Set<string>();
  const verifiedKeys = new Set<string>();
  const claims = new Map<string, Claim[]>();
  for (const [messageId, records] of bindings) {
    const position = positions.get(messageId);
    const entry = position === undefined ? undefined : branch[position];
    const marker = entry?.type === "custom" && entry.customType === TIMELINE_MARKER_NAME
      ? MarkerSchemaV2.safeParse(entry.data).data : undefined;
    const scan = position !== undefined && entry?.type === "custom" && entry.customType === TIMELINE_MARKER_NAME
      ? scanTargetAfterMarker(branch, position, "user") : undefined;
    const target = scan?.status === "matched" ? scan.entry
      : entry?.type === "message" && entry.message.role === "user" ? entry : undefined;
    for (const record of records) {
      if (!target) {
        hidden.add(record.entry.id);
        if (record.metadataKey !== undefined) orphanedKeys.add(record.metadataKey);
        continue;
      }
      const sidecar = record.metadataKey === undefined ? undefined : metadata.get(record.metadataKey);
      const parsed = attachmentMessageBindingSchema.safeParse(record.entry.data);
      const verified = record.metadataKey !== undefined && parsed.success && marker?.kind === "user"
        && marker.sender_ref === parsed.data.sender_ref && position !== undefined && position < record.position
        && sidecar?.data && sidecar.position < record.position
        ? { markerId: messageId, key: record.metadataKey, metadata: sidecar.data } : undefined;
      const group = claims.get(target.id);
      if (group) group.push({ record, verified });
      else claims.set(target.id, [{ record, verified }]);
    }
  }
  for (const [nativeId, group] of claims) {
    const first = group[0]?.verified;
    if (first && group.every(({ verified }) => verified && verified.key === first.key && verified.markerId === first.markerId)) {
      messages.set(first.markerId, first.metadata);
      verifiedKeys.add(first.key);
      continue;
    }
    unavailable.add(nativeId);
    for (const { record } of group) {
      hidden.add(record.entry.id);
      if (record.metadataKey !== undefined) orphanedKeys.add(record.metadataKey);
    }
  }
  for (const [key, value] of metadata) {
    // 撤回会留下原生元信息与 binding 的父链；独立且合法的未绑定记录仍按原规则可见。
    if (!value.data || (orphanedKeys.has(key) && !verifiedKeys.has(key))) {
      for (const id of value.ids) hidden.add(id);
    }
  }
  return { messages, unavailable, hidden };
}
