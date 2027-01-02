import {
  ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_MESSAGE_BYTES,
  attachmentDescriptorSchema,
  type AttachmentDescriptor,
} from "@pi-air/protocol/session";
import type { SendUpload } from "../pi-air/file-route";
import type { ClientFrame, ServerFrame } from "../pi-air/protocol-v2/frames";
import type { TimelineScope } from "./timeline-runtime";
import type { SubmitOutcome } from "./message-submission";
import type { AttachmentCapability } from "./attachment-upload-types";
import { validateAttachmentFiles } from "./cold-attachment-draft";
import { watchDraftIdentityRemoval } from "./draft-storage";
import { sessionDraftKey } from "./session-draft-key";
import {
  attachmentDraftIds, createAttachmentBatch, discardAttachmentItem, discardIsolatedAttachments, forgetIsolatedAttachments,
  isolateAttachmentBatch, releaseAttachmentJobs, restorableAttachments, restoreIsolatedAttachments, reusableAttachment,
  settleAttachmentBatch, stopAttachmentBatch,
} from "./attachment-held";
import {
  ATTACHMENT_RECONNECT_MS, attachmentTargetKey, matchesAttachmentConnection, snapshotAttachmentDraft,
  type AttachmentComposerIssue, type AttachmentComposerSnapshot, type AttachmentImportReceipt,
  type AttachmentReadyMessage, type AttachmentSendContext, type AttachmentUploadPort, type IdleAttachmentDraft,
  type ConfigurationSendContext, type DraftEntry, type LocalAttachmentTarget, type TargetDraft,
} from "./attachment-composer-target";

export { attachmentTargetKey } from "./attachment-composer-target";
export type {
  AttachmentComposerIssue, AttachmentComposerSnapshot, AttachmentDraftItem, AttachmentImportReceipt,
  AttachmentReadyMessage, AttachmentSendContext, AttachmentUploadPort, IdleAttachmentDraft,
} from "./attachment-composer-target";
type ComposerOptions = {
  createClient(onCapability: (value: AttachmentCapability) => void): AttachmentUploadPort;
  onChange(): void;
  /** handled 表示所有权已交给普通消息生命周期，包含已接管后的发送失败。 */
  onReady(message: AttachmentReadyMessage): SubmitOutcome;
};

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code : "io_error";
}

/** File 草稿只在本页内按实际 Pi 会话保存；切换从不把原件转移到新目标。 */
export class AttachmentComposer {
  private readonly drafts = new Map<string, TargetDraft>();
  private readonly owners = new Map<string, { deviceId: string; senderRef: string }>();
  private unwatch?: () => void;
  private current: TargetDraft | null = null;
  private disposed = false;

  constructor(private readonly options: ComposerOptions) {}

  snapshot(): AttachmentComposerSnapshot { return snapshotAttachmentDraft(this.current); }

  snapshotFor(scope: TimelineScope): AttachmentComposerSnapshot | null {
    const draft = this.connectedDraft(scope);
    return draft ? snapshotAttachmentDraft(draft) : null;
  }

  boundScope(): TimelineScope | undefined {
    const scope = this.current?.connection?.scope;
    return scope && this.hasBoundWork(scope) ? scope : undefined;
  }

  isInterrupted(scope: TimelineScope): boolean {
    const draft = this.ownedDraft(scope);
    return !!draft?.interruption && matchesAttachmentConnection(draft.connection, scope);
  }

  hasBoundWork(scope: TimelineScope): boolean {
    const draft = this.ownedDraft(scope);
    return !!draft && matchesAttachmentConnection(draft.connection, scope) && (draft.batch ? !draft.batch.suspended : !!draft.imported);
  }

  /** 恢复编辑可能早于前台通道接管，按消息原目标检查新附件，不读取上一页的 current。 */
  hasOtherFiles(target: LocalAttachmentTarget, original: readonly string[]): boolean {
    const draft = this.drafts.get(this.localKey(target, this.owners.get(this.addressKey(target))?.senderRef));
    return !!draft && [...draft.items.keys()].some(id => !original.includes(id));
  }

  /** 切走的附件仍持有本页原件；只暴露关联身份，不泄露文件。 */
  draftScopes(): LocalAttachmentTarget[] {
    return [...this.drafts.values()].filter(draft => draft.items.size || draft.batch || draft.isolated?.size).map(draft => draft.address);
  }

  /** 仅提供全部目标草稿的当前 ID，供调用方清理孤儿预览。 */
  previewItemIds(): readonly string[] {
    return [...this.drafts.values()].flatMap(attachmentDraftIds);
  }

