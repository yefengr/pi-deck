import {
  ATTACHMENT_PREVIEW_MAX_BYTES, ATTACHMENT_PREVIEW_MAX_DIMENSION,
  attachmentPreviewSchema, type AttachmentPreview,
} from "@pi-deck/protocol/session";

export function attachmentBytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 8192) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  }
  return btoa(binary);
}

export async function encodeAttachmentPreview(source: CanvasImageSource, width: number, height: number, duration_ms?: number): Promise<AttachmentPreview | undefined> {
  if (!width || !height) return;
  const scale = Math.min(1, ATTACHMENT_PREVIEW_MAX_DIMENSION / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  if (!context) return;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.8, 0.6, 0.4, 0.2]) {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
    if (!blob || blob.type !== "image/jpeg" || blob.size > ATTACHMENT_PREVIEW_MAX_BYTES) continue;
    const result = attachmentPreviewSchema.safeParse({
      mime_type: "image/jpeg", data: attachmentBytesToBase64(new Uint8Array(await blob.arrayBuffer())),
      byte_length: blob.size, width: canvas.width, height: canvas.height, ...(duration_ms ? { duration_ms } : {}),
    });
    if (result.success) return result.data;
  }
}
