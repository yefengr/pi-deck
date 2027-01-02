import { FILE_PREVIEW_MAX_BYTES, FILE_MAX_IMAGE_PIXELS, type AttachmentPreview } from "@pi-air/protocol/session";
import { AttachmentUploadError, type PreparedAttachment } from "./attachment-upload-types";
import { encodeAttachmentPreview } from "./attachment-preview";
import { hashFile } from "./file-storage";
import { localVideoPoster } from "./video-preview";
export { attachmentBytesToBase64 } from "./attachment-preview";

// 所有客户端共享准备队列，限制摘要 Worker 与预览解码并发。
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

async function preparePreview(file: File): Promise<AttachmentPreview | undefined> {
  if (typeof document === "undefined") return;
  if (file.size > FILE_PREVIEW_MAX_BYTES || !file.type.startsWith("image/")) return localVideoPoster(file);
  if (typeof createImageBitmap !== "function") return;
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(file);
    if (bitmap.width * bitmap.height > FILE_MAX_IMAGE_PIXELS) return;
    return await encodeAttachmentPreview(bitmap, bitmap.width, bitmap.height);
  } catch {
    // 预览只是尽力生成的显示元信息；解码失败不影响原件摘要和上传。
  } finally {
    bitmap?.close();
  }
}
