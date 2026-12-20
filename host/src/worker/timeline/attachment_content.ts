import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { MarkerSchemaV2, scanTargetAfterMarker, TIMELINE_MARKER_NAME } from "./marker.js";
import {
  ATTACHMENT_METADATA_TYPE, ATTACHMENT_MESSAGE_TYPE,
  attachmentMetadataSchema, attachmentMessageBindingSchema,
  MAX_TEXT_CHARS, MAX_ARRAY_ITEMS, type AttachmentMetadata,
} from "@pi-deck/protocol/session";
import type { ClientFrame, JsonValue, TimelineEvent } from "@pi-deck/protocol/session";

export function userContentBlocks(content: unknown): JsonValue[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [{ type: "text", text: "" }];
  return content.flatMap((part): JsonValue[] => {
    if (!part || typeof part !== "object") return [];
    const item = part as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
    if (item.type === "text" && typeof item.text === "string") return [{ type: "text", text: item.text }];
    if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
      return [{ type: "image", mime_type: item.mimeType, data: item.data, byte_length: Buffer.from(item.data, "base64").byteLength }];
    }
    return [];
  });
}

export function userMessageIdempotencyPayload(frame: Extract<ClientFrame, { type: "user_message" }>): unknown {
  return { text: frame.text, images: frame.images ?? [],
    attachment_ids: frame.attachment_ids ? [...frame.attachment_ids].sort() : [],
    streaming_behavior: frame.streaming_behavior ?? null };
}

export function attachmentDisplay(metadata: AttachmentMetadata): string {
  return [metadata.text, ...metadata.attachments.map((file) => file.file_name)].filter(Boolean).join("\n");
}

export function attachmentDisplayBlocks(metadata: AttachmentMetadata): { type: "text"; text: string }[] {
  const text = attachmentDisplay(metadata);
  const blocks: { type: "text"; text: string }[] = [];
  for (let offset = 0; offset < text.length; offset += MAX_TEXT_CHARS) {
    blocks.push({ type: "text", text: text.slice(offset, offset + MAX_TEXT_CHARS) });
  }
  if (blocks.length > MAX_ARRAY_ITEMS) throw new Error("attachment display exceeds block limit");
  return blocks;
}

/** 旧 queue shape 只有一段文字；原文优先，完整名称由 sidecar 提供。 */
export function attachmentQueueDisplay(metadata: AttachmentMetadata): string {
  return attachmentDisplay(metadata).slice(0, MAX_TEXT_CHARS);
}

export function attachmentContent(text: string, files: readonly { descriptor: AttachmentMetadata["attachments"][number]; path: string }[]): string {
  return [text, ...files.map(({ descriptor, path }) => JSON.stringify({
    file_name: descriptor.file_name, mime_type: descriptor.mime_type, byte_length: descriptor.byte_length, path,
  }))].filter(Boolean).join("\n");
}

/** 撤回会留下 user 之前的元信息、marker 和 binding。只隐藏失去正式消息的那一对，保留尚未绑定的独立记录。 */
export function collectBranchAttachments(branch: readonly SessionEntry[], positions = new Map(branch.map((entry, index) => [entry.id, index]))) {
  const metadata = new Map<string, { id: string; data: AttachmentMetadata }>();
  const messages = new Map<string, AttachmentMetadata>();
  const hidden = new Set<string>();
  for (const entry of branch) {
    if (entry.type !== "custom") continue;
    if (entry.customType === ATTACHMENT_METADATA_TYPE) {
      const parsed = attachmentMetadataSchema.safeParse(entry.data);
      if (parsed.success) metadata.set(recordKey(parsed.data), { id: entry.id, data: parsed.data });
    } else if (entry.customType === ATTACHMENT_MESSAGE_TYPE) {
      const parsed = attachmentMessageBindingSchema.safeParse(entry.data);
      if (!parsed.success) continue;
      const value = metadata.get(recordKey(parsed.data));
      if (!value) continue;
      const { message_id, sender_ref } = parsed.data;
      const index = positions.get(message_id);
      const marker = index === undefined ? undefined : branch[index];
      const data = marker?.type === "custom" && marker.customType === TIMELINE_MARKER_NAME
        ? MarkerSchemaV2.safeParse(marker.data).data : undefined;
      if (index === undefined || data?.kind !== "user" || data.sender_ref !== sender_ref || scanTargetAfterMarker(branch, index, "user").status !== "matched") {
        hidden.add(value.id);
        hidden.add(entry.id);
        continue;
      }
      if (!messages.has(message_id)) messages.set(message_id, value.data);
    }
  }
  return { messages, hidden };
}

export function attachmentRecords(manager: SessionManager): Map<string, AttachmentMetadata> {
  return collectBranchAttachments(manager.getBranch()).messages;
}

export function normalizeAttachmentEvents(events: TimelineEvent[], manager: SessionManager): TimelineEvent[] {
  const messages = attachmentRecords(manager);
  return events.map((event) => {
    if (event.kind !== "user") return event;
    const metadata = messages.get(event.message_id);
    if (!metadata || metadata.sender_ref !== event.sender_ref) return event;
    return { ...event, blocks: attachmentDisplayBlocks(metadata) };
  });
}

function recordKey(value: { sender_ref: string; client_request_id: string }): string {
  return JSON.stringify([value.sender_ref, value.client_request_id]);
}