  private addressKey({ deviceId, endpointId, sessionId }: LocalAttachmentTarget): string {
    return sessionDraftKey(deviceId, endpointId, sessionId);
  }

  private localKey(address: LocalAttachmentTarget, owner?: string): string {
    return JSON.stringify([this.addressKey(address), owner ?? null]);
  }

  private draftFor(address: LocalAttachmentTarget): TargetDraft {
    this.unwatch ??= watchDraftIdentityRemoval((deviceId) => this.forgetIdentity(deviceId));
    const { deviceId, endpointId, sessionId } = address;
    const stable = this.addressKey(address);
    const knownOwner = this.owners.get(stable)?.senderRef;
    const senderRef = address.selfSenderRef ?? knownOwner;
    const key = this.localKey(address, senderRef);
    let draft = this.drafts.get(key);
    if (address.selfSenderRef) {
      this.owners.set(stable, { deviceId, senderRef: address.selfSenderRef });
      if (knownOwner && knownOwner !== address.selfSenderRef) {
        const previous = this.drafts.get(this.localKey(address, knownOwner));
        if (previous) {
          const isolated = isolateAttachmentBatch(previous);
          forgetIsolatedAttachments(previous);
          if (isolated) this.retireConnection(previous);
        }
      }
      if (!knownOwner && !draft) {
        // 首次握手前没有 sender_ref；未绑定的原件只可由本浏览器首次核对的 Owner 接管。
        const provisional = this.localKey(address);
        draft = this.drafts.get(provisional);
        if (draft) this.drafts.delete(provisional);
      }
    }
    draft ??= { items: new Map(), revision: 0, address, capability: { status: "unknown" } };
    draft.address = { deviceId, endpointId, sessionId, ...(senderRef ? { selfSenderRef: senderRef } : {}) };
    this.drafts.set(key, draft);
    return draft;
  }

  private lookupScopeDraft(scope: TimelineScope): TargetDraft | undefined {
    return this.drafts.get(this.localKey(scope, scope.selfSenderRef)) ??
      (this.owners.has(this.addressKey(scope)) ? undefined : this.drafts.get(this.localKey(scope)));
  }

  private connectedDraft(scope: TimelineScope): TargetDraft | undefined {
    const draft = this.drafts.get(this.localKey(scope, scope.selfSenderRef));
    if (!draft || !matchesAttachmentConnection(draft.connection, scope) || draft.connection.mode === "offline") return undefined;
    return draft;
  }

  private ownedDraft(scope: TimelineScope): TargetDraft | undefined {
    return this.owners.get(this.addressKey(scope))?.senderRef === scope.selfSenderRef
      ? this.drafts.get(this.localKey(scope, scope.selfSenderRef)) : undefined;
  }

  private notifyDraft(draft: TargetDraft): void {
    if (draft === this.current || draft.connection?.mode === "background") this.options.onChange();
  }

  private leaveCurrent(next: TargetDraft): void {
    const previous = this.current;
    if (!previous || previous === next || previous.connection?.mode === "background" || previous.interruption) return;
    if (previous.connection) previous.connection.mode = "offline";
    if (previous.batch?.configuration) isolateAttachmentBatch(previous)?.context.onUnsubmitted?.();
    // 已主动停止的失败件不再重置；回到相同租约仍可复用成功件。
    else if (!previous.batch?.suspended) stopAttachmentBatch(previous, true);
    previous.connection?.client.disconnect();
  }

  private retireConnection(draft: TargetDraft): void {
    const connection = draft.connection;
    if (!connection) return;
    this.endInterruption(draft);
    const held = isolateAttachmentBatch(draft);
    if (!held && !draft.batch?.configuration) stopAttachmentBatch(draft, true, draft.batch ? "send_failed" : undefined);
    if (draft.imported) {
      // 冷首发原稿仍归发起意图，不能把同一批导入件留作正式会话的下一条。
      for (const id of draft.imported.itemIds) draft.items.delete(id);
      draft.imported = undefined;
    }
    draft.connection = undefined;
    draft.capability = { status: "unknown" };
    draft.revision++;
    connection.client.dispose();
    held?.context.onUnsubmitted?.();
  }

  /** 明确选中停止的会话，不建立临时 Worker、通道或租约。 */
  selectLocal(target: LocalAttachmentTarget): void {
    if (this.disposed) return;
    const draft = this.draftFor(target);
    if (this.current === draft && (!draft.connection || draft.connection.mode === "background")) return;
    this.leaveCurrent(draft);
    if (draft.connection?.mode !== "background" && !draft.interruption) this.retireConnection(draft);
    this.current = draft;
    this.options.onChange();
  }

