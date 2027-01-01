import { FILE_PREVIEW_MAX_BYTES, isPublishedAudioMime, type FilePreview } from "@pi-air/protocol/session";
import { FILE_BLOCK_BYTES } from "@pi-air/protocol/outer";
import { hashFile, temporaryFile } from "./file-storage";
import { FileTransferError, type FileTransferOptions } from "./file-transfer-types";

export type Temporary = Awaited<ReturnType<typeof temporaryFile>>;
export type VerifiedTemporary = Awaited<ReturnType<Temporary["verify"]>>;

export function presentationMime(preview: FilePreview, mime: string, isPublication = false) {
  const media = preview.kind === "image" && /^image\/(png|jpeg|gif|webp)$/u.test(mime)
    || preview.kind === "video" && mime === "video/mp4"
    || preview.kind === "audio" && isPublication && isPublishedAudioMime(mime);
  return media ? mime : "application/octet-stream";
}

export function canPreview(preview: FilePreview, size: number, mime = "", isPublication = false) {
  if (preview.kind === "audio") return isPublication && isPublishedAudioMime(mime);
  return size <= FILE_PREVIEW_MAX_BYTES || preview.kind === "video";
}

export async function prepareTemporary(size: number, signal: AbortSignal) {
  try { return await temporaryFile(size, signal); }
  catch { throw new FileTransferError(signal.aborted ? "cancelled" : "no_space"); }
}

export async function copyCached(target: Temporary, blob: Blob, signal: AbortSignal) {
  for (let offset = 0; offset < blob.size; offset += FILE_BLOCK_BYTES) {
    signal.throwIfAborted();
    const bytes = await blob.slice(offset, offset + FILE_BLOCK_BYTES).arrayBuffer();
    signal.throwIfAborted();
    await target.write(offset, new Uint8Array(bytes));
  }
}

export async function verifyMemory(bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal, crypto?: FileTransferOptions["crypto"]) {
  const blob = new Blob([bytes]);
  // Node 控制器测试可注入异步摘要实现；页面始终用分片 Worker。
  const sha256 = crypto ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    value => value.toString(16).padStart(2, "0")).join("") : await hashFile(blob, signal);
  return { blob, sha256 };
}
