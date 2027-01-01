import { FILE_PREVIEW_MAX_BYTES, filePreviewSchema, type AttachmentDescriptor, type FilePreview } from "@pi-air/protocol/session";
import { localMp4 } from "./video-preview";
import { attachmentFile, isAttachmentFile, type FileSource } from "./file-source";
import { publicationOriginalKey, readOriginal, writeOriginal, type OriginalFile, type OriginalScope } from "./original-cache";

// 线上 ID 不属于共同命名空间，不能靠前缀猜来源；附件还必须匹配正式摘要。
export function originalKey(source: FileSource): string {
  if (isAttachmentFile(source)) return JSON.stringify(["attachment", source.attachment_id, source.sha256, source.byte_length]);
  if ("reference" in source) {
    const { event_id, block_index, offset } = source.reference;
    return JSON.stringify(["reference", event_id, block_index, offset]);
  }
  return publicationOriginalKey(source.publication_id);
}

const saving = new Map<string, Promise<OriginalFile | undefined>>();
function savingKey(scope: OriginalScope, key: string) {
  return JSON.stringify([scope.deviceId, scope.pairedAt, scope.selfSenderRef, scope.endpointId, scope.sessionId, key]);
}

export async function loadOriginal(scope: OriginalScope, source: FileSource, version?: string) {
  const key = originalKey(source);
  // 等待同页刚成功的上传落库，但始终重新核对配对、完整摘要和清理结果。
  await saving.get(savingKey(scope, key));
  const current = await readOriginal(scope, key, version);
  if (!current || isAttachmentFile(source) && (current.sha256 !== source.sha256 || current.byte_length !== source.byte_length)) return;
  return current;
}

async function uploadPreview(file: File, mime: string): Promise<FilePreview> {
  if (await localMp4(file)) return { kind: "video" };
  if (/^(text\/|application\/(json|xml|javascript))/u.test(mime)) return { kind: "text" };
  if (!/^image\/(png|jpeg|gif|webp)$/u.test(mime)) return { kind: "none" };
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(file);
    return filePreviewSchema.parse({ kind: "image", width: bitmap.width, height: bitmap.height });
  } catch { return { kind: "none" }; }
  finally { bitmap?.close(); }
}

/** 仅从上传客户端已核对原 File 大小、摘要和正式 ID 的成功回执调用。保存不参与提交门禁。 */
export function rememberUpload(scope: OriginalScope, file: File, descriptor: AttachmentDescriptor): void {
  if (file.size > FILE_PREVIEW_MAX_BYTES || file.size !== descriptor.byte_length) return;
  const source = attachmentFile(descriptor);
  const key = originalKey(source);
  const id = savingKey(scope, key);
  const operation = uploadPreview(file, source.mime_type).then(async preview => {
    const original: OriginalFile = { blob: file.slice(), sha256: source.sha256, byte_length: source.byte_length,
      file_name: source.file_name, mime_type: preview.kind === "video" ? "video/mp4" : source.mime_type, preview };
    return writeOriginal(scope, key, original);
  }).catch(() => undefined);
  saving.set(id, operation);
  void operation.finally(() => { if (saving.get(id) === operation) saving.delete(id); });
}
