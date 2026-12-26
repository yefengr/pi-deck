import type { AttachmentPreview } from "@pi-deck/protocol/session";
import { AttachmentUploadError, type PreparedAttachment } from "./attachment-upload-types";
import { encodeAttachmentPreview } from "./attachment-preview";
import { localVideoPoster } from "./video-preview";
export { attachmentBytesToBase64 } from "./attachment-preview";

// 所有客户端共享准备队列，避免同时持有多个原件的完整 ArrayBuffer。
let preparationTail: Promise<unknown> = Promise.resolve();
export function prepareAttachmentFile(file: File): Promise<PreparedAttachment> {
  const preparation = preparationTail.then(async () => {
    try {
      const sha256 = await hashFile(file);
      const preview = await preparePreview(file);
      return preview ? { sha256, preview } : { sha256 };
    } catch {
      throw new AttachmentUploadError("prepare_failed");
    }
  });
  preparationTail = preparation.catch(() => undefined);
  return preparation;
}

async function hashFile(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function preparePreview(file: File): Promise<AttachmentPreview | undefined> {
  if (typeof document === "undefined") return;
  if (!file.type.startsWith("image/")) return localVideoPoster(file);
  if (typeof createImageBitmap !== "function") return;
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(file);
    return await encodeAttachmentPreview(bitmap, bitmap.width, bitmap.height);
  } catch {
    // 预览只是尽力生成的显示元信息；解码失败不影响原件摘要和上传。
  } finally {
    bitmap?.close();
  }
}
