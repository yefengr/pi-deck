import {
  attachmentDescriptorSchema, fileReferenceSchema, publishedFileDescriptorSchema,
  type AttachmentDescriptor, type FileReference, type PublishedFileDescriptor,
} from "@pi-deck/protocol/session";

/** 已发送附件的取回描述；缩略图不随任务保存，摘要用于校验取回的原件。 */
export type AttachmentFileDescriptor = Pick<AttachmentDescriptor, "attachment_id" | "file_name" | "mime_type" | "byte_length" | "sha256">;
export type FileSourceDescriptor = PublishedFileDescriptor | AttachmentFileDescriptor;
/** 链接打开前只有定位，不预测文件名、类型或大小。 */
export type FileReferenceSource = { reference: FileReference };
export type FileSource = FileSourceDescriptor | FileReferenceSource;
export type FileReaderSource = FileSourceDescriptor | (FileReferenceSource & Pick<PublishedFileDescriptor, "file_name" | "mime_type" | "byte_length">);
export type FileOpenOperation = { type: "file_open"; publication_id: string } | { type: "file_attachment_open"; attachment_id: string }
  | { type: "file_reference_open"; reference: FileReference };

export function isAttachmentFile(descriptor: FileSource): descriptor is AttachmentFileDescriptor {
  return "attachment_id" in descriptor;
}

export function fileKey(descriptor: FileSource): string {
  if ("reference" in descriptor) {
    const { event_id, block_index, offset } = descriptor.reference;
    return `reference:${JSON.stringify([event_id, block_index, offset])}`;
  }
  return isAttachmentFile(descriptor) ? `attachment:${descriptor.attachment_id}` : descriptor.publication_id;
}

export function attachmentFile(descriptor: AttachmentDescriptor): AttachmentFileDescriptor {
  const { attachment_id, file_name, mime_type, byte_length, sha256 } = descriptor;
  return { attachment_id, file_name, mime_type, byte_length, sha256 };
}

export function validFileSource(descriptor: FileSource): boolean {
  if ("reference" in descriptor) return fileReferenceSchema.safeParse(descriptor.reference).success;
  return isAttachmentFile(descriptor)
    ? attachmentDescriptorSchema.safeParse(descriptor).success
    : publishedFileDescriptorSchema.safeParse(descriptor).success;
}

export function fileOpenOperation(descriptor: FileSource): FileOpenOperation {
  if ("reference" in descriptor) return { type: "file_reference_open", reference: descriptor.reference };
  return isAttachmentFile(descriptor)
    ? { type: "file_attachment_open", attachment_id: descriptor.attachment_id }
    : { type: "file_open", publication_id: descriptor.publication_id };
}
