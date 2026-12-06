import { ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES, ATTACHMENT_MAX_MESSAGE_BYTES, attachmentFileNameSchema } from "@pi-deck/protocol/session";
import type { AttachmentComposerIssue } from "./attachment-composer";

export function validateAttachmentFiles(files: readonly File[], existing: readonly { byteLength: number }[] = []): AttachmentComposerIssue | null {
  if (existing.length + files.length > ATTACHMENT_MAX_COUNT) return "too_many";
  if (files.some((file) => file.size > ATTACHMENT_MAX_FILE_BYTES)) return "too_large";
  if (existing.reduce((sum, item) => sum + item.byteLength, 0) + files.reduce((sum, file) => sum + file.size, 0) > ATTACHMENT_MAX_MESSAGE_BYTES) return "total_too_large";
  if (files.some((file) => !attachmentFileNameSchema.safeParse(file.name).success)) return "invalid_file";
  return null;
}

/** 冷稿不持有 Worker scope，也不声明上传能力；File 始终留到投递账本接管。 */
export class ColdAttachmentDraft {
  private entries: { id: string; file: File; previewUrl?: string }[] = [];
  private revision = 0;
  get version() { return this.revision; }
  getFiles(): readonly File[] { return this.entries.map((entry) => entry.file); }
  items() { return this.entries.map(({ id, file, previewUrl }) => ({ id, fileName: file.name, byteLength: file.size, previewUrl, status: "draft" as const })); }
  addFiles(files: readonly File[]): AttachmentComposerIssue | null {
    const issue = validateAttachmentFiles(files, this.items());
    if (issue || files.length === 0) return issue;
    this.entries.push(...files.map((file) => ({ id: crypto.randomUUID(), file,
      ...(file.type.startsWith("image/") ? { previewUrl: URL.createObjectURL(file) } : {}) })));
    this.revision++;
    return null;
  }
  remove(id: string) {
    if (!this.entries.some((entry) => entry.id === id)) return;
    for (const entry of this.entries) if (entry.id === id && entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
    this.entries = this.entries.filter((entry) => entry.id !== id);
    this.revision++;
  }
  clear() {
    for (const entry of this.entries) if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
    this.entries = []; this.revision++;
  }
}
