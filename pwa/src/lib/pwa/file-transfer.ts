import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from "@pi-air/protocol/session";
import { listenToOriginal } from './audio-original';
import { FILE_AUTO_IMAGE_BYTES, FILE_MAX_BYTES, FILE_PREVIEW_MAX_BYTES, isPublishedAudioMime, type PublishedFileDescriptor, type ServerFrame } from "@pi-air/protocol/session";
import type { TimelineScope } from "./timeline-runtime";
import { FilePlayback } from './file-playback';
import { admitRead, ReadRecovery } from "./file-task-window";
import { FILE_TEXT_PREVIEW_BYTES, fileSaveName, textFilePreview } from "./file-preview";
import { touchOriginal, writeOriginal, type OriginalFile, type OriginalScope } from "./original-cache";
import { loadOriginal, originalKey, rememberUpload } from "./transfer-original";
import { canPreview, copyCached, prepareTemporary, presentationMime, verifyMemory, type Temporary, type VerifiedTemporary } from "./file-destination";
import { FILE_CACHE_BYTES, FileMemoryPool, FileTransferCache } from "./file-transfer-cache";
import { readFileWindow, type ReadBlock } from "./file-read-window";
import { FileTransferRequests, isOpenRequest } from "./file-transfer-requests";
import { fileKey, fileOpenOperation, isAttachmentFile, validFileSource, type FileOpenOperation, type FileSource } from "./file-source";
import {
  FileTransferError, type FileOpened, type FileTransferConsumer, type FileTransferErrorCode, type FileTransferIntent,
  type FileTransferOptions, type FileTransferRequest, type FileTransferResult, type FileTransferScope, type FileTransferSend, type FileTransferSnapshot,
  type PublishedFileState, type FileReadTask as Task,
} from "./file-transfer-types";

export type {
  FileOpened, FileTransferConsumer, FileTransferErrorCode, FileTransferIntent, FileTransferOptions, FileTransferPhase,
  FileTransferResult, FileTransferScope, FileTransferSnapshot, PublishedFileState,
} from "./file-transfer-types";

function sameTarget(left: FileTransferScope | undefined, right: Pick<FileTransferScope, "deviceId" | "endpointId" | "sessionId" | "selfSenderRef">): boolean {
  return !!left && left.deviceId === right.deviceId && left.endpointId === right.endpointId
    && left.sessionId === right.sessionId && left.selfSenderRef === right.selfSenderRef;
}
function previewAllowed(current: Pick<FileOpened, "preview" | "byte_length">, intent: FileTransferIntent): boolean {
  if (intent === "download") return true;
  if (!canPreview(current.preview, current.byte_length)) return false;
  if (current.preview.kind === "image") return intent === "view" || current.byte_length <= FILE_AUTO_IMAGE_BYTES;
  return intent === "view" && (current.preview.kind === "text" || current.preview.kind === "video");
}

export class FileTransferController {
  private scope?: FileTransferScope;
  private storage?: OriginalScope;
  private send?: FileTransferSend;
  private readBlock?: ReadBlock;
  private task?: Task;
  private media?: FilePlayback;
  private disposed = false;
  private generation = 0;
  private state: FileTransferSnapshot = { scopeToken: {}, active: false, files: new Map() };
  private readonly listeners = new Set<() => void>();
  private readonly requests: FileTransferRequests;
  private readonly cache: FileTransferCache;
  private readonly requestId: () => string;
  private readonly reconnect: boolean;
  private readonly saving = new Map<string, Promise<void>>();
  private readonly crypto?: FileTransferOptions["crypto"];
  private readonly temporary = new Map<string, { key: string; release: VerifiedTemporary["release"] }>();
  private readonly urls: NonNullable<FileTransferOptions["URL"]>;

