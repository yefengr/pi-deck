import type { AttachmentComposerIssue, AttachmentSendContext, AttachmentUploadPort, Batch, DraftEntry, TargetDraft } from "./attachment-composer-target";

export function reusableAttachment(draft: TargetDraft, item: DraftEntry): boolean {
  return !!draft.connection && draft.connection.mode !== "offline" && draft.capability.status === "supported" && !!item.attachment &&
    !!item.uploadScope && item.uploadScope === draft.capability.uploadScope;
}

export function createAttachmentBatch(draft: TargetDraft, text: string, context: AttachmentSendContext, waitForConfiguration = false): boolean {
  const { status, uploadScope } = draft.capability;
  if (draft.batch || status !== "supported" || !uploadScope || !draft.items.size ||
      [...draft.items.values()].some(item => !item.file && !reusableAttachment(draft, item))) return false;
  draft.revision++;
  draft.batch = { id: context.clientRequestId ?? crypto.randomUUID(), createdAt: Date.now(), text, context, committing: false,
    ...(waitForConfiguration ? { configuration: { uploadScope, waiting: true } } : {}) };
  draft.issue = undefined;
  return true;
}

export function attachmentDraftIds(draft: TargetDraft): string[] {
  return [...draft.items.keys(), ...[...(draft.isolated?.values() ?? [])].flatMap(items => [...items.keys()])];
}

export function discardAttachmentItem(draft: TargetDraft, item: DraftEntry): void {
  const client = draft.connection?.client;
  if (client && item.attachment && item.uploadScope) {
    const sharesDescriptor = (other: DraftEntry) => other !== item && other.uploadScope === item.uploadScope &&
      other.attachment?.attachment_id === item.attachment?.attachment_id;
    if (![...draft.items.values()].some(sharesDescriptor) &&
        ![...(draft.isolated?.values() ?? [])].some(items => [...items.values()].some(sharesDescriptor))) {
      void client.cancelAttachment(item.attachment.attachment_id, item.uploadScope).catch(() => undefined);
    }
    if (item.uploadId) client.release(item.uploadId);
  } else if (client && item.uploadId) void client.cancel(item.uploadId).catch(() => undefined);
  item.abort?.abort();
}

function resetItem(item: DraftEntry): void {
  item.revision++;
  item.status = "draft";
  item.errorCode = undefined;
  item.abort = undefined;
  item.uploadId = undefined;
  item.renewOnRetry = undefined;
  item.receivedBytes = item.attachment?.byte_length ?? 0;
}

/** 移交整份 Map，先断开旧批次，再停止未完成的上传。不把隔离算成用户编辑。 */
export function isolateAttachmentBatch(draft: TargetDraft, id?: string): Batch | undefined {
  const batch = draft.batch;
  if (!batch?.configuration || batch.committing || (id !== undefined && batch.id !== id)) return undefined;
  const items = draft.items;
  draft.batch = undefined;
  draft.items = new Map();
  draft.issue = undefined;
  (draft.isolated ??= new Map()).set(batch.id, items);
  for (const item of items.values()) {
    if (item.attachment) {
      // 保留描述符，上传客户端不再拥有此原件或负责取消已完成的任务。
      if (item.uploadId) draft.connection?.client.release(item.uploadId);
    } else if (!batch.configuration.waiting || item.abort) discardAttachmentItem(draft, item);
    resetItem(item);
  }
  return batch;
}

export function restorableAttachments(draft: TargetDraft | undefined, id: string): Map<string, DraftEntry> | undefined {
  if (!draft || draft.items.size || draft.batch || draft.imported) return undefined;
  const items = draft.isolated?.get(id);
  return items && [...items.values()].every(item => item.file || reusableAttachment(draft, item)) ? items : undefined;
}

export function restoreIsolatedAttachments(draft: TargetDraft, id: string): boolean {
  const items = restorableAttachments(draft, id);
  if (!items) return false;
  draft.isolated!.delete(id);
  for (const item of items.values()) {
    if (reusableAttachment(draft, item)) continue;
    // 只有本地原件才可脱离旧租约；重新发送时分配新的上传任务。
    item.attachment = undefined;
    item.uploadScope = undefined;
    item.receivedBytes = 0;
  }
  draft.items = items;
  draft.revision++;
  draft.issue = undefined;
  return true;
}

export function discardIsolatedAttachments(draft: TargetDraft, id: string): boolean {
  const items = draft.isolated?.get(id);
  if (!items) return false;
  draft.isolated!.delete(id);
  for (const item of items.values()) discardAttachmentItem(draft, item);
  return true;
}

export function forgetIsolatedAttachments(draft: TargetDraft): void {
  for (const id of draft.isolated?.keys() ?? []) discardIsolatedAttachments(draft, id);
}

export function releaseAttachmentJobs(draft: TargetDraft, client: AttachmentUploadPort): void {
  for (const item of draft.items.values()) {
    if (item.uploadId) client.release(item.uploadId);
    item.uploadId = undefined;
  }
}

export function settleAttachmentBatch(draft: TargetDraft, batch: Batch, client: AttachmentUploadPort, accepted: boolean): void {
  if (!accepted && batch.configuration) {
    batch.committing = false;
    isolateAttachmentBatch(draft)?.context.onUnsubmitted?.();
    return;
  }
  draft.batch = undefined;
  if (!accepted) {
    for (const item of draft.items.values()) item.status = "draft";
    draft.issue = "send_failed";
    restoreOrSuspendAttachmentBatch(draft, batch);
    return;
  }
  if (!batch.configuration) batch.context.settleText?.();
  releaseAttachmentJobs(draft, client);
  draft.items.clear();
  draft.imported = undefined;
  draft.issue = undefined;
  if (batch.configuration) batch.context.settleText?.();
}

/** 普通发送和 W36/W37 不经过隔离，仍在原目标中退稿或等待显式重试。 */
function restoreOrSuspendAttachmentBatch(draft: TargetDraft, batch?: Batch): void {
  if (!batch?.context.restoreText || batch.context.restoreText() || !draft.items.size) return;
  draft.batch = { ...batch, committing: false, suspended: true };
  for (const item of draft.items.values()) {
    item.status = "failed";
    item.errorCode = item.file || item.attachment ? "cancelled" : "invalid_scope";
  }
  draft.issue = "send_failed";
}

export function stopAttachmentBatch(draft: TargetDraft, invalidateAttachments = false, issue?: AttachmentComposerIssue): void {
  const batch = draft.batch;
  draft.batch = undefined;
  draft.issue = issue;
  for (const item of draft.items.values()) {
    item.revision++;
    // 取消发送不是放弃原件：已完成（含恢复）的描述符仍可在同租约重发。
    if (!invalidateAttachments && item.attachment) { item.status = "draft"; item.errorCode = undefined; continue; }
    if (batch && invalidateAttachments && item.attachment && item.file) item.renewOnRetry = true;
    discardAttachmentItem(draft, item);
    item.uploadId = item.file ? crypto.randomUUID() : undefined;
    item.attachment = undefined;
    item.uploadScope = undefined;
    item.receivedBytes = 0;
    item.status = item.file ? "draft" : "failed";
    item.errorCode = item.file ? undefined : "invalid_scope";
  }
  restoreOrSuspendAttachmentBatch(draft, batch);
}