  /** 缺少原件只能显式补选或移除；不能把其余附件和文字当作完整意图发出。 */
  canSubmitLocal(): boolean {
    const draft = this.current;
    return !draft || [...draft.items.values()].every((item) => item.file || reusableAttachment(draft, item));
  }

  connect(scope: TimelineScope, send: (frame: ClientFrame) => boolean, sendUpload?: SendUpload): void {
    if (this.disposed) return;
    const draft = this.draftFor(scope);
    this.leaveCurrent(draft);
    this.current = draft;
    // 暂停的批次只能走已核对同步结果的专用入口。
    if (draft.connection?.mode === "offline" && draft.interruption && matchesAttachmentConnection(draft.connection, scope)) return;
    this.bindConnection(draft, scope, send, "foreground", sendUpload);
  }

  /** 已绑定的发送保留原通道，包括断线途中切走和已导入的首发。 */
  park(scope: TimelineScope): boolean {
    const draft = this.current;
    const connection = draft?.connection;
    if (!draft || !this.hasBoundWork(scope) || !matchesAttachmentConnection(connection, scope)) return false;
    if (connection.mode !== "offline") connection.mode = "background";
    this.current = null;
    this.options.onChange();
    return true;
  }

  /** 恢复成功后为原本地稿核对能力，既不选中该目标，也不替换其他已连接通道。 */
  connectBackground(scope: TimelineScope, send: (frame: ClientFrame) => boolean, sendUpload?: SendUpload, allowEmpty = false): void {
    if (this.disposed) return;
    const existing = this.lookupScopeDraft(scope) ?? (allowEmpty ? this.draftFor(scope) : undefined);
    if (!existing || !allowEmpty && !existing.items.size || existing.imported || existing.interruption) return;
    const connection = existing.connection;
    if (connection?.mode === "foreground" ||
        (connection?.mode === "background" && !matchesAttachmentConnection(connection, scope)) ||
        (connection?.mode === "offline" && existing.batch)) return;
    const draft = existing.address.selfSenderRef ? existing : this.draftFor(scope);
    this.bindConnection(draft, scope, send, "background", sendUpload);
  }

  private bindConnection(draft: TargetDraft, scope: TimelineScope, send: (frame: ClientFrame) => boolean,
    mode: "foreground" | "background", sendUpload?: SendUpload): void {
    const key = attachmentTargetKey(scope);
    let connection = draft.connection;
    const wasConnected = connection?.key === key && connection.mode === mode;
    // 暂停批次和后台批次都不能跨逻辑通道；换通道只能保留原件供显式处理。
    if (connection?.key !== key || ((connection.mode === "background" || draft.interruption || draft.batch?.configuration)
      && !matchesAttachmentConnection(connection, scope))) {
      this.retireConnection(draft);
      const client = this.options.createClient((capability) => {
        if (draft.connection?.client === client) this.capabilityChanged(draft, capability);
      });
      connection = { key, scope, client, mode };
      draft.connection = connection;
    }
    connection.scope = scope;
    connection.mode = mode;
    connection.client.connect(scope, send, sendUpload);
    if (!wasConnected) this.options.onChange();
  }

  disconnect(): void {
    const draft = this.current;
    if (draft?.connection?.mode === "foreground") this.suspend(draft);
  }

  private suspend(draft: TargetDraft): void {
    const connection = draft.connection!;
    connection.mode = "offline";
    const batch = draft.batch;
    if (batch ? !batch.committing && !batch.suspended && !batch.configuration?.waiting : draft.imported) {
      if (!draft.interruption) {
        const deadline = Date.now() + ATTACHMENT_RECONNECT_MS;
        const timer = setTimeout(() => this.expireInterruption(draft), ATTACHMENT_RECONNECT_MS);
        draft.interruption = { batch, receipt: draft.imported, deadline, timer };
      }
      draft.issue = "disconnected";
    } else if (!batch?.committing) isolateAttachmentBatch(draft)?.context.onUnsubmitted?.();
    connection.client.disconnect();
    this.options.onChange();
  }

  private endInterruption(draft: TargetDraft): void {
    clearTimeout(draft.interruption?.timer);
    draft.interruption = undefined;
  }

