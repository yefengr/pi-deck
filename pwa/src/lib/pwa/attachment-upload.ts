import { WIRE_VERSIONS } from "@pi-air/protocol/outer";
import {
  ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_FILE_BYTES, PROTOCOL_VERSION,
  attachmentFileNameSchema, idSchema, imageMimeSchema,
  type AttachmentDescriptor, type ClientFrame, type ServerFrame,
} from "@pi-air/protocol/session";
import type { SendUpload } from "../pi-air/file-route";
import type { TimelineScope } from "./timeline-runtime";
import { prepareAttachmentFile } from "./attachment-upload-prepare";
import { AttachmentRequests } from "./attachment-upload-requests";
import { AttachmentWindowRecovery } from "./attachment-window-recovery";
import { AttachmentWindowRetry, uploadAttachmentWindow } from "./attachment-window";
import {
  AttachmentUploadError, sameAttachmentTarget,
  type AttachmentCapability, type AttachmentUploadClientOptions, type AttachmentUploadProgress,
  type PreparedAttachment, type SendAttachmentFrame, type UploadState,
} from "./attachment-upload-types";

export { AttachmentUploadError } from "./attachment-upload-types";
export type { AttachmentCapability, AttachmentUploadClientOptions, AttachmentUploadProgress } from "./attachment-upload-types";
export { prepareAttachmentFile } from "./attachment-upload-prepare";

type UploadTask = {
  id: string;
  file: File;
  mime: string;
  target: TimelineScope;
  uploadScope?: string;
  prepared?: PreparedAttachment;
  preparation?: Promise<PreparedAttachment>;
  descriptor?: AttachmentDescriptor;
  promise?: Promise<AttachmentDescriptor>;
  progress: (progress: AttachmentUploadProgress) => void;
  received: number;
  maxSentOffset: number;
  begun?: boolean;
  recovery?: AttachmentWindowRecovery;
  controller: AbortController;
  error?: AttachmentUploadError;
};
type CancelIntent = { id: string; target: TimelineScope; uploadScope?: string; cancellation?: Promise<void> };
type DiscardIntent = { id: string; target: TimelineScope; uploadScope: string; cancellation?: Promise<void> };
type UploadOperation = "attachment_begin" | "attachment_status_request" | "attachment_finish";
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const BLOCK_RESPONSE_TIMEOUT_MS = 5_000;

function disconnected(): AttachmentUploadError { return new AttachmentUploadError("disconnected", true); }

export class AttachmentUploadClient {
  private scope?: TimelineScope;
  private send?: SendAttachmentFrame;
  private sendUpload?: SendUpload;
  private connection = new AbortController();
  private capability: AttachmentCapability = { status: "unknown" };
  private readonly tasks = new Map<string, UploadTask>();
  private readonly cancellations = new Map<string, CancelIntent>();
  private readonly discards = new Map<string, DiscardIntent>();
  private readonly requests: AttachmentRequests;
  private readonly waiters = new Set<() => void>();
  private connectionVersion = 0;
  private disposed = false;

  constructor(private readonly options: AttachmentUploadClientOptions = {}) {
    this.requests = new AttachmentRequests(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      options.chunkTimeoutMs ?? BLOCK_RESPONSE_TIMEOUT_MS);
  }

  connect(scope: TimelineScope, send: SendAttachmentFrame, sendUpload?: SendUpload): void {
    if (this.disposed) return;
    const sameTarget = this.scope && sameAttachmentTarget(this.scope, scope);
    const sameConnection = sameTarget && this.send && this.scope?.channelId === scope.channelId;
    if (!sameTarget) {
      for (const task of this.tasks.values()) this.failScope(task);
      this.tasks.clear();
      // 新目标不具备清理旧目标的权限，只放弃本页的远端清理意图。
      this.cancellations.clear();
      this.discards.clear();
    }
    this.scope = { ...scope };
    this.send = send;
    this.sendUpload = sendUpload;
    if (sameConnection) return; // 普通 leaf 推进不打断上传。
    const version = ++this.connectionVersion;
    this.interruptConnection();
    this.connection = new AbortController();
    this.setCapability({ status: "checking" });
    if (version !== this.connectionVersion || this.disposed || !this.send) return;
    void this.queryCapability(version);
  }