  constructor(options: FileTransferOptions = {}) {
    this.reconnect = !!options.reconnect;
    this.requestId = options.requestId ?? (() => globalThis.crypto.randomUUID());
    this.crypto = options.crypto;
    this.urls = options.URL ?? URL;
    this.requests = new FileTransferRequests(options.timers ?? {
      // 浏览器原生计时器需要 Window receiver，不能以 timers 对象作为 this 调用。
      setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    const budget = options.cacheBytes ?? FILE_CACHE_BYTES;
    if (!Number.isSafeInteger(budget) || budget < 0 || budget > FILE_CACHE_BYTES) throw new RangeError("cacheBytes");
    this.cache = new FileTransferCache(options.pool ?? new FileMemoryPool(budget), (url) => this.urls.revokeObjectURL(url), (id) => {
      const entry = this.state.files.get(id);
      if (entry && id !== fileKey(entry.descriptor)) this.removeCopy(id);
      else if (entry) this.publish(id, { ...entry, phase: "idle", stage: undefined, result: undefined, receivedBytes: 0 });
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
  rememberPoster(key: string, scope: object, url: string, sha256: string | undefined, poster: NonNullable<FileTransferResult["poster"]>): void {
    const entry = this.state.files.get(key);
    // 每次打开、重开和换源都会创建新的播放对象。只在同一元数据快照上补图。
    if (!sha256 && this.state.scopeToken === scope && this.playback(key)?.playback?.url === url && entry?.intent === 'view'
      && entry.current?.preview.kind === 'video' && !entry.streamPoster) {
      this.publish(key, { ...entry, streamPoster: poster });
      return;
    }
    if (this.state.scopeToken !== scope || entry?.current?.preview.kind !== "video" || entry.phase !== "ready"
      || entry.result?.url !== url || entry.result.sha256 !== sha256 || entry.result.poster) return;
    this.publish(key, { ...entry, result: { ...entry.result, poster } });
  }

  connect(scope: FileTransferScope, send: FileTransferSend, pairedAt?: string, readBlock?: ReadBlock): void {
    if (this.disposed) return;
    if (this.scope && (!sameTarget(this.scope, scope) || this.storage?.pairedAt !== pairedAt)) this.reset();
    else if (this.scope && this.scope.channelId !== scope.channelId) this.disconnect();
    this.scope = { ...scope };
    this.storage = pairedAt ? { deviceId: scope.deviceId, selfSenderRef: scope.selfSenderRef, endpointId: scope.endpointId, sessionId: scope.sessionId, pairedAt } : undefined;
    this.send = send;
    this.readBlock = readBlock;
    this.task?.recovery?.wake();
    this.media?.connect(scope.channelId, send, readBlock);
  }
  disconnect(): void {
    this.media?.disconnect();
    this.readBlock = undefined;
    this.send = undefined;
    const task = this.task;
    if (task?.recovery && !task.closeAttempted) {
      task.recovery.interrupt(() => { if (this.isCurrent(task)) this.stop("disconnected"); });
      task.link.abort(new FileTransferError("disconnected"));
      this.requests.cancel("disconnected");
      this.stage(task, "reconnecting");
    } else if (!task?.recovery) this.stop("disconnected");
    this.requests.clearRetired();
    this.generation++;
  }
  reset(): void {
    this.stopMedia();
    this.scope = undefined;
    this.storage = undefined;
    this.readBlock = undefined;
    this.send = undefined;
    this.stop("cancelled");
    this.requests.cancel("cancelled");
    this.requests.clearRetired();
    this.generation++;
    this.saving.clear();
    this.cache.reset();
    for (const item of this.temporary.values()) void item.release();
    this.temporary.clear();
    this.state = { scopeToken: {}, active: false, files: new Map() };
    this.notify();
  }
  get hasTemporary() { return this.temporary.size > 0; }
  get protected() {
    return !!(this.media && !this.media.state.error) || this.state.active || this.hasTemporary || this.saving.size > 0 || [...this.state.files.values()].some(entry => entry.stage === "save_ready");
  }

  handedOff(key: string, url: string) {
    const entry = this.state.files.get(key);
    if (entry?.result?.url !== url || entry.stage !== "save_ready") return;
    this.cache.unpin(key);
    this.publish(key, { ...entry, stage: "handed_off" });
  }

  download(descriptor: FileSource, visible: () => boolean, consumer: FileTransferConsumer = "card") {
    const key = fileKey(descriptor);
    const pending = this.saving.get(key);
    if (pending) return pending;
    const token = this.state.scopeToken;
    const operation = this.start(descriptor, "download", consumer === "reader").then(() => {
      const entry = this.state.files.get(key);
      if (this.state.scopeToken !== token || !entry?.result || entry.phase !== "ready" || entry.intent !== "download"
        || originalKey(entry.descriptor) !== originalKey(descriptor)) return;
      const url = entry.result.url;
      if (entry.stage !== "save_ready") this.cache.pin(key);
      this.publish(key, { ...entry, stage: "save_ready" });
      if (!visible() || this.state.files.get(key)?.result?.url !== url) return;
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = fileSaveName(entry.current!.file_name);
        link.click();
        this.handedOff(key, url);
      } catch { /* 仍可在原卡片手动保存。 */ }
    }).finally(() => {
      if (this.saving.get(key) === operation) { this.saving.delete(key); this.notify(); }
    });
    this.saving.set(key, operation);
    return operation;
  }
  savedCopies(key: string) {
    return [...this.state.files].flatMap(([id, entry]) => id !== key && fileKey(entry.descriptor) === key
      && (entry.stage === 'save_ready' || entry.result?.temporary) ? [id] : []);
  }
  private removeCopy(id: string) {
    const files = new Map(this.state.files);
    files.delete(id);
    this.state = { ...this.state, files };
    this.notify();
  }
  // 正文再次打开必须重新核权；上次明确下载的结果单独留在原链接旁，不能拿来充当新预览。
  private keepReferenceDownload(key: string, entry: PublishedFileState) {
    if (!entry.result || !('reference' in entry.descriptor)) return;
    if (entry.stage !== 'save_ready' && !(entry.result.temporary && entry.stage === 'handed_off')) {
      if (entry.result.temporary) this.releaseTemporary(key, entry.result.url);
      return;
    }
    const id = `saved:${entry.result.url}`;
    const item = this.temporary.get(entry.result.url);
    if (item) item.key = id;
    else this.cache.move(key, id);
    if (entry.stage === 'save_ready') { this.cache.unpin(key); this.cache.pin(id); }
    this.replace(id, entry);
  }
  releaseTemporary(key: string, url: string): void {
    const item = this.temporary.get(url);
    if (item?.key !== key) return;
    this.temporary.delete(url);
    void item.release();
    const entry = this.state.files.get(key);
    if (entry?.result?.url === url) {
      if (this.playback(key)?.localUrl === url) this.stopMedia(key);
      if (entry.stage === "save_ready") this.cache.unpin(key);
      if (fileKey(entry.descriptor) !== key) { this.removeCopy(key); return; }
      this.publish(key, { ...entry, stage: undefined, phase: "idle", result: undefined, receivedBytes: 0 });
    }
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
  receive(frame: ServerFrame): boolean { return !this.disposed && (this.requests.receive(frame) || !!this.media?.receive(frame)); }
  playback(key: string) { return this.media?.key === key ? this.media.state : undefined; }
  private beginPlayback(source: FileSource, scope: FileTransferScope, opened?: FileOpened, parallelVideo?: FileOpened) {
    this.stopMedia();
    const media = this.media = new FilePlayback(source, scope, this.send, this.readBlock, () => {
      if (this.media !== media) return;
      this.state = { ...this.state };
      this.notify();
    }, opened, parallelVideo);
    return media;
  }
  listen(file: PublishedFileDescriptor) {
    if (this.disposed || !this.scope || !validFileSource(file)) return;
    const key = file.publication_id;
    const current = () => this.state.files.get(key);
    const entry = current();
    if (!isPublishedAudioMime(entry?.current?.mime_type ?? file.mime_type)) return;
    const media = this.beginPlayback(file, this.scope);
    this.publish(key, entry ?? { descriptor: file, phase: 'idle', receivedBytes: 0, intent: 'view' });
    void listenToOriginal(media, file, { current, cache: this.cache, urls: this.urls, storage: this.storage,
      busy: () => this.task?.key === key, publish: entry => { if (this.media === media) this.publish(key, entry); } });
  }
  playbackFailed(key: string, url: string) {
    if (this.media?.key === key && this.media.state.localUrl === url) this.media.decodeFailed();
  }
  leaveView() {
    this.stopMedia();
    if (this.task) this.task.leftView = true;
  }
  stopMedia(key?: string) {
    if (!this.media || key !== undefined && this.media.key !== key) return;
    const media = this.media;
    this.media = undefined;
    media.dispose();
    this.state = { ...this.state };
    this.notify();
  }
  /** 无参用于生命周期全停；单个消费者只能释放指定文件上自己持有的意图。 */
  cancel(key?: string, consumer?: FileTransferConsumer): void {
    if (consumer !== 'card') this.stopMedia(key);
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
    if (intent === 'view' && !this.media?.state.audio) this.stopMedia();
    const existing = this.state.files.get(key);
    const task = this.task;
    const reader = intent === "view" || refresh && intent === "download" ? intent : undefined;
    const card = !refresh && intent === "download";
    if (task?.key === key && originalKey(task.descriptor) === identity) {
      // 显式意图接管自动任务；同一原件共享请求和 Promise，不因重试丢掉另一消费者。
      if (reader) { task.reader = reader; task.leftView = false; }
      if (card) task.card = true;
      if (reader || card) this.reconcileIntent(task);
      const playing = this.splitVideo(task);
      return reader && playing ? playing : task.promise;
    }
    if (existing?.phase === "ready" && existing.stage === "save_ready" && intent === "download" && originalKey(existing.descriptor) === identity) return Promise.resolve();
    if (existing && originalKey(existing.descriptor) !== identity) this.cache.drop(key);
    else if (!refresh && !("reference" in descriptor) && existing?.phase === "ready") {
      this.cache.touch(key);
      if (this.storage) void touchOriginal(this.storage, identity).catch(() => undefined);
      if (existing.intent !== intent) this.publish(key, { ...existing, intent });
      return Promise.resolve();
    }
    if (intent === "auto" && (task || existing?.phase === "error" || existing?.phase === "manual")) return Promise.resolve();
    // 仅内存 ready 可在另一显式任务进行时直接保存；未就绪下载不抢占。
    if (task && (task.intent === "download" || intent === "download" && task.intent !== "auto")) return Promise.resolve();
    if (existing?.phase === 'ready') this.keepReferenceDownload(key, existing);
    this.cache.drop(key);
    this.stop("cancelled");
    if (!this.scope || !this.send) {
      this.publish(key, { descriptor, intent, phase: "error", receivedBytes: 0, error: "disconnected" });
      return Promise.resolve();
    }
    const next: Task = {
      descriptor: "reference" in descriptor ? { reference: { ...descriptor.reference } } : { ...descriptor },
      key, intent, reader, card, scope: { ...this.scope }, storage: this.storage, send: this.send,
      abort: new AbortController(), link: new AbortController(), recovery: this.reconnect ? new ReadRecovery() : undefined,
      readBlock: this.readBlock, valid: true, generation: this.generation, received: 0, promise: Promise.resolve(),
    };
    this.task = next;
    next.promise = Promise.resolve().then(() => this.schedule(next));
    this.publish(key, { descriptor: next.descriptor, intent, phase: "opening", receivedBytes: 0 });
    return next.promise;
  }

  private splitVideo(task: Task) {
    if (!task.card || task.reader !== 'view' || task.current?.preview.kind !== 'video' || task.leftView || !this.send) return;
    task.reader = undefined;
    const media = this.beginPlayback(task.descriptor, task.scope, undefined, task.current);
    this.state = { ...this.state };
    this.notify();
    return media.start();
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

  private stage(task: Task, stage: PublishedFileState["stage"]) {
    task.stage = stage;
    const entry = this.state.files.get(task.key);
    if (entry && this.isCurrent(task)) this.publish(task.key, { ...entry, stage });
  }

  private async schedule(task: Task) {
    if (!this.isCurrent(task)) return;
    let release: (() => void) | undefined;
    try {
      const admission = admitRead(task.abort.signal);
      if (typeof admission === "function") release = admission;
      else { this.stage(task, "waiting"); release = await admission; }
      while (this.isCurrent(task)) {
        if (task.recovery && (!this.send || task.generation !== this.generation)) {
          this.stage(task, "reconnecting");
          if (!this.send) await task.recovery.wait();
          if (!this.isCurrent(task)) return;
          task.recovery.check();
          if (!this.send) continue;
          if (task.scope.channelId !== this.scope?.channelId) throw new FileTransferError("permission_denied");
          task.generation = this.generation;
          task.send = this.send;
          task.readBlock = this.readBlock;
          task.link = new AbortController();
        }
        if (task.stage) this.stage(task, undefined);
        try { await this.run(task); return; }
        catch (error) {
          if (!(task.recovery && error instanceof FileTransferError && error.code === "disconnected")) throw error;
          if (task.generation === this.generation) this.disconnect();
        }
      }
    } catch (error) {
      if (!this.isCurrent(task)) return;
      const code = error instanceof FileTransferError ? error.code : error instanceof DOMException && error.name === "QuotaExceededError" ? "no_space" : "io_error";
      this.stop(code);
    } finally { release?.(); task.recovery?.clear(); }
  }

  private async run(task: Task): Promise<void> {
      const prior = task.current;
      if (!prior && task.storage && !("reference" in task.descriptor)) {
        const cached = await loadOriginal(task.storage, task.descriptor).catch(() => undefined);
        if (!this.isCurrent(task)) return;
        if (cached) {
          if (!previewAllowed(cached, task.intent)) {
            this.manual(task, cached);
            return;
          }
          await this.presentCached(task, cached);
          return;
        }
      }
      const opened = await this.request(task, { ...fileOpenOperation(task.descriptor), ...(prior && { resume_anchor: prior.resume_anchor }) });
      if (opened.type !== "file_opened") return;
      task.current = opened;
      if (prior && (opened.file_version !== prior.file_version || opened.byte_length !== prior.byte_length)) throw new FileTransferError("file_changed");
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
      if (opened.byte_length > FILE_MAX_BYTES) throw new FileTransferError("too_large");
      if (!prior && task.storage && opened.byte_length <= FILE_PREVIEW_MAX_BYTES && "reference" in opened) {
        const cached = await loadOriginal(task.storage, task.descriptor, opened.file_version).catch(() => undefined);
        if (!this.isCurrent(task)) return;
        if (cached && cached.byte_length === opened.byte_length) {
          this.close(task);
          await this.presentCached(task, { ...cached, file_name: opened.file_name, mime_type: opened.mime_type, preview: opened.preview });
          return;
        }
      }
      void this.splitVideo(task);
      if (task.intent === 'view' && opened.preview.kind === 'video' && opened.mime_type === 'video/mp4') {
        if (task.leftView) return this.manual(task, opened);
        if (!task.readBlock) throw new FileTransferError('disconnected');
        const media = this.beginPlayback(task.descriptor, task.scope, opened);
        task.closeAttempted = true; // 句柄已经移交；关闭阅读器不影响同件下载。
        this.complete(task, { ...this.taskState(task), phase: 'idle' });
        await media.start();
        return;
      }
      if (!prior && (opened.byte_length > FILE_PREVIEW_MAX_BYTES || !this.cache.reserve(opened.byte_length))) {
        task.temporary = await prepareTemporary(opened.byte_length, task.abort.signal);
        if (!this.isCurrent(task)) return;
      }
      this.publish(task.key, this.taskState(task));
      await this.read(task, opened);
  }

  private async read(task: Task, opened: FileOpened): Promise<void> {
    if (!this.isCurrent(task)) return;
    task.link.signal.throwIfAborted();
    const digest = await this.request(task, { type: "file_digest", transfer_id: opened.transfer_id });
    if (!this.isCurrent(task)) return;
    if (digest.type !== "file_digest_result" || digest.file_version !== opened.file_version || digest.byte_length !== opened.byte_length
      || isAttachmentFile(task.descriptor) && digest.sha256 !== task.descriptor.sha256) throw new FileTransferError("integrity_mismatch");
    if (task.expected && task.expected !== digest.sha256) throw new FileTransferError("integrity_mismatch");
    task.expected = digest.sha256;
    if (!task.temporary) task.bytes ??= new Uint8Array(opened.byte_length);
    if (opened.byte_length) {
      if (!task.readBlock) throw new FileTransferError("disconnected");
      await readFileWindow(task.readBlock, opened.transfer_id, task.received, opened.byte_length, AbortSignal.any([task.abort.signal, task.link.signal]), async (offset, bytes) => {
        if (!this.isCurrent(task)) throw new FileTransferError("cancelled");
        // 转交 Worker 后原缓冲区会被分离，先记录长度。
        const end = offset + bytes.length;
        if (offset !== task.received || end > opened.byte_length) throw new FileTransferError("integrity_mismatch");
        if (task.temporary) await task.temporary.write(offset, bytes);
        else task.bytes!.set(bytes, offset);
        if (!this.isCurrent(task)) return;
        task.recovery?.check();
        if (!task.link.signal.aborted) task.recovery?.clear();
        task.received = end;
        this.publish(task.key, this.taskState(task));
      });
    }
    if (!this.isCurrent(task)) return;
    if (task.received !== opened.byte_length) throw new FileTransferError("integrity_mismatch");
    this.close(task);
    task.recovery?.clear();
    this.stage(task, "verifying");
    await this.finish(task, digest.sha256);
  }

  private async finish(task: Task, expected: string): Promise<void> {
    if (!task.current || !this.isCurrent(task)) return;
    if (task.temporary) return this.presentTemporary(task, task.temporary, task.current, expected);
    if (!task.bytes) throw new FileTransferError("io_error");
    const { blob, sha256: hash } = await verifyMemory(task.bytes, task.abort.signal, this.crypto);
    if (!this.isCurrent(task)) return;
    if (hash !== expected || isAttachmentFile(task.descriptor) && hash !== task.descriptor.sha256) throw new FileTransferError("integrity_mismatch");
    const { file_name, mime_type, byte_length, preview } = task.current;
    const original: OriginalFile = { file_name, mime_type, byte_length, preview, blob, sha256: hash };
    task.bytes = undefined;
    this.close(task);
    if ("reference" in task.current) original.version = task.current.file_version;
    if (task.storage) {
      const winner = await writeOriginal(task.storage, originalKey(task.descriptor), original).catch(() => undefined);
      if (!this.isCurrent(task)) return;
      if (winner && "publication_id" in task.descriptor) {
        if (!previewAllowed(winner, task.intent)) return this.manual(task, winner);
        if (winner.sha256 === hash) return this.present(task, winner);
        // 同浏览器另一窗口先写入同一发布 ID 时，两端都固定到胜出的原件。
        this.cache.release();
        return this.presentCached(task, winner);
      }
    }
    await this.present(task, original);
  }

  private async presentCached(task: Task, file: OriginalFile) {
    if (this.cache.reserve(file.byte_length)) return this.present(task, file);
    const temporary = task.temporary = await prepareTemporary(file.byte_length, task.abort.signal);
    await copyCached(temporary, file.blob, task.abort.signal);
    return this.presentTemporary(task, temporary, file, file.sha256);
  }

  private async presentTemporary(task: Task, target: Temporary, current: NonNullable<PublishedFileState["current"]>, sha256: string) {
    const published = 'publication_id' in task.descriptor;
    const preview = canPreview(current.preview, current.byte_length, current.mime_type, published) ? current.preview : { kind: 'none' as const };
    const saved = await target.verify(sha256, presentationMime(preview, current.mime_type, published));
    if (!this.isCurrent(task)) { void saved.release(); return; }
    await this.present(task, { ...current, preview, blob: saved.file, sha256 }, saved);
  }

  private async present(task: Task, file: OriginalFile, saved?: VerifiedTemporary): Promise<void> {
    let text: string | undefined;
    const current = { file_name: file.file_name, mime_type: file.mime_type, byte_length: file.byte_length, preview: file.preview };
    if (file.preview.kind === "text") {
      const bytes = await file.blob.slice(0, FILE_TEXT_PREVIEW_BYTES + 1).arrayBuffer();
      if (!this.isCurrent(task)) return;
      text = textFilePreview(new Uint8Array(bytes))?.text;
      if (text === undefined) current.preview = { kind: "none" };
    }
    // 只有分类和 MIME 同时匹配才交给媒体解码器。
    const mime = presentationMime(current.preview, file.mime_type, 'publication_id' in task.descriptor);
    const blob = file.blob.slice(0, file.byte_length, mime);
    const url = saved?.url ?? this.urls.createObjectURL(blob);
    if (!this.isCurrent(task)) { this.urls.revokeObjectURL(url); return; }
    const result: FileTransferResult = { blob, url, sha256: file.sha256, ...(text !== undefined ? { text } : {}) };
    if (saved) {
      this.temporary.set(url, { key: task.key, release: saved.release });
      result.temporary = true;
    } else this.cache.commit(task.key, result);
    task.stage = undefined;
    this.complete(task, { ...this.taskState(task), current, receivedBytes: file.byte_length, phase: "ready", result });
  }

  private request(task: Task, operation: (FileOpenOperation & { resume_anchor?: string }) | { type: "file_digest"; transfer_id: string }) {
    task.link.signal.throwIfAborted();
    const frame: FileTransferRequest = {
      protocol_version: WIRE_SESSION_VERSION, id: this.requestId(), channel_id: task.scope.channelId, session_id: task.scope.sessionId, ...operation,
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
      void task.send({ protocol_version: WIRE_SESSION_VERSION, type: "file_close", id: this.requestId(), channel_id: task.scope.channelId,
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
    task.recovery?.clear();
    task.abort.abort();
    this.requests.cancel(code);
    this.cache.release();
    task.bytes = undefined;
    task.stage = undefined;
    this.publish(task.key, { ...this.taskState(task), phase: "error", error: code });
    this.close(task);
  }
  private manual(task: Task, { file_name, mime_type, byte_length, preview }: NonNullable<PublishedFileState["current"]>): void {
    task.abort.abort();
    this.requests.cancel("cancelled");
    this.cache.release();
    task.bytes = undefined;
    task.recovery?.clear();
    task.stage = undefined;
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
    return { descriptor: task.descriptor, intent: task.intent, ...(task.stage && { stage: task.stage }), phase: "reading", current: task.current, receivedBytes: task.received };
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