  private expireInterruption(draft: TargetDraft): void {
    const interruption = draft.interruption;
    this.endInterruption(draft);
    if (!interruption || draft.batch !== interruption.batch || draft.batch?.committing) return;
    if (!draft.batch) {
      if (interruption.receipt) this.rollbackImport(interruption.receipt);
      return;
    }
    if (draft.batch.configuration) isolateAttachmentBatch(draft)?.context.onUnsubmitted?.();
    else {
      // 保留原消息和文件供手动处理；先废弃异步回调，不允许自动发送。
      draft.batch.suspended = true;
      for (const item of draft.items.values()) {
        if (item.status === "complete") continue;
        item.revision++;
        if (item.uploadId) void draft.connection?.client.cancel(item.uploadId).catch(() => undefined);
        item.abort?.abort();
        item.status = "failed";
        item.errorCode = "timeout";
        if (item.file) item.uploadId = crypto.randomUUID();
      }
      draft.issue = "failed";
    }
    this.options.onChange();
  }

  /** 仅在本次握手/同步、原目标和发送门槛均已确认后调用；不接管别的会话。 */
  rebind(scope: TimelineScope, send: (frame: ClientFrame) => boolean, sendUpload: SendUpload | undefined,
    mode: "foreground" | "background"): boolean {
    const draft = this.ownedDraft(scope);
    if (!draft || draft.connection?.mode !== "offline" || !matchesAttachmentConnection(draft.connection, scope) ||
        !draft.interruption || draft.batch !== draft.interruption.batch || draft.imported !== draft.interruption.receipt) return false;
    if (Date.now() >= draft.interruption.deadline) { this.expireInterruption(draft); return false; }
    if (mode === "foreground") { this.leaveCurrent(draft); this.current = draft; }
    this.bindConnection(draft, scope, send, mode, sendUpload);
    return true;
  }

  /** 真正换支或会话替换，不允许旧租约、回调和导入凭证复活。 */
  invalidateTarget(target: LocalAttachmentTarget): void {
    const key = this.addressKey(target);
    for (const draft of this.drafts.values()) if (this.addressKey(draft.address) === key) {
      this.retireConnection(draft);
      forgetIsolatedAttachments(draft);
    }
    this.options.onChange();
  }

  receive(frame: ServerFrame): boolean {
    const connection = this.current?.connection;
    return connection?.mode === "foreground" && connection.client.receive(frame);
  }

  receiveBackground(scope: TimelineScope, frame: ServerFrame): boolean {
    const connection = this.connectedDraft(scope)?.connection;
    return connection?.mode === "background" && connection.client.receive(frame);
  }

  disconnectBackground(scope: TimelineScope, recover = false): void {
    const draft = this.ownedDraft(scope);
    if (!draft || !matchesAttachmentConnection(draft.connection, scope) || draft.connection.mode === "foreground") return;
    if (recover) { if (draft.connection.mode !== "offline") this.suspend(draft); return; }
    this.retireConnection(draft);
    this.options.onChange();
  }

  /** 预检必须早于 cancelIntent：已进入批次的原件不能转成空闲稿。 */
  captureIdleDraft(): IdleAttachmentDraft | "missing-files" | null {
    const draft = this.current;
    if (!draft?.connection || draft.batch) return null;
    if ([...draft.items.values()].some((item) => !item.file)) return "missing-files";
    return { target: draft.connection.key, revision: draft.revision };
  }

  revisionForScope(scope: TimelineScope): number {
    return this.lookupScopeDraft(scope)?.revision ?? 0;
  }

  /** 仅新建确认成功后显式调用；原件及预览 ID 搬移，上传租约与批次始终重建。 */
  handoffIdleDraft(captured: IdleAttachmentDraft, expectedTarget?: { scope: TimelineScope; revision?: number }): boolean {
    const source = [...this.drafts.values()].find((draft) => draft.connection?.key === captured.target);
    const target = this.current;
    const origin = source?.connection?.scope;
    const destination = target?.connection?.scope;
    if (!source || !target || !origin || !destination || source === target || source.batch || target.batch || target.items.size ||
        (expectedTarget && (target.connection?.key !== attachmentTargetKey(expectedTarget.scope) ||
          (expectedTarget.revision !== undefined && target.revision !== expectedTarget.revision))) ||
        source.revision !== captured.revision || origin.deviceId !== destination.deviceId || origin.endpointId !== destination.endpointId ||
        origin.runtimeInstanceId !== destination.runtimeInstanceId || origin.selfSenderRef !== destination.selfSenderRef ||
        [...source.items.values()].some((item) => !item.file)) return false;
    const items = [...source.items.values()].map((item): DraftEntry => ({
      id: item.id, file: item.file, fileName: item.fileName, byteLength: item.byteLength,
      status: "draft", receivedBytes: 0, revision: 0, uploadId: crypto.randomUUID(),
    }));
    stopAttachmentBatch(source, true);
    source.items.clear();
    source.revision++;
    for (const item of items) target.items.set(item.id, item);
    target.revision++;
    target.issue = undefined;
    this.options.onChange();
    return true;
  }