  disconnect(): void {
    if (this.disposed) return;
    this.send = undefined;
    this.sendUpload = undefined;
    ++this.connectionVersion;
    this.interruptConnection();
    this.setCapability({ status: "unknown" });
    for (const task of this.tasks.values()) {
      if (task.promise && !task.error && !task.descriptor) this.report(task, "paused");
    }
  }

  receive(frame: ServerFrame): boolean {
    return !this.disposed && this.requests.receive(frame);
  }

  upload(file: File, uploadId: string, onProgress: (progress: AttachmentUploadProgress) => void,
    signal?: AbortSignal): Promise<AttachmentDescriptor> {
    if (this.disposed || !this.scope) return Promise.reject(new AttachmentUploadError("disconnected", true));
    if (!idSchema.safeParse(uploadId).success || !attachmentFileNameSchema.safeParse(file.name).success
      || !imageMimeSchema.safeParse(file.type || "application/octet-stream").success) {
      return Promise.reject(new AttachmentUploadError("invalid_upload"));
    }
    if (file.size > ATTACHMENT_MAX_FILE_BYTES) return Promise.reject(new AttachmentUploadError("too_large"));
    let task = this.tasks.get(uploadId);
    if (task && task.file !== file) return Promise.reject(new AttachmentUploadError("invalid_upload"));
    if (!task) {
      task = {
        id: uploadId, file, mime: file.type || "application/octet-stream", target: { ...this.scope },
        uploadScope: this.capability.status === "supported" ? this.capability.uploadScope : undefined,
        progress: onProgress, received: 0, maxSentOffset: 0, controller: new AbortController(),
      };
      this.tasks.set(uploadId, task);
    }
    task.progress = onProgress;
    if (task.error) return Promise.reject(task.error);
    const abort = () => { void this.cancel(uploadId); };
    if (signal?.aborted) {
      abort();
      return Promise.reject(new AttachmentUploadError("aborted"));
    }
    if (task.promise) return task.promise;
    signal?.addEventListener("abort", abort, { once: true });
    const activeTask = task;
    const recovery = new AttachmentWindowRecovery(task.controller.signal);
    activeTask.recovery = recovery;
    const promise = this.run(activeTask, recovery).finally(() => {
      signal?.removeEventListener("abort", abort);
      recovery.close();
      if (activeTask.promise === promise) {
        activeTask.promise = undefined;
        activeTask.recovery = undefined;
      }
    });
    activeTask.promise = promise;
    return promise;
  }

  cancel(uploadId: string): Promise<void> {
    const task = this.tasks.get(uploadId);
    if (!task || this.disposed) return Promise.resolve();
    if (task.error?.code === "invalid_scope") {
      this.tasks.delete(uploadId);
      return Promise.resolve();
    }
    const intent: CancelIntent = { id: task.id, target: task.target, uploadScope: task.uploadScope };
    this.cancellations.set(task.id, intent);
    this.tasks.delete(task.id);
    task.error = new AttachmentUploadError("aborted");
    task.controller.abort();
    this.wake();
    // 离线只保留轻量清理上下文；移除的原件与摘要不再由客户端索引持有。
    return this.flushCancel(intent);
  }

  cancelAttachment(attachmentId: string, uploadScope: string): Promise<void> {
    if (this.disposed || !this.scope || !idSchema.safeParse(attachmentId).success || !idSchema.safeParse(uploadScope).success ||
      (this.capability.status === "supported" && this.capability.uploadScope !== uploadScope)) return Promise.resolve();
    const existing = this.discards.get(attachmentId);
    if (existing) return existing.uploadScope === uploadScope ? this.flushDiscard(existing) : Promise.resolve();
    const intent: DiscardIntent = { id: attachmentId, target: { ...this.scope }, uploadScope };
    this.discards.set(attachmentId, intent);
    return this.flushDiscard(intent);
  }

  release(uploadId: string): void {
    const task = this.tasks.get(uploadId);
    this.cancellations.delete(uploadId);
    if (!task) return;
    task.error = new AttachmentUploadError("aborted");
    task.controller.abort();
    this.tasks.delete(uploadId);
    this.wake();
  }

