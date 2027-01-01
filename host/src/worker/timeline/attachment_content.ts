import { posix, win32 } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { MAX_TEXT_CHARS, MAX_ARRAY_ITEMS, type AttachmentMetadata, type ClientFrame, type JsonValue } from "@pi-air/protocol/session";
import { collectBranchAttachments } from "./attachment-branch.js";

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

const NATIVE_ATTACHMENT_PREFIX = '{"file_name":';

function hasNativeAttachmentText(text: string): boolean {
  if (!text.includes(NATIVE_ATTACHMENT_PREFIX)) return false;
  // 新旧原件都由 attachmentContent 按行写入；识别不依赖大小、数量或私有目录布局。
  return text.split("\n").some((line) => {
    const candidate = line.trimStart();
    if (!candidate.startsWith(NATIVE_ATTACHMENT_PREFIX)) return false;
    try {
      const { file_name, mime_type, byte_length, path } = JSON.parse(candidate);
      return typeof file_name === "string" && typeof mime_type === "string" && typeof byte_length === "number"
        && typeof path === "string" && (posix.isAbsolute(path) || win32.isAbsolute(path));
    } catch { return false; }
  });
}

export function hasNativeAttachmentContent(content: unknown): boolean {
  if (typeof content === "string") return hasNativeAttachmentText(content);
  return Array.isArray(content) && content.some((part) => part?.type === "text" && typeof part.text === "string" && hasNativeAttachmentText(part.text));
}

export function attachmentUnavailableBlocks(): { type: "text"; text: string }[] {
  return [{ type: "text", text: "[Attachment unavailable]" }];
}

export function attachmentRecords(manager: SessionManager): Map<string, AttachmentMetadata> {
  return collectBranchAttachments(manager.getBranch()).messages;
}