  addFiles(files: readonly File[]): AttachmentComposerIssue | null {
    const draft = this.current;
    if (!draft || draft.batch || draft.imported || (draft.connection && (draft.connection.mode !== "foreground" || draft.capability.status !== "supported"))) return "unsupported";
    const issue = validateAttachmentFiles(files, [...draft.items.values()]);
    if (issue) { draft.issue = issue; this.options.onChange(); return issue; }
    draft.revision++;
    for (const file of files) {
      const id = crypto.randomUUID();
      draft.items.set(id, { id, file, uploadId: crypto.randomUUID(), fileName: file.name, byteLength: file.size,
        status: "draft", receivedBytes: 0, revision: 0 });
    }
    draft.issue = undefined;
    this.options.onChange();
    return null;
  }

  /** 冷稿交接必须整批导入空目标，receipt 只拥有这次导入的条目。 */
  importEmptyDraft(files: readonly File[], target: string, uploadScope: string): AttachmentImportReceipt | null {
    return this.importDraft(this.current, files, target, uploadScope);
  }

  importEmptyDraftFor(scope: TimelineScope, files: readonly File[], uploadScope: string): AttachmentImportReceipt | null {
    return this.importDraft(this.connectedDraft(scope) ?? null, files, attachmentTargetKey(scope), uploadScope);
  }

  private importDraft(draft: TargetDraft | null, files: readonly File[], target: string, uploadScope: string): AttachmentImportReceipt | null {
    if (!draft || draft.connection?.key !== target || draft.connection.mode === "offline" || draft.items.size || draft.batch || draft.imported || !files.length ||
        draft.capability.status !== "supported" || draft.capability.uploadScope !== uploadScope || validateAttachmentFiles(files, [])) return null;
    draft.revision++;
    for (const file of files) {
      const id = crypto.randomUUID();
      draft.items.set(id, { id, file, uploadId: crypto.randomUUID(), fileName: file.name, byteLength: file.size,
        status: "draft", receivedBytes: 0, revision: 0 });
    }
    const receipt = { target, uploadScope, itemIds: [...draft.items.keys()], token: crypto.randomUUID() };
    draft.imported = receipt;
    this.notifyDraft(draft);
    return receipt;
  }

  ownsImport(receipt: AttachmentImportReceipt, scope?: TimelineScope): boolean {
    const draft = scope ? this.connectedDraft(scope) : this.current;
    return !!draft && draft.imported === receipt && draft.connection?.key === receipt.target && draft.connection.mode !== "offline" &&
      draft.capability.status === "supported" && draft.capability.uploadScope === receipt.uploadScope &&
      [...draft.items.keys()].every((id) => receipt.itemIds.includes(id));
  }

  /** 先停批次，再仅撤回 receipt 对应的条目；切页后也不会删另一目标的草稿。 */
  rollbackImport(receipt: AttachmentImportReceipt): boolean {
    const draft = [...this.drafts.values()].find((entry) => entry.imported === receipt);
    if (!draft || draft.imported !== receipt || draft.batch?.committing) return false;
    this.endInterruption(draft);
    stopAttachmentBatch(draft, true);
    for (const id of receipt.itemIds) draft.items.delete(id);
    draft.imported = undefined;
    draft.revision++;
    this.options.onChange();
    return true;
  }

  restoreAttachments(attachments: readonly AttachmentDescriptor[]): boolean {
    const draft = this.current;
    if (draft?.connection?.mode !== "foreground" || draft.batch || draft.imported || draft.capability.status !== "supported" || !draft.capability.uploadScope) return false;
    if (draft.items.size + attachments.length > ATTACHMENT_MAX_COUNT ||
        [...draft.items.values()].reduce((sum, item) => sum + item.byteLength, 0) +
        attachments.reduce((sum, item) => sum + item.byte_length, 0) > ATTACHMENT_MAX_MESSAGE_BYTES ||
        attachments.some((item) => !attachmentDescriptorSchema.safeParse(item).success)) return false;
    draft.revision++;
    for (const attachment of attachments) {
      if ([...draft.items.values()].some((item) => item.attachment?.attachment_id === attachment.attachment_id)) continue;
      const id = crypto.randomUUID();
      draft.items.set(id, { id, fileName: attachment.file_name, byteLength: attachment.byte_length,
        status: "draft", receivedBytes: attachment.byte_length, attachment, uploadScope: draft.capability.uploadScope, revision: 0 });
    }
    this.options.onChange();
    return true;
  }

