import {
  ATTACHMENT_MESSAGE_TYPE,
  ATTACHMENT_METADATA_TYPE,
  attachmentMessageBindingSchema,
  attachmentMetadataSchema,
  type AttachmentMetadata,
  type TimelineEvent,
} from "../pi-deck/protocol-v2/schema";
import { cleanHistoryPreviewText } from "./history-preview";
import { attachmentMessageKey, attachmentRequestKey, projectAttachmentMetadata } from "./timeline-attachments";

export type FirstUserPreview = {
  firstUserPreview?: string;
  firstUserPreviewState: { throughSeq: number; settled: boolean };
};

function senderKey(sessionId: string, senderRef: string): string {
  return JSON.stringify([sessionId, senderRef]);
}

function attachmentDisplay(metadata: AttachmentMetadata): string {
  // Host 的附件展示块是原文与文件名按换行拼接，再按协议块预算切分。
  return [metadata.text, ...metadata.attachments.map((file) => file.file_name)].filter(Boolean).join("\n");
}

function unboundAttachmentDisplays(
  events: readonly TimelineEvent[],
  projection: ReturnType<typeof projectAttachmentMetadata>,
): Map<string, Set<string>> {
  const bound = new Set(projection.messages.values());
  const displays = new Map<string, Set<string>>();
  for (const event of events) {
    if (event.kind !== "custom" || typeof event.payload !== "object" || !event.payload || Array.isArray(event.payload)
      || event.payload.custom_type !== ATTACHMENT_METADATA_TYPE) continue;
    const parsed = attachmentMetadataSchema.safeParse(event.payload.data);
    if (!parsed.success) continue;
    const metadata = parsed.data;
    const request = projection.requests.get(attachmentRequestKey(event.session_id, metadata.sender_ref, metadata.client_request_id));
    if (request && bound.has(request)) continue;
    const key = senderKey(event.session_id, metadata.sender_ref);
    const matching = displays.get(key) ?? new Set<string>();
    matching.add(attachmentDisplay(metadata));
    displays.set(key, matching);
  }
  return displays;
}

function attachmentEvidenceEnd(events: readonly TimelineEvent[], sessionId: string, winnerSeq: number, used: ReadonlyMap<string, AttachmentMetadata>): number {
  if (used.size === 0) return winnerSeq;
  const requests = new Set([...used.values()].map((metadata) =>
    attachmentRequestKey(sessionId, metadata.sender_ref, metadata.client_request_id)));
  let end = winnerSeq;
  for (let index = winnerSeq; index < events.length; index += 1) {
    const event = events[index]!;
    if (event.kind !== "custom" || typeof event.payload !== "object" || !event.payload || Array.isArray(event.payload)) continue;
    if (event.payload.custom_type === ATTACHMENT_METADATA_TYPE) {
      const { success, data } = attachmentMetadataSchema.safeParse(event.payload.data);
      if (success && requests.has(attachmentRequestKey(event.session_id, data.sender_ref, data.client_request_id))) end = index + 1;
    } else if (event.payload.custom_type === ATTACHMENT_MESSAGE_TYPE) {
      const { success, data } = attachmentMessageBindingSchema.safeParse(event.payload.data);
      const metadata = success && used.get(attachmentMessageKey(event.session_id, data.message_id));
      if (metadata && metadata.sender_ref === data.sender_ref && metadata.client_request_id === data.client_request_id) end = index + 1;
    }
  }
  return end;
}

/** 输入为单一会话、按正式序号排序的缓存；缺口之后的用户消息不能充当首条。 */
export function deriveFirstUserPreview(events: readonly TimelineEvent[]): FirstUserPreview {
  const prefix: TimelineEvent[] = [];
  for (const event of events) {
    if (event.event_seq !== prefix.length + 1) break;
    prefix.push(event);
  }
  const attachmentProjection = projectAttachmentMetadata(prefix.map((event) => ({ kind: "event", event })));
  const unboundDisplays = unboundAttachmentDisplays(prefix, attachmentProjection);
  let earlierAttachmentPending = false;
  const usedAttachments = new Map<string, AttachmentMetadata>();
  for (const [index, event] of prefix.entries()) {
    if (event.kind !== "user") continue;
    const key = attachmentMessageKey(event.session_id, event.message_id);
    const metadata = attachmentProjection.messages.get(key);
    if (metadata) usedAttachments.set(key, metadata);
    const blocks = event.blocks.flatMap((block) => block.type === "text" ? [block.text] : []);
    if (!metadata && event.sender_ref && blocks.length === event.blocks.length
      && unboundDisplays.get(senderKey(event.session_id, event.sender_ref))?.has(blocks.join(""))) {
      earlierAttachmentPending = true;
      continue;
    }
    const preview = cleanHistoryPreviewText(metadata ? metadata.text : blocks.join("\n"));
    if (preview) {
      const throughSeq = earlierAttachmentPending ? prefix.length : attachmentEvidenceEnd(prefix, event.session_id, index + 1, usedAttachments);
      return { firstUserPreview: preview, firstUserPreviewState: { throughSeq, settled: !earlierAttachmentPending } };
    }
  }
  return { firstUserPreviewState: { throughSeq: prefix.length, settled: false } };
}
