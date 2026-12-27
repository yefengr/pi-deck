import { FILE_AUTO_IMAGE_BYTES, FILE_MAX_BYTES, type ServerFrame } from "@pi-air/protocol/session";
import type { TimelineScope } from "./timeline-runtime";
import { FILE_TEXT_PREVIEW_BYTES, textFilePreview } from "./file-preview";
import { touchOriginal, writeOriginal, type OriginalFile, type OriginalScope } from "./original-cache";
import { loadOriginal, originalKey, rememberUpload } from "./transfer-original";
import { FILE_CACHE_BYTES, FileTransferCache } from "./file-transfer-cache";
import { FileTransferRequests, isOpenRequest } from "./file-transfer-requests";
import { fileKey, fileOpenOperation, isAttachmentFile, validFileSource, type FileOpenOperation, type FileSource } from "./file-source";
import {
  FileTransferError, type FileOpenRequest, type FileOpened, type FileTransferConsumer, type FileTransferErrorCode, type FileTransferIntent,
  type FileTransferOptions, type FileTransferRequest, type FileTransferResult, type FileTransferScope, type FileTransferSend, type FileTransferSnapshot,
  type PublishedFileState,
} from "./file-transfer-types";

export type {
  FileOpened, FileTransferConsumer, FileTransferErrorCode, FileTransferIntent, FileTransferOptions, FileTransferPhase,
  FileTransferResult, FileTransferScope, FileTransferSnapshot, PublishedFileState,
} from "./file-transfer-types";