  holdForConfiguration(scope: TimelineScope, text: string, context: ConfigurationSendContext): boolean {
    const draft = this.connectedDraft(scope);
    if (!draft || this.ownedDraft(scope) !== draft || draft.imported || draft.isolated?.has(context.clientRequestId) ||
        !createAttachmentBatch(draft, text, context, true)) return false;
    this.notifyDraft(draft);
    return true;
  }

  isolatedFiles(scope: TimelineScope, id: string) {
    const files = this.ownedDraft(scope)?.isolated?.get(id);
    return files && [...files.values()].map(({ id, fileName, byteLength }) => ({ id, fileName, byteLength }));
  }

  retryConfiguration(scope: TimelineScope, text: string, context: ConfigurationSendContext): boolean {
    const draft = this.connectedDraft(scope);
    const id = context.clientRequestId;
    if (!draft || draft !== this.current || draft !== this.ownedDraft(scope) || draft.capability.status !== "supported" ||
        !draft.capability.uploadScope || !restoreIsolatedAttachments(draft, id)) return false;
    // 原件只在隔离区和发送批次之间转移；建立批次前不通知编辑器。
    if (!createAttachmentBatch(draft, text, context, true)) {
      draft.isolated!.set(id, draft.items);
      draft.items = new Map();
      return false;
    }
    this.notifyDraft(draft);
    return true;
  }

  releaseConfiguration(scope: TimelineScope, id: string): "started" | "checking" | "failed" {
    const draft = this.connectedDraft(scope);
    const batch = draft?.batch;
    if (!draft || this.ownedDraft(scope) !== draft || batch?.id !== id || !batch.configuration?.waiting) return "failed";
    const { status, uploadScope } = draft.capability;
    if (status === "checking" || status === "unknown") return "checking";
    if (status !== "supported" || uploadScope !== batch.configuration.uploadScope || !draft.items.size ||
        [...draft.items.values()].some(item => !item.file && !reusableAttachment(draft, item))) return "failed";
    batch.configuration.waiting = false;
    this.startBatch(draft);
    return "started";
  }

  isolate(scope: TimelineScope, id: string): boolean {
    const draft = this.ownedDraft(scope);
    if (!draft || !matchesAttachmentConnection(draft.connection, scope) || !isolateAttachmentBatch(draft, id)) return false;
    this.endInterruption(draft);
    this.notifyDraft(draft);
    return true;
  }

  canRestoreIsolated(scope: TimelineScope, id: string): boolean {
    return !!restorableAttachments(this.ownedDraft(scope), id);
  }

  restoreIsolated(scope: TimelineScope, id: string): boolean {
    const draft = this.ownedDraft(scope);
    if (!draft || !restoreIsolatedAttachments(draft, id)) return false;
    this.options.onChange();
    return true;
  }

  discardIsolated(scope: TimelineScope, id: string): void {
    const draft = this.ownedDraft(scope);
    if (draft && discardIsolatedAttachments(draft, id)) this.options.onChange();
  }

  start(text: string, context: AttachmentSendContext): boolean {
    const draft = this.current;
    return draft?.connection?.mode === "foreground" && this.startDraft(draft, text, context);
  }

  startFor(scope: TimelineScope, text: string, context: AttachmentSendContext, itemIds: readonly string[]): boolean {
    const draft = this.connectedDraft(scope);
    if (!draft || draft.imported || draft.items.size !== itemIds.length || new Set(itemIds).size !== itemIds.length ||
        itemIds.some((id) => !draft.items.has(id))) return false;
    return this.startDraft(draft, text, context);
  }

  startImported(scope: TimelineScope, receipt: AttachmentImportReceipt, text: string, context: AttachmentSendContext): boolean {
    const draft = this.connectedDraft(scope);
    return !!draft && this.ownsImport(receipt, scope) && this.startDraft(draft, text, context);
  }

  private startDraft(draft: TargetDraft, text: string, context: AttachmentSendContext): boolean {
    if (!createAttachmentBatch(draft, text, context)) return false;
    this.startBatch(draft);
    return true;
  }

  private startBatch(draft: TargetDraft): void {
    const batch = draft.batch;
    for (const item of draft.items.values()) {
      if (draft.batch !== batch) break;
      if (reusableAttachment(draft, item)) item.status = "complete";
      else this.startItem(draft, item);
    }
    this.options.onChange();
    if (draft.batch === batch) this.maybeReady(draft);
  }