  dispose(): void {
    if (this.disposed) return;
    // 仅当前可确认目标上的未释放文件可发 cancel；retain 的远端文件由服务端保护。
    for (const task of this.tasks.values()) void this.cancel(task.id);
    this.disposed = true;
    this.send = undefined;
    this.sendUpload = undefined;
    ++this.connectionVersion;
    this.interruptConnection();
    this.tasks.clear();
    this.cancellations.clear();
    this.discards.clear();
    this.wake();
  }

  private interruptConnection(): void {
    for (const task of this.tasks.values()) task.recovery?.interrupt();
    this.connection.abort(disconnected());
    this.requests.reset();
  }

  private async queryCapability(version: number): Promise<void> {
    const scope = this.scope;
    const send = this.send;
    if (!scope || !send) return;
    try {
      const response = await this.requests.request({
        protocol_version: PROTOCOL_VERSION, type: "attachment_capabilities_request", id: crypto.randomUUID(),
        channel_id: scope.channelId, session_id: scope.sessionId, leaf_id: scope.leafId,
      }, send);
      if (version !== this.connectionVersion || this.disposed) return;
      if (response.type !== "attachment_capabilities") return;
      for (const task of this.tasks.values()) {
        if (task.uploadScope && task.uploadScope !== response.upload_scope) {
          this.failScope(task);
          this.tasks.delete(task.id);
        }
      }
      this.setCapability({ status: "supported", uploadScope: response.upload_scope });
      if (version !== this.connectionVersion || this.disposed) return;
      for (const intent of this.discards.values()) {
        if (intent.uploadScope !== response.upload_scope) this.discards.delete(intent.id);
        else void this.flushDiscard(intent);
      }
      for (const intent of this.cancellations.values()) {
        if (intent.uploadScope && intent.uploadScope !== response.upload_scope) this.cancellations.delete(intent.id);
        else void this.flushCancel(intent);
      }
    } catch {
      if (version === this.connectionVersion && !this.disposed) this.setCapability({ status: "unsupported" });
    }
  }

  private setCapability(capability: AttachmentCapability): void {
    this.capability = capability;
    this.wake();
    this.options.onCapabilityChange?.({ ...capability });
  }

  private failScope(task: UploadTask): void {
    task.error = new AttachmentUploadError("invalid_scope");
    task.controller.abort();
    this.wake();
  }

  private assertActive(task: UploadTask): void {
    if (task.error) throw task.error;
    if (this.disposed) throw new AttachmentUploadError("aborted");
    if (!this.scope || !sameAttachmentTarget(task.target, this.scope)) throw new AttachmentUploadError("invalid_scope");
  }

  private report(task: UploadTask, status: AttachmentUploadProgress["status"]): void {
    if (task.error) return;
    task.progress({ status, receivedBytes: task.received });
  }

  private wake(): void {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }

  private wait(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise((resolve) => {
      const done = () => {
        this.waiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      this.waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private async ready(task: UploadTask, recovery: AttachmentWindowRecovery): Promise<void> {
    while (true) {
      this.assertActive(task);
      recovery.check();
      if (this.send && this.capability.status === "supported") {
        const uploadScope = this.capability.uploadScope;
        if (!uploadScope || (task.uploadScope && task.uploadScope !== uploadScope)) {
          throw new AttachmentUploadError("invalid_scope");
        }
        if (!this.sendUpload) throw new AttachmentUploadError("unsupported");
        task.uploadScope = uploadScope;
        return;
      }
      if (this.send && this.capability.status === "unsupported") throw new AttachmentUploadError("unsupported");
      if (!this.send) recovery.interrupt();
      const capability = this.capability;
      this.report(task, "paused");
      this.assertActive(task);
      // 进度回调可以同步绑回通道，不能错过重新就绪的通知。
      if (this.capability !== capability) continue;
      await this.wait(recovery.signal);
    }
  }

  private async prepare(task: UploadTask, signal: AbortSignal): Promise<void> {
    if (task.prepared) return;
    this.report(task, "preparing");
    this.assertActive(task);
    signal.throwIfAborted();
    task.preparation ??= prepareAttachmentFile(task.file);
    task.prepared = await new Promise<PreparedAttachment>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      void task.preparation!.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
    this.assertActive(task);
  }

  private async request(task: UploadTask, type: UploadOperation, signal: AbortSignal,
    extra: Record<string, unknown> = {}): Promise<UploadState> {
    this.assertActive(task);
    signal.throwIfAborted();
    const scope = this.scope;
    if (!scope || !this.send || this.capability.status !== "supported") throw disconnected();
    const frame = {
      protocol_version: PROTOCOL_VERSION, type, id: crypto.randomUUID(), channel_id: scope.channelId,
      session_id: scope.sessionId, upload_scope: task.uploadScope, upload_id: task.id, ...extra,
    } as Extract<ClientFrame, { type: UploadOperation }>;
    const state = await this.requests.request(frame, this.send, signal);
    signal.throwIfAborted();
    if (state.type !== "attachment_state") throw new AttachmentUploadError("invalid_upload");
    return state;
  }

  private async sendBlock(task: UploadTask, offset: number, bytes: Uint8Array, signal: AbortSignal): Promise<UploadState> {
    this.assertActive(task);
    task.recovery?.check();
    signal.throwIfAborted();
    const scope = this.scope;
    if (!scope || !this.send || this.capability.status !== "supported" || !task.uploadScope) throw disconnected();
    if (!this.sendUpload) throw new AttachmentUploadError("unsupported");
    const response = await this.requests.upload({
      protocol_version: WIRE_VERSIONS.session, type: "upload", id: crypto.randomUUID(),
      channel_id: scope.channelId, session_id: scope.sessionId, upload_scope: task.uploadScope,
      upload_id: task.id, offset, length: bytes.byteLength,
    }, bytes, this.sendUpload, signal, () => {
      task.maxSentOffset = Math.max(task.maxSentOffset, offset + bytes.byteLength);
    });
    if (response.type !== "attachment_state") throw new AttachmentUploadError("invalid_upload");
    return response;
  }

  private confirmState(task: UploadTask, state: UploadState, blockEnd?: number): void {
    if (state.status === "cancelled") throw new AttachmentUploadError("cancelled");
    if (state.status === "complete") {
      const descriptor = state.attachment;
      if (descriptor.byte_length !== task.file.size || descriptor.sha256 !== task.prepared?.sha256
        || descriptor.file_name !== task.file.name || descriptor.mime_type !== task.mime) {
        throw new AttachmentUploadError("integrity_mismatch");
      }
      // 无本地上传窗口时允许按完整正式描述符复用，绝不把它当作可续写的部分进度。
      if (!task.begun && blockEnd === undefined) return;
    }
    const received = state.received_bytes;
    if (received < (blockEnd ?? task.received) || received > task.maxSentOffset
      || (received !== task.file.size && received % ATTACHMENT_CHUNK_BYTES !== 0)) {
      throw new AttachmentUploadError("invalid_upload");
    }
    task.begun = true;
    if (received <= task.received) return;
    task.received = received;
    task.recovery?.advanced();
  }

  private async beginOrStatus(task: UploadTask, signal: AbortSignal): Promise<UploadState> {
    try {
      return await this.request(task, "attachment_status_request", signal);
    } catch (error) {
      this.assertActive(task);
      signal.throwIfAborted();
      if (task.begun || !(error instanceof AttachmentUploadError) || error.code !== "not_found") throw error;
      return this.request(task, "attachment_begin", signal, {
        file_name: task.file.name, mime_type: task.mime, byte_length: task.file.size, ...task.prepared,
      });
    }
  }

  private async run(task: UploadTask, recovery: AttachmentWindowRecovery): Promise<AttachmentDescriptor> {
    try {
      await this.ready(task, recovery);
      this.assertActive(task);
      if (task.descriptor) return task.descriptor;
      await this.prepare(task, recovery.signal);
      while (true) {
        await this.ready(task, recovery);
        const version = this.connectionVersion;
        const signal = AbortSignal.any([recovery.signal, this.connection.signal]);
        let loadingStatus = true;
        const check = () => {
          this.assertActive(task);
          recovery.check();
          signal.throwIfAborted();
        };
        try {
          await recovery.backoff(signal);
          check();
          let state: UploadState | undefined = await this.beginOrStatus(task, signal);
          check();
          loadingStatus = false;
          this.confirmState(task, state);
          if (state.status !== "complete" && task.received < task.file.size) recovery.verify();
          this.report(task, "uploading");
          check();
          if (state.status !== "complete" && task.received < task.file.size) {
            state = await uploadAttachmentWindow({
              file: task.file, signal, confirmed: () => task.received,
              send: (offset, bytes, blockSignal) => this.sendBlock(task, offset, bytes, blockSignal),
              confirm: (reply, end) => {
                check();
                const previous = task.received;
                this.confirmState(task, reply, end);
                if (task.received > previous) this.report(task, "uploading");
              },
            });
            check();
          }
          if (state?.status !== "complete") {
            if (task.received !== task.file.size) throw new AttachmentUploadError("invalid_upload");
            state = await this.request(task, "attachment_finish", signal);
            check();
            this.confirmState(task, state);
          }
          if (state.status !== "complete") throw new AttachmentUploadError("invalid_upload");
          task.descriptor = state.attachment;
          return state.attachment;
        } catch (error) {
          this.assertActive(task);
          recovery.check();
          if (version !== this.connectionVersion) continue;
          if (error instanceof AttachmentUploadError && error.code === "disconnected") {
            this.disconnect();
            continue;
          }
          if (error instanceof AttachmentWindowRetry) {
            recovery.retry(task.received, error.failure, false);
            continue;
          }
          if (loadingStatus && error instanceof AttachmentUploadError
            && (error.code === "busy" || error.code === "timeout")) {
            recovery.retry(task.received, error, true);
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      if (task.error) throw task.error;
      throw error instanceof AttachmentUploadError ? error : new AttachmentUploadError("prepare_failed");
    }
  }

  private flushDiscard(intent: DiscardIntent): Promise<void> {
    if (intent.cancellation) return intent.cancellation;
    if (this.discards.get(intent.id) !== intent || !this.send || !this.scope || this.capability.status !== "supported" ||
      !sameAttachmentTarget(intent.target, this.scope) || this.capability.uploadScope !== intent.uploadScope) return Promise.resolve();
    const cancellation = this.requests.request({
      protocol_version: PROTOCOL_VERSION, type: "attachment_discard", id: crypto.randomUUID(), channel_id: this.scope.channelId,
      session_id: this.scope.sessionId, upload_scope: intent.uploadScope, attachment_id: intent.id,
    }, this.send).then(() => {
      if (this.discards.get(intent.id) === intent) this.discards.delete(intent.id);
    }).catch(() => {
      // 无有效回执时仅保留精确目标/租约，不持有 File 或已交付的上传任务。
    }).finally(() => { intent.cancellation = undefined; });
    intent.cancellation = cancellation;
    return cancellation;
  }

  private flushCancel(task: CancelIntent): Promise<void> {
    if (task.cancellation) return task.cancellation;
    if (this.cancellations.get(task.id) !== task || !this.send || this.capability.status !== "supported" || !this.scope
      || !sameAttachmentTarget(task.target, this.scope)) return Promise.resolve();
    const uploadScope = this.capability.uploadScope;
    if (!uploadScope || (task.uploadScope && task.uploadScope !== uploadScope)) return Promise.resolve();
    task.uploadScope = uploadScope;
    const cancellation = this.requests.request({
      protocol_version: PROTOCOL_VERSION, type: "attachment_cancel", id: crypto.randomUUID(), channel_id: this.scope.channelId,
      session_id: this.scope.sessionId, upload_scope: uploadScope, upload_id: task.id,
    }, this.send).then(() => {
      if (this.cancellations.get(task.id) === task) this.cancellations.delete(task.id);
      // complete 可能是已 retain 文件；不宣称远端删除成功。
    }).catch(() => {
      // 保留精确目标/租约上的清理意图，下一次连接能力确认后再尝试。
    }).finally(() => { task.cancellation = undefined; });
    task.cancellation = cancellation;
    return cancellation;
  }
}