type Task = {
  descriptor: FileSource;
  key: string;
  intent: FileTransferIntent;
  reader?: Exclude<FileTransferIntent, "auto">;
  card: boolean;
  scope: FileTransferScope;
  storage?: OriginalScope;
  send: FileTransferSend;
  valid: boolean;
  generation: number;
  openRequest?: FileOpenRequest;
  closeAttempted?: boolean;
  current?: FileOpened;
  bytes?: Uint8Array<ArrayBuffer>;
  received: number;
  promise: Promise<void>;
};
function sameTarget(left: FileTransferScope | undefined, right: Pick<FileTransferScope, "deviceId" | "endpointId" | "sessionId" | "selfSenderRef">): boolean {
  return !!left && left.deviceId === right.deviceId && left.endpointId === right.endpointId
    && left.sessionId === right.sessionId && left.selfSenderRef === right.selfSenderRef;
}
function previewAllowed(current: Pick<FileOpened, "preview" | "byte_length">, intent: FileTransferIntent): boolean {
  if (intent === "download") return true;
  if (current.preview.kind === "image") return intent === "view" || current.byte_length <= FILE_AUTO_IMAGE_BYTES;
  return intent === "view" && (current.preview.kind === "text" || current.preview.kind === "video");
}
function decodeChunk(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export class FileTransferController {
  private scope?: FileTransferScope;
  private storage?: OriginalScope;
  private send?: FileTransferSend;
  private task?: Task;
  private disposed = false;
  private generation = 0;
  private state: FileTransferSnapshot = { scopeToken: {}, active: false, files: new Map() };
  private readonly listeners = new Set<() => void>();
  private readonly requests: FileTransferRequests;
  private readonly cache: FileTransferCache;
  private readonly requestId: () => string;
  private readonly crypto: Pick<Crypto, "subtle">;
  private readonly urls: NonNullable<FileTransferOptions["URL"]>;

  constructor(options: FileTransferOptions = {}) {
    this.requestId = options.requestId ?? (() => globalThis.crypto.randomUUID());
    this.crypto = options.crypto ?? globalThis.crypto;
    this.urls = options.URL ?? URL;
    this.requests = new FileTransferRequests(options.timers ?? {
      // 浏览器原生计时器需要 Window receiver，不能以 timers 对象作为 this 调用。
      setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    const budget = options.cacheBytes ?? FILE_CACHE_BYTES;
    if (!Number.isSafeInteger(budget) || budget < 0 || budget > FILE_CACHE_BYTES) throw new RangeError("cacheBytes");
    this.cache = new FileTransferCache(budget, (url) => this.urls.revokeObjectURL(url), (id) => {
      const entry = this.state.files.get(id);
      if (entry) this.replace(id, { ...entry, phase: "idle", result: undefined, receivedBytes: 0 });
    });
  }

  readonly snapshot = (): FileTransferSnapshot => this.state;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  pin(id: string): void { if (!this.disposed) this.cache.pin(id); }
  unpin(id: string): void { this.cache.unpin(id); }

  /** 播放后补图仅附着在当前内存结果上，不写入持久缓存或会话。 */
  rememberPoster(key: string, scope: object, url: string, sha256: string, poster: NonNullable<FileTransferResult["poster"]>): void {
    const entry = this.state.files.get(key);
    if (this.state.scopeToken !== scope || entry?.current?.preview.kind !== "video" || entry.phase !== "ready"
      || entry.result?.url !== url || entry.result.sha256 !== sha256 || entry.result.poster) return;
    this.publish(key, { ...entry, result: { ...entry.result, poster } });
  }

  connect(scope: FileTransferScope, send: FileTransferSend, pairedAt?: string): void {
    if (this.disposed) return;
    if (this.scope && (!sameTarget(this.scope, scope) || this.storage?.pairedAt !== pairedAt)) this.reset();
    else if (this.scope && this.scope.channelId !== scope.channelId) this.disconnect();
    this.scope = { ...scope };
    this.storage = pairedAt ? { deviceId: scope.deviceId, selfSenderRef: scope.selfSenderRef, endpointId: scope.endpointId, sessionId: scope.sessionId, pairedAt } : undefined;
    this.send = send;
  }
  disconnect(): void {
    this.send = undefined;
    this.stop("disconnected");
    this.requests.clearRetired();
    this.generation++;
  }
  reset(): void {
    this.scope = undefined;
    this.storage = undefined;
    this.send = undefined;
    this.stop("cancelled");
    this.requests.cancel("cancelled");
    this.requests.clearRetired();
    this.generation++;
    this.cache.reset();
    this.state = { scopeToken: {}, active: false, files: new Map() };
    this.notify();
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.reset();
    this.listeners.clear();
  }
  uploaded(scope: TimelineScope, file: File, attachment: import("@pi-air/protocol/session").AttachmentDescriptor): void {
    if (this.storage && sameTarget(this.scope, scope)) rememberUpload(this.storage, file, attachment);
  }
  receive(frame: ServerFrame): boolean { return !this.disposed && this.requests.receive(frame); }
  /** 无参用于生命周期全停；单个消费者只能释放指定文件上自己持有的意图。 */
  cancel(key?: string, consumer?: FileTransferConsumer): void {
    const task = this.task;
    if (!task || key !== undefined && task.key !== key) return;
    if (!consumer) { this.stop("cancelled"); return; }
    if (key === undefined) return;
    if (consumer === "reader" && task.reader) task.reader = undefined;
    else if (consumer === "card" && task.card) task.card = false;
    else return;
    this.reconcileIntent(task);
  }

  /** 文件链接重新点击或解码失败后的明确重试，从阅读器重新获取原件。 */
  retry(descriptor: FileSource, intent: Exclude<FileTransferIntent, "auto">): Promise<void> {
    if (!this.scope || !this.send) return Promise.resolve();
    return this.start(descriptor, intent, true);
  }

  /** 失败在 snapshot 中呈现；Promise 在成功、manual、取消或错误时均结束，无自动重试。 */
  open(descriptor: FileSource, intent: FileTransferIntent): Promise<void> {
    return this.start(descriptor, intent, false);
  }

  private start(descriptor: FileSource, intent: FileTransferIntent, refresh: boolean): Promise<void> {
    if (this.disposed || !validFileSource(descriptor)) return Promise.resolve();
    const key = fileKey(descriptor);
    const identity = originalKey(descriptor);
    const existing = this.state.files.get(key);
    const task = this.task;
    const reader = intent === "view" || refresh && intent === "download" ? intent : undefined;
    const card = !refresh && intent === "download";
    if (task?.key === key && originalKey(task.descriptor) === identity) {
      // 显式意图接管自动任务；同一原件共享请求和 Promise，不因重试丢掉另一消费者。
      if (reader) task.reader = reader;
      if (card) task.card = true;
      if (reader || card) this.reconcileIntent(task);
      return task.promise;
    }
    if (existing && originalKey(existing.descriptor) !== identity) this.cache.drop(key);
    else if (!refresh && !("reference" in descriptor) && existing?.phase === "ready") {
      this.cache.touch(key);
      if (this.storage) void touchOriginal(this.storage, identity).catch(() => undefined);
      if (existing.intent !== intent) this.publish(key, { ...existing, intent });
      return Promise.resolve();
    }
    if (intent === "auto" && (task || existing?.phase === "error" || existing?.phase === "manual")) return Promise.resolve();
    // 仅内存 ready 可在另一显式任务进行时直接保存；未就绪下载不抢占。
    if (intent === "download" && task && task.intent !== "auto") return Promise.resolve();
    this.cache.drop(key);
    this.stop("cancelled");
    if (!this.scope || !this.send) {
      this.publish(key, { descriptor, intent, phase: "error", receivedBytes: 0, error: "disconnected" });
      return Promise.resolve();
    }
    const next: Task = {
      descriptor: "reference" in descriptor ? { reference: { ...descriptor.reference } } : { ...descriptor },
      key, intent, reader, card, scope: { ...this.scope }, storage: this.storage, send: this.send,
      valid: true, generation: this.generation, received: 0, promise: Promise.resolve(),
    };
    this.task = next;
    next.promise = Promise.resolve().then(() => this.run(next));
    this.publish(key, { descriptor: next.descriptor, intent, phase: "opening", receivedBytes: 0 });
    return next.promise;
  }

  private reconcileIntent(task: Task): void {
    const intent = task.card ? "download" : task.reader;
    if (!intent) { this.stop("cancelled"); return; }
    if (intent === task.intent) return;
    task.intent = intent;
    if (task.current && !previewAllowed(task.current, intent)) {
      this.manual(task, task.current);
      return;
    }
    const entry = this.state.files.get(task.key);
    if (entry) this.publish(task.key, { ...entry, intent });
  }

  private async run(task: Task): Promise<void> {
    try {
      if (!this.isCurrent(task)) return;
      if (task.storage && !("reference" in task.descriptor)) {
        const cached = await loadOriginal(task.storage, task.descriptor).catch(() => undefined);
        if (!this.isCurrent(task)) return;
        if (cached) {
          if (!previewAllowed(cached, task.intent)) {
            this.manual(task, cached);
            return;
          }
          if (!this.cache.reserve(cached.byte_length)) throw new FileTransferError("no_space");
          await this.present(task, cached);
          return;
        }
      }
      const opened = await this.request(task, fileOpenOperation(task.descriptor));
      if (opened.type !== "file_opened") return;
      task.current = opened;
      if (task.openRequest) this.requests.settleOpen(task.openRequest.id);
      // receive 已 resolve、但 run 尚未恢复时取消，也必须保住句柄的清理机会。
      if (!this.isCurrent(task)) { this.close(task); return; }
      // 附件原件长度由上传记录确定；不一致时不拉片，也不使用电脑端的新内容。
      if (isAttachmentFile(task.descriptor) && opened.byte_length !== task.descriptor.byte_length) {
        throw new FileTransferError("integrity_mismatch");
      }
      if (!previewAllowed(opened, task.intent)) {
        this.manual(task, opened);
        return;
      }
      if (opened.byte_length > FILE_MAX_BYTES || !this.cache.reserve(opened.byte_length)) throw new FileTransferError("no_space");
      if (task.storage && "reference" in opened) {
        const cached = await loadOriginal(task.storage, task.descriptor, opened.file_version).catch(() => undefined);
        if (!this.isCurrent(task)) return;
        if (cached && cached.byte_length === opened.byte_length) {
          this.close(task);
          await this.present(task, { ...cached, file_name: opened.file_name, mime_type: opened.mime_type, preview: opened.preview });
          return;
        }
      }
      task.bytes = new Uint8Array(opened.byte_length);
      this.publish(task.key, { ...this.taskState(task), phase: "reading" });
      await this.read(task);
    } catch (error) {
      if (!this.isCurrent(task)) return;
      const code = error instanceof FileTransferError ? error.code : "io_error";
      this.stop(code);
    }
  }

  private async read(task: Task): Promise<void> {
    while (this.isCurrent(task) && task.current && task.bytes) {
      const chunk = await this.request(task, { type: "file_read", transfer_id: task.current.transfer_id, offset: task.received });
      if (!this.isCurrent(task) || chunk.type !== "file_chunk" || !task.bytes) return;
      const bytes = decodeChunk(chunk.data_base64);
      if (task.received + bytes.byteLength > task.bytes.byteLength) throw new FileTransferError("integrity_mismatch");
      task.bytes.set(bytes, task.received);
      task.received += bytes.byteLength;
      if (chunk.final) {
        if (chunk.total_bytes !== task.bytes.byteLength || task.received !== task.bytes.byteLength) {
          throw new FileTransferError("integrity_mismatch");
        }
        this.publish(task.key, { ...this.taskState(task), phase: "reading" });
        if (this.isCurrent(task)) await this.finish(task, chunk.sha256);
        return;
      }
      if (task.received >= task.bytes.byteLength) throw new FileTransferError("integrity_mismatch");
      this.publish(task.key, { ...this.taskState(task), phase: "reading" });
    }
  }

  private async finish(task: Task, expected: string): Promise<void> {
    if (!task.bytes || !task.current) return;
    const digest = await this.crypto.subtle.digest("SHA-256", task.bytes);
    if (!this.isCurrent(task) || !task.bytes) return;
    const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    if (hash !== expected || isAttachmentFile(task.descriptor) && hash !== task.descriptor.sha256) throw new FileTransferError("integrity_mismatch");
    const { file_name, mime_type, byte_length, preview } = task.current;
    let original: OriginalFile = { file_name, mime_type, byte_length, preview, blob: new Blob([task.bytes]), sha256: hash };
    task.bytes = undefined;
    this.close(task);
    if ("reference" in task.current) original.version = task.current.file_version;
    if (task.storage) {
      const winner = await writeOriginal(task.storage, originalKey(task.descriptor), original).catch(() => undefined);
      if (!this.isCurrent(task)) return;
      if (winner && winner.sha256 !== hash && "publication_id" in task.descriptor) {
        // 同浏览器另一窗口先写入同一发布 ID 时，两端都固定到胜出的原件。
        this.cache.release();
        if (!this.cache.reserve(winner.byte_length)) throw new FileTransferError("no_space");
        original = winner;
      }
    }
    await this.present(task, original);
  }

  private async present(task: Task, file: OriginalFile): Promise<void> {
    let text: string | undefined;
    const current = { file_name: file.file_name, mime_type: file.mime_type, byte_length: file.byte_length, preview: file.preview };
    if (file.preview.kind === "text") {
      const bytes = await file.blob.slice(0, FILE_TEXT_PREVIEW_BYTES + 1).arrayBuffer();
      if (!this.isCurrent(task)) return;
      text = textFilePreview(new Uint8Array(bytes))?.text;
      if (text === undefined) current.preview = { kind: "none" };
    }
    // 只有分类和 MIME 同时匹配才交给媒体解码器。
    const media = current.preview.kind === "image" && /^image\/(png|jpeg|gif|webp)$/u.test(file.mime_type)
      || current.preview.kind === "video" && file.mime_type === "video/mp4";
    const mime = media ? file.mime_type : "application/octet-stream";
    const blob = file.blob.slice(0, file.byte_length, mime);
    const url = this.urls.createObjectURL(blob);
    if (!this.isCurrent(task)) { this.urls.revokeObjectURL(url); return; }
    const result: FileTransferResult = { blob, url, sha256: file.sha256, ...(text !== undefined ? { text } : {}) };
    this.cache.commit(task.key, result);
    this.complete(task, { ...this.taskState(task), current, receivedBytes: file.byte_length, phase: "ready", result });
  }

  private request(task: Task, operation: FileOpenOperation | { type: "file_read"; transfer_id: string; offset: number }) {
    const frame: FileTransferRequest = {
      protocol_version: 2, id: this.requestId(), channel_id: task.scope.channelId, session_id: task.scope.sessionId, ...operation,
    };
    return this.requests.request(frame, (sent) => {
      if (isOpenRequest(sent)) task.openRequest = sent;
      return task.send(sent);
    }, () => { if (this.isCurrent(task)) this.stop("timeout"); });
  }
  private close(task: Task): void {
    if (!task.current || task.closeAttempted || task.generation !== this.generation) return;
    task.closeAttempted = true;
    try {
      void task.send({ protocol_version: 2, type: "file_close", id: this.requestId(), channel_id: task.scope.channelId,
        session_id: task.scope.sessionId, transfer_id: task.current.transfer_id })?.catch(() => undefined);
    } catch { /* 正常切换不等待关闭响应；远端 idle timeout 兜底。 */ }
  }
  private stop(code: FileTransferErrorCode): void {
    const task = this.task;
    if (!task) return;
    task.valid = false;
    this.task = undefined;
    if (!task.current && task.openRequest && (code === "cancelled" || code === "timeout")) {
      this.requests.retireOpen(task.openRequest, (opened) => { task.current = opened; this.close(task); });
    }
    this.requests.cancel(code);
    this.cache.release();
    task.bytes = undefined;
    this.publish(task.key, { ...this.taskState(task), phase: "error", error: code });
    this.close(task);
  }
  private manual(task: Task, { file_name, mime_type, byte_length, preview }: NonNullable<PublishedFileState["current"]>): void {
    this.requests.cancel("cancelled");
    this.cache.release();
    task.bytes = undefined;
    this.complete(task, { ...this.taskState(task), current: { file_name, mime_type, byte_length, preview }, phase: "manual", receivedBytes: 0 });
    this.close(task);
  }
  private complete(task: Task, state: PublishedFileState): void {
    task.valid = false;
    this.task = undefined;
    this.publish(task.key, state);
  }
  private isCurrent(task: Task): boolean { return task.valid && this.task === task && !this.disposed; }
  private taskState(task: Task): PublishedFileState {
    return { descriptor: task.descriptor, intent: task.intent, phase: "reading", current: task.current, receivedBytes: task.received };
  }
  private replace(id: string, entry: PublishedFileState): void {
    const files = new Map(this.state.files);
    files.set(id, entry);
    const task = this.task;
    this.state = { scopeToken: this.state.scopeToken, active: !!task, files,
      ...(task ? { activeKey: task.key, activeIntent: task.intent } : {}) };
  }
  private publish(id: string, entry: PublishedFileState): void { this.replace(id, entry); this.notify(); }
  private notify(): void { for (const listener of this.listeners) listener(); }
}