  remove(id: string): void {
    const draft = this.current;
    const item = draft?.items.get(id);
    if (!draft || !item || draft.imported && !draft.batch || draft.batch?.committing || draft.batch?.configuration?.waiting) return;
    draft.revision++;
    item.revision++;
    draft.items.delete(id);
    if (draft.batch?.suspended && !draft.items.size && !draft.batch.text.trim()) {
      draft.batch = undefined;
      draft.issue = undefined;
    }
    // 先移出发送集合再做远端清理，清理回执不能重新加入本次消息。
    discardAttachmentItem(draft, item);
    this.refreshIssue(draft);
    this.options.onChange();
    this.maybeReady(draft);
  }

  retry(id: string): void {
    const draft = this.current;
    const item = draft?.items.get(id);
    if (!draft?.batch || draft.interruption || draft.connection?.mode !== "foreground" || draft.capability.status !== "supported" || draft.batch.committing ||
        draft.batch.configuration?.waiting || !item || item.status !== "failed" || !(item.file || reusableAttachment(draft, item))) return;
    if (!item.attachment && ["integrity_mismatch", "cancelled", "aborted"].includes(item.errorCode ?? "")) {
      if (item.uploadId) void draft.connection.client.cancel(item.uploadId).catch(() => undefined);
      item.uploadId = crypto.randomUUID();
    }
    draft.batch.suspended = false;
    if (reusableAttachment(draft, item)) item.status = "complete";
    else this.startItem(draft, item);
    // 同租约仍只重试当前失败件；换代后随明确重试补齐原来已完成但租约失效的原件。
    for (const sibling of draft.items.values()) {
      if (sibling !== item && sibling.renewOnRetry && sibling.file) this.startItem(draft, sibling);
    }
    this.refreshIssue(draft);
    this.maybeReady(draft);
    this.options.onChange();
  }

  /** 主动取消不通知未提交；配置批次与下一份草稿隔离，普通发送留在原目标。 */
  cancelIntent(): void {
    if (!this.current || this.current.batch?.committing) return;
    this.endInterruption(this.current);
    const cancelled = isolateAttachmentBatch(this.current);
    if (cancelled) {
      discardIsolatedAttachments(this.current, cancelled.id);
      cancelled.context.onDiscard?.();
    } else stopAttachmentBatch(this.current);
    this.options.onChange();
  }

  private capabilityChanged(draft: TargetDraft, capability: AttachmentCapability): void {
    if (this.disposed) return;
    const previous = draft.capability;
    const configuration = draft.batch?.configuration;
    const leaseChanged = capability.status === "supported" && !!previous.uploadScope && previous.uploadScope !== capability.uploadScope;
    const held = configuration && (leaseChanged || capability.status === "unsupported" ||
      (capability.status === "unknown" && !configuration.waiting && !draft.interruption)) ? isolateAttachmentBatch(draft) : undefined;
    if (held || leaseChanged || capability.status === "supported" && !draft.batch && draft.interruption?.receipt) this.endInterruption(draft);
    else if (draft.interruption && capability.status === "unsupported") this.expireInterruption(draft);
    if (!configuration && leaseChanged) stopAttachmentBatch(draft, true, draft.batch ? "send_failed" : undefined);
    // checking/断线不清除最后租约，恢复后仍须与它比对。
    draft.capability = { ...capability, uploadScope: capability.uploadScope ?? (capability.status === "supported" ? undefined : previous.uploadScope) };
    if (capability.status === "unsupported") draft.issue = "unsupported";
    else if (capability.status === "supported") this.refreshIssue(draft);
    held?.context.onUnsubmitted?.();
    this.notifyDraft(draft);
    if (capability.status === "supported") this.maybeReady(draft);
  }

  private startItem(draft: TargetDraft, item: DraftEntry): void {
    const batch = draft.batch;
    const file = item.file;
    const connection = draft.connection;
    if (!batch || batch.configuration?.waiting || !file || !connection) return;
    const revision = ++item.revision;
    const abort = new AbortController();
    item.abort = abort;
    item.status = "preparing";
    item.errorCode = undefined;
    item.renewOnRetry = undefined;
    const current = () => {
      if (draft.interruption && Date.now() >= draft.interruption.deadline) this.expireInterruption(draft);
      return !this.disposed && draft.batch === batch && draft.items.get(item.id) === item && item.revision === revision;
    };
    item.uploadId ??= crypto.randomUUID();
    void connection.client.upload(file, item.uploadId, (progress) => {
      if (!current()) return;
      if (connection.mode !== "offline" && progress.receivedBytes > item.receivedBytes) this.endInterruption(draft);
      item.status = progress.status;
      item.receivedBytes = progress.receivedBytes;
      this.refreshIssue(draft);
      this.notifyDraft(draft);
    }, abort.signal).then((attachment) => {
      if (!current()) return;
      if (connection.mode !== "offline") this.endInterruption(draft);
      item.attachment = attachment;
      item.uploadScope = draft.capability.uploadScope;
      item.status = "complete";
      item.receivedBytes = attachment.byte_length;
      batch.context.onUploaded?.(connection.scope, file, attachment);
      this.refreshIssue(draft);
      this.notifyDraft(draft);
      this.maybeReady(draft);
    }, (error: unknown) => {
      if (!current()) return;
      const code = errorCode(error);
      if (batch.configuration && (code === "invalid_scope" || code === "disconnected" || code === "unsupported")) {
        // 旧租约被拒后，下次 connect 必须重新探测，而不是复用客户端的旧能力。
        if (code !== "unsupported") connection.client.disconnect();
        if (current()) this.capabilityChanged(draft, { status: code === "unsupported" ? "unsupported" : "unknown" });
        return;
      }
      item.status = "failed";
      item.errorCode = code;
      draft.issue = "failed";
      this.notifyDraft(draft);
    });
  }

  private maybeReady(draft: TargetDraft): void {
    const batch = draft.batch;
    const connection = draft.connection;
    if (draft.interruption && Date.now() >= draft.interruption.deadline) { this.expireInterruption(draft); return; }
    if (!batch || !connection || batch.suspended || batch.committing || batch.configuration?.waiting || connection.mode === "offline" ||
        draft.capability.status !== "supported" || !draft.capability.uploadScope) return;
    if ([...draft.items.values()].some((item) => item.status !== "complete")) return;
    if ([...draft.items.values()].some((item) => item.uploadScope !== draft.capability.uploadScope)) {
      if (batch.configuration) isolateAttachmentBatch(draft)?.context.onUnsubmitted?.();
      else stopAttachmentBatch(draft, true, "send_failed");
      this.options.onChange();
      return;
    }
    if (!batch.text.trim() && draft.items.size === 0) {
      batch.context.settleText?.();
      draft.batch = undefined;
      draft.imported = undefined;
      draft.issue = undefined;
      this.options.onChange();
      return;
    }
    this.endInterruption(draft);
    // 同步锁提交点：ready回调内的取消/连点不能改变已经交给timeline的集合。
    batch.committing = true;
    // 配置批次的同步 handoff 不向外暴露结果未定的中间状态。
    if (!batch.configuration) this.options.onChange();
    if (draft.batch !== batch || draft.connection !== connection) return;
    // 同步交接可能清理连接。先解绑已完成的上传任务，描述符仍随批次保留到有明确结果。
    if (batch.configuration) releaseAttachmentJobs(draft, connection.client);
    let accepted = false;
    try {
      accepted = this.options.onReady({ target: connection.key, clientRequestId: batch.id, text: batch.text,
        attachments: [...draft.items.values()].map((item) => item.attachment!), uploadScope: draft.capability.uploadScope, context: batch.context }) === "handled";
    } catch {
      accepted = false;
    }
    if (draft.batch !== batch) return;
    settleAttachmentBatch(draft, batch, connection.client, accepted);
    this.options.onChange();
  }

  private refreshIssue(draft: TargetDraft): void {
    if (draft.batch) draft.issue = !draft.connection || draft.connection.mode === "offline" ? "disconnected"
      : [...draft.items.values()].some((item) => item.status === "failed") ? "failed" : undefined;
    else if (draft.issue === "disconnected" || draft.issue === "unsupported") draft.issue = undefined;
  }

  private forgetIdentity(deviceId?: string): void {
    for (const [key, draft] of this.drafts) {
      if (deviceId !== undefined && draft.address.deviceId !== deviceId) continue;
      if (this.current === draft) this.current = null;
      // 撤销配对不能再通过旧批次的恢复回调写回正文。
      forgetIsolatedAttachments(draft);
      draft.batch = undefined;
      this.retireConnection(draft);
      this.drafts.delete(key);
    }
    for (const [key, owner] of this.owners) {
      if (deviceId === undefined || owner.deviceId === deviceId) this.owners.delete(key);
    }
    this.options.onChange();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unwatch?.();
    this.forgetIdentity();
  }
}
