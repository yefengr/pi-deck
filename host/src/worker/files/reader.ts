import { FILE_BLOCK_BYTES } from '@pi-air/protocol/outer';
import { FILE_MAX_BYTES, PROTOCOL_VERSION as WIRE_SESSION_VERSION, type AttachmentPreview, type ClientFrame,
  type FileErrorCode, type FileReference, type ServerFrame } from '@pi-air/protocol/session';
import { createHash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import type { BigIntStats } from 'node:fs';
import { realpath, type FileHandle } from 'node:fs/promises';
import { basename } from 'node:path';
import { inspectFile } from './content-type.js';
import { discoverPosterTools, type PosterTool } from './poster-tools.js';
import { currentFilePath, fileVersion, verifyFile } from './reader-identity.js';
import { ResumeAnchors, matchesBranch, sameSource, scopeKey, type ResumeAnchor } from './resume-anchors.js';
import { canonicalizeDirectory } from '../../daemon/supervisor-paths.js';
import { assertPublicSource, type PrivateRoots } from './reference.js';
import { FileAccessError, openSourceFile } from './safe-open.js';
import { extractVideoPoster } from './video-poster.js';

export type FileScope = {
  ownerId: string; channelId: string; deviceId: string; slotId: string; projectId: string; sessionId: string;
  aclRevision: number; fileGrant?: string;
};
type OpenType = 'file_open' | 'file_attachment_open' | 'file_reference_open';
type Request = Extract<ClientFrame, { type: OpenType | 'file_digest' | 'file_close' }>;
type OpenRequest = Extract<Request, { type: OpenType }>;
type Opened = Extract<ServerFrame, { type: 'file_opened' }>;
type Response = Extract<ServerFrame, { type: 'file_opened' | 'file_digest_result' | 'file_closed' | 'file_error' }>;
type RangeRequest = { transfer_id: string; offset: number; length: number };
type RangeResult = { bytes: Uint8Array; sha256: string } | { code: FileErrorCode };
export type FileSource = { kind: 'publication' | 'attachment'; id: string } | { kind: 'reference'; reference: FileReference };
/** 附件来源另带上传时记录的名称、长度和摘要；发布文件只有源路径。 */
export type ResolvedFile = {
  sourcePath: string; fileName?: string; byteLength?: number; sha256?: string;
  recheck?: () => Promise<void>;
};
export type AuthorizedFile = ResolvedFile & {
  recheck: () => Promise<void>;
  branch?: { identity: string; leaf: string | null; contains: (leaf: string) => boolean };
};
type Options = {
  resolve: (scope: FileScope, source: FileSource) => AuthorizedFile | null | Promise<AuthorizedFile | null>;
  isCurrent: (scope: FileScope) => boolean;
  idleMs?: number;
  maxResources?: number;
  anchors?: ResumeAnchors;
};
type PublicationPosterInspection = { poster?: AttachmentPreview; missingPosterTool?: PosterTool };
export type PublicationInspection = PublicationPosterInspection & {
  sourcePath: string; fileName: string; mimeType: string; byteLength: number;
};
export type PublicationInspectionOptions = {
  signal?: AbortSignal;
  poster?: { roots: PrivateRoots; workerPath?: string; projectDirs: readonly string[] };
};
type Job = { run: () => Promise<void>; cancel: (error: ReaderError) => void };
type Resource = {
  scope?: FileScope; key?: string; source?: FileSource; expected?: AuthorizedFile; transferId: string; lease: symbol;
  path?: string; stat?: BigIntStats; handle?: FileHandle; anchor?: ResumeAnchor; requestedAnchor?: string;
  abort: AbortController; active: boolean; lastUsed: number; pending?: Promise<Opened>;
  jobs: Job[]; running?: Job; ready?: boolean;
  closing?: Promise<void>; closeFailed?: boolean; retryAt?: number;
  publication?: { inspection?: Promise<PublicationInspection>; extracting: boolean };
};
const DEFAULT_IDLE_MS = 30_000;
const DEFAULT_MAX_RESOURCES = 8;
const MAX_IN_FLIGHT = 4;
const DIGEST_TIMEOUT_MS = 90_000;
// reload 后仍持有的资源继续占额；共享账本只存租约，不复用实例回调或 scope。
const RESOURCE_LEDGER = Symbol.for('pi-air:file-reader:resource-leases');
const processState = globalThis as typeof globalThis & { [key: symbol]: Set<symbol> | undefined };
const processLeases = processState[RESOURCE_LEDGER] ??= new Set<symbol>();

function errorCode(error: unknown): FileErrorCode {
  return error instanceof ReaderError || error instanceof FileAccessError ? error.code : 'io_error';
}
function requestSource(frame: OpenRequest): FileSource {
  switch (frame.type) {
    case 'file_open': return { kind: 'publication', id: frame.publication_id };
    case 'file_attachment_open': return { kind: 'attachment', id: frame.attachment_id };
    case 'file_reference_open': return { kind: 'reference', reference: { ...frame.reference } };
  }
}
function replySource(source: FileSource) {
  if (source.kind === 'reference') return { reference: { ...source.reference } };
  return source.kind === 'publication' ? { publication_id: source.id } : { attachment_id: source.id };
}

/** 所有异步任务共享额度；失效不等于内核 I/O 已停止或句柄已关闭。 */
export class FileReaderRuntime {
  private readonly resources = new Set<Resource>();
  private readonly opens = new Map<string, Resource>();
  private readonly idleMs: number;
  private readonly maxResources: number;
  private readonly anchors: ResumeAnchors;
  private timer?: ReturnType<typeof setTimeout>;
  private timerDeadline?: number;
  private disposed = false;

  constructor(private readonly options: Options) {
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.maxResources = options.maxResources ?? DEFAULT_MAX_RESOURCES;
    this.anchors = options.anchors ?? new ResumeAnchors();
    if (!Number.isFinite(this.idleMs) || this.idleMs <= 0 || !Number.isInteger(this.maxResources)
      || this.maxResources < 1 || this.maxResources > DEFAULT_MAX_RESOURCES) throw new Error('invalid reader limits');
  }

  get resourceCount(): number { return this.resources.size; }

  private reserve(scope?: FileScope, key?: string, source?: FileSource): Resource {
    if (this.disposed) throw new FileAccessError('not_available');
    if (this.resources.size >= this.maxResources || processLeases.size >= DEFAULT_MAX_RESOURCES) throw new ReaderError('busy');
    const resource: Resource = {
      scope: scope && { ...scope }, key, source, transferId: randomUUID(), lease: Symbol(),
      abort: new AbortController(), active: true, lastUsed: Date.now(), jobs: [],
    };
    processLeases.add(resource.lease);
    this.resources.add(resource);
    if (key) this.opens.set(key, resource);
    this.schedule();
    return resource;
  }

  private schedule(): void {
    const deadline = Math.min(...[...this.resources].map(resource => this.idleDeadline(resource)));
    if (this.timer && this.timerDeadline === deadline) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.timerDeadline = deadline;
    if (!Number.isFinite(deadline)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const now = Date.now();
      for (const resource of this.resources) {
        if (this.idleDeadline(resource) > now) continue;
        this.invalidate(resource, 'invalid_transfer', true);
        resource.retryAt = now + this.idleMs;
        void this.cleanup(resource);
      }
      this.schedule();
    }, Math.max(1, deadline - Date.now()));
    this.timer.unref?.();
  }

  private idleDeadline(resource: Resource): number {
    if (resource.active || resource.jobs.length || resource.closing) return Infinity;
    return resource.abort.signal.aborted ? resource.retryAt! : resource.lastUsed + this.idleMs;
  }

  private invalidate(resource: Resource, code: FileErrorCode = 'invalid_transfer', retain = false): void {
    if (resource.abort.signal.aborted) return;
    if (resource.anchor) {
      if (retain) this.anchors.detach(resource.anchor, resource.transferId);
      else this.anchors.drop(resource.anchor, resource.transferId);
    }
    resource.retryAt = Date.now() + this.idleMs;
    const error = new ReaderError(code);
    resource.abort.abort(error);
    resource.running?.cancel(error);
    for (const job of resource.jobs.splice(0)) job.cancel(error);
  }

  private assertCurrent(resource: Resource): void {
    resource.abort.signal.throwIfAborted();
    if (this.disposed || (resource.scope && !this.options.isCurrent(resource.scope))
      || (resource.anchor && !this.anchors.current(resource.anchor, resource.transferId))) throw new ReaderError('invalid_transfer');
  }

  private async waitFor<T>(resource: Resource, task: Promise<T>): Promise<T> {
    const signal = resource.abort.signal;
    let cancel!: (reason: unknown) => void;
    const stopped = new Promise<never>((_, reject) => { cancel = reject; });
    using _listener = addAbortListener(signal, () => cancel(signal.reason));
    return await Promise.race([task, stopped]);
  }

  private async eligible(resource: Resource): Promise<void> {
    this.assertCurrent(resource);
    if (!resource.scope || !resource.source) return;
    if (!resource.expected) {
      const resolved = await this.options.resolve(resource.scope, resource.source);
      this.assertCurrent(resource);
      if (!resolved || typeof resolved.recheck !== 'function') throw new FileAccessError('not_available');
      resource.path = resolved.sourcePath;
      resource.expected = resolved;
      return;
    }
    // 等待 Worker 确认分支时原件可能被替换，尤其不能用迟到的 file_version 命中旧缓存。
    await resource.expected.recheck();
    this.assertCurrent(resource);
    if (!currentFilePath(resource.path!, resource.stat!)) throw new FileAccessError('file_changed');
  }

  private async checked<T>(resource: Resource, operation: () => Promise<T>): Promise<T> {
    this.assertCurrent(resource);
    const result = await operation();
    this.assertCurrent(resource);
    return result;
  }

  private release(resource: Resource): void {
    if (resource.active || resource.handle || resource.closing) return;
    if (this.resources.delete(resource)) processLeases.delete(resource.lease);
    if (resource.key && this.opens.get(resource.key) === resource) this.opens.delete(resource.key);
    this.schedule();
  }

  private async closeHandle(resource: Resource): Promise<void> {
    if (resource.closing) return resource.closing;
    if (!resource.handle) return;
    const handle = resource.handle;
    resource.closing = handle.close().then(() => { resource.handle = undefined; });
    try { await resource.closing; resource.closeFailed = false; }
    catch (error) {
      resource.closeFailed = true;
      resource.retryAt = Date.now() + this.idleMs;
      throw error;
    } finally {
      resource.closing = undefined;
      if (resource.abort.signal.aborted) this.schedule();
    }
  }

  private async cleanup(resource: Resource): Promise<void> {
    try { await this.closeHandle(resource); } catch { /* 保留真实句柄和额度，下次取消/idle/dispose 重试。 */ }
    this.release(resource);
    this.schedule();
  }

  private async finish(resource: Resource): Promise<void> {
    resource.active = false;
    resource.lastUsed = Date.now();
    if (resource.abort.signal.aborted && !resource.closeFailed) await this.cleanup(resource);
    else this.release(resource);
    this.schedule();
  }

  private reply(frame: Request, scope: FileScope) {
    return { protocol_version: WIRE_SESSION_VERSION, target_channel_id: scope.channelId, session_id: scope.sessionId, in_reply_to: frame.id };
  }

  private failure(frame: Request, scope: FileScope, error: unknown): Response {
    return { ...this.reply(frame, scope), type: 'file_error', code: errorCode(error),
      ...('transfer_id' in frame ? { transfer_id: frame.transfer_id } : {}) };
  }

  async handle(frame: Request, suppliedScope: FileScope): Promise<Response> {
    const scope = { ...suppliedScope };
    try {
      if (frame.protocol_version !== WIRE_SESSION_VERSION || frame.channel_id !== scope.channelId || frame.session_id !== scope.sessionId
        || this.disposed || !this.options.isCurrent(scope)) throw new ReaderError('invalid_transfer');
      if (frame.type === 'file_open' || frame.type === 'file_attachment_open' || frame.type === 'file_reference_open') {
        return await this.open(frame, scope);
      }
      const resource = this.find(frame.transfer_id, scope);
      if (frame.type === 'file_close') {
        if (!this.anchors.closeTransfer(frame.transfer_id, scope) && !resource) throw new ReaderError('invalid_transfer');
        if (resource) {
          this.invalidate(resource);
          if (resource.active) throw new ReaderError('busy');
          await this.closeHandle(resource);
          this.release(resource);
        }
        if (this.disposed || !this.options.isCurrent(scope)) throw new ReaderError('invalid_transfer');
        return { ...this.reply(frame, scope), type: 'file_closed', transfer_id: frame.transfer_id };
      }
      if (!resource || frame.type !== 'file_digest') throw new ReaderError('invalid_transfer');
      const sha256 = await this.digest(resource);
      this.assertCurrent(resource);
      const { version, byteLength } = resource.anchor!.file!;
      return { ...this.reply(frame, scope), type: 'file_digest_result', transfer_id: resource.transferId,
        file_version: version, byte_length: byteLength, sha256 };
    } catch (error) { return this.failure(frame, scope, error); }
  }

  private find(transferId: string, scope: FileScope): Resource | undefined {
    return [...this.resources].find(item => item.transferId === transferId && item.scope && scopeKey(item.scope) === scopeKey(scope));
  }

  current(transferId: string, scope: FileScope): boolean {
    const resource = this.find(transferId, scope);
    if (!resource?.ready) return false;
    try {
      this.assertCurrent(resource);
      return currentFilePath(resource.path!, resource.stat!);
    } catch { return false; }
  }

  private async open(frame: OpenRequest, scope: FileScope): Promise<Opened> {
    const key = `${scopeKey(scope)}:${JSON.stringify(frame.id)}`;
    const existing = this.opens.get(key);
    const source = requestSource(frame);
    if (existing) return await this.replay(existing, source, frame.resume_anchor);
    const resumed = frame.resume_anchor === undefined ? undefined : this.anchors.get(frame.resume_anchor, scope, source);
    if (frame.resume_anchor !== undefined && !resumed) throw new ReaderError('invalid_transfer');
    const previous = resumed?.transferId;
    // 满额时先停同锚的旧句柄，仍等实际关闭归还账本；不占用第九个名额。
    if (previous && (this.resources.size >= this.maxResources || processLeases.size >= DEFAULT_MAX_RESOURCES)) {
      const old = this.find(previous, scope);
      if (!old) throw new ReaderError('busy');
      this.invalidate(old, 'invalid_transfer', true);
      if (old.active) throw new ReaderError('busy');
      await this.cleanup(old);
      if (this.resources.has(old)) throw new ReaderError('busy');
      return await this.open(frame, scope);
    }
    const resource = this.reserve(scope, key, source);
    resource.requestedAnchor = frame.resume_anchor;
    resource.pending = this.openTask(resource, frame, scope, resumed, previous);
    const response = await this.waitFor(resource, resource.pending);
    this.assertCurrent(resource);
    return response;
  }

  private async replay(resource: Resource, source: FileSource, resumeAnchor: string | undefined): Promise<Opened> {
    if (!sameSource(resource.source, source) || resource.requestedAnchor !== resumeAnchor) throw new ReaderError('invalid_transfer');
    this.assertCurrent(resource);
    try {
      const response = await this.waitFor(resource, resource.pending!);
      await this.waitFor(resource, this.eligible(resource));
      this.assertCurrent(resource);
      resource.lastUsed = Date.now();
      this.schedule();
      return response;
    } catch (error) {
      this.invalidate(resource, errorCode(error));
      if (!resource.active && !resource.closeFailed) void this.cleanup(resource);
      throw error;
    }
  }

  private async openTask(resource: Resource, frame: OpenRequest, scope: FileScope,
    resumed: ResumeAnchor | undefined, previous: string | undefined): Promise<Opened> {
    try {
      if (!resumed) {
        resource.anchor = this.anchors.reserve(scope, resource.source!, resource.transferId);
        if (!resource.anchor) throw new ReaderError('busy');
      }
      await this.eligible(resource);
      if (resumed && !matchesBranch(resumed.file!.branch, resource.expected!.branch)) {
        this.dropResume(resumed, previous!, scope);
        throw new ReaderError('invalid_transfer');
      }
      this.assertCurrent(resource);
      const opened = await openSourceFile(resource.path!, { resolveLinks: false, maxBytes: FILE_MAX_BYTES });
      // 迟到句柄必须先入账，再检查失效，不能由 Promise.race 丢失所有权。
      resource.handle = opened.handle; resource.stat = opened.stat;
      this.assertCurrent(resource);
      // 附件磁盘名经过安全处理，展示与类型推断使用上传时的原文件名。
      const fileName = resource.expected?.fileName ?? basename(opened.path);
      if (!fileName || fileName.length > 255 || /\p{Cc}/u.test(fileName)) throw new FileAccessError('not_available');
      const expectedBytes = resource.expected?.byteLength;
      if (expectedBytes !== undefined && Number(opened.stat.size) !== expectedBytes) throw new FileAccessError('file_changed');
      const byteLength = Number(opened.stat.size);
      const version = fileVersion(opened.stat);
      if (resumed && (resumed.file!.version !== version || resumed.file!.byteLength !== byteLength)) {
        throw new FileAccessError('file_changed');
      }
      const inspection = await this.checked(resource, () => inspectFile(opened.handle, byteLength, fileName, resource.source?.kind));
      await this.verify(resource);
      await this.eligible(resource);
      this.assertCurrent(resource);
      if (resumed) {
        const cached = resumed.file!.sha256;
        if (resource.source?.kind === 'attachment' && cached !== undefined && cached !== resource.expected?.sha256) {
          throw new FileAccessError('file_changed');
        }
        if (!this.anchors.replace(resumed, previous!, resource.transferId)) throw new ReaderError('invalid_transfer');
        resource.anchor = resumed;
        this.retire(previous!, scope);
      } else {
        const branch = resource.expected?.branch;
        resource.anchor!.file = { version, byteLength, ...(branch && { branch: { identity: branch.identity, leaf: branch.leaf } }) };
      }
      resource.ready = true;
      return { ...this.reply(frame, scope), type: 'file_opened', ...replySource(resource.source!),
        transfer_id: resource.transferId, resume_anchor: resource.anchor!.id, file_version: version, file_name: fileName,
        byte_length: byteLength, mime_type: inspection.mimeType, preview: inspection.preview };
    } catch (error) {
      if (error instanceof FileAccessError && error.handle) { resource.handle = error.handle; resource.closeFailed = true; }
      const code = errorCode(error);
      if (resumed && code === 'file_changed') this.dropResume(resumed, previous!, scope);
      this.invalidate(resource, code);
      throw error;
    } finally { await this.finish(resource); }
  }

  private retire(transferId: string, scope: FileScope): void {
    const old = this.find(transferId, scope);
    if (!old) return;
    this.invalidate(old);
    if (!old.active) void this.cleanup(old);
  }

  private dropResume(anchor: ResumeAnchor, transferId: string, scope: FileScope): void {
    this.anchors.drop(anchor, transferId);
    this.retire(transferId, scope);
  }

  private verify(resource: Resource): Promise<void> {
    return verifyFile(resource.handle!, resource.path!, resource.stat!, operation => this.checked(resource, operation));
  }

  private enqueue<T>(resource: Resource, operation: () => Promise<T>): Promise<T> {
    this.assertCurrent(resource);
    if (!resource.ready) throw new ReaderError('invalid_transfer');
    if (resource.jobs.length + Number(resource.active) >= MAX_IN_FLIGHT) throw new ReaderError('busy');
    return new Promise<T>((resolve, reject) => {
      resource.jobs.push({ cancel: reject, run: async () => {
        try { resolve(await operation()); }
        catch (error) { this.invalidate(resource, errorCode(error)); reject(error); }
      } });
      this.startNext(resource);
    });
  }

  private startNext(resource: Resource): void {
    if (resource.active || resource.abort.signal.aborted) return;
    const job = resource.jobs.shift();
    if (!job) return;
    resource.active = true;
    resource.running = job;
    this.schedule();
    void job.run().then(async () => {
      resource.running = undefined;
      await this.finish(resource);
      this.startNext(resource);
    });
  }

  async readRange(frame: RangeRequest, scope: FileScope): Promise<RangeResult> {
    try {
      const { offset, length } = frame;
      const resource = this.find(frame.transfer_id, scope);
      // 前一项核验失败时句柄可能仍在异步关闭；新请求不能继承上一项的错误或数据。
      if (!resource?.ready || resource.abort.signal.aborted) throw new ReaderError('invalid_transfer');
      this.assertCurrent(resource);
      const anchor = resource.anchor!;
      const file = anchor.file!;
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > FILE_BLOCK_BYTES
        || length > file.byteLength - offset) throw new ReaderError('offset_mismatch');
      if (resource.source?.kind === 'attachment' && (!file.sha256 || file.sha256 !== resource.expected?.sha256)) {
        throw new ReaderError('permission_denied');
      }
      const result = await this.enqueue(resource, async () => {
        // 同一安全句柄按位置读；进出队列及每次实际 I/O 都不继承过期授权。
        await this.eligible(resource);
        await this.verify(resource);
        const bytes = Buffer.alloc(length);
        await this.readExactly(resource, bytes, length, offset);
        await this.verify(resource);
        await this.eligible(resource);
        this.assertCurrent(resource);
        this.anchors.progress(anchor, resource.transferId);
        return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
      });
      this.assertCurrent(resource);
      return result;
    } catch (error) { return { code: errorCode(error) }; }
  }

  private async digest(resource: Resource): Promise<string> {
    const task = this.enqueue(resource, () => this.digestTask(resource));
    const timer = setTimeout(() => this.invalidate(resource, 'io_error', true), DIGEST_TIMEOUT_MS);
    timer.unref?.();
    try { return await task; }
    finally { clearTimeout(timer); }
  }

  private async digestTask(resource: Resource): Promise<string> {
    await this.eligible(resource);
    await this.verify(resource);
    const file = resource.anchor!.file!;
    const expected = resource.expected?.sha256;
    if (resource.source?.kind === 'attachment' && !expected) throw new ReaderError('permission_denied');
    if (file.sha256) {
      if (expected !== undefined && expected !== file.sha256) throw new FileAccessError('file_changed');
      await this.eligible(resource);
      return file.sha256;
    }
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(Math.min(FILE_BLOCK_BYTES, file.byteLength));
    for (let offset = 0; offset < file.byteLength; offset += buffer.length) {
      const length = Math.min(buffer.length, file.byteLength - offset);
      await this.readExactly(resource, buffer, length, offset);
      hash.update(buffer.subarray(0, length));
    }
    await this.verify(resource);
    await this.eligible(resource);
    this.assertCurrent(resource);
    const sha256 = hash.digest('hex');
    if (expected !== undefined && sha256 !== expected) throw new FileAccessError('file_changed');
    file.sha256 = sha256;
    return sha256;
  }

  private async readExactly(resource: Resource, buffer: Buffer, length: number, offset: number): Promise<void> {
    for (let count = 0; count < length;) {
      const remaining = length - count;
      const { bytesRead } = await this.checked(resource, () => resource.handle!.read(buffer, count, remaining, offset + count));
      if (!bytesRead) throw new FileAccessError('file_changed');
      if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > remaining) throw new FileAccessError('io_error');
      count += bytesRead;
    }
  }

  async inspectForPublication(path: string, options: PublicationInspectionOptions = {}): Promise<PublicationInspection> {
    if (options.signal?.aborted) throw new ReaderError('invalid_transfer');
    const resource = this.reserve();
    const publication: NonNullable<Resource['publication']> = { extracting: false };
    resource.publication = publication;
    const cancel = () => this.invalidate(resource);
    options.signal?.addEventListener('abort', cancel, { once: true });
    const task = publication.inspection = this.inspectTask(resource, path, options.poster);
    try {
      return await this.waitFor(resource, task);
    } catch (error) {
      // 普通文件 I/O 沿用可提前取消的语义；已启动工具时先等待它退出并关闭父句柄。
      if (publication.extracting) await task.catch(() => undefined);
      throw error;
    } finally { options.signal?.removeEventListener('abort', cancel); }
  }

  private async inspectTask(resource: Resource, path: string, options: PublicationInspectionOptions['poster']): Promise<PublicationInspection> {
    try {
      this.assertCurrent(resource);
      const opened = await openSourceFile(path, { resolveLinks: true, maxBytes: FILE_MAX_BYTES });
      resource.handle = opened.handle; resource.path = opened.path; resource.stat = opened.stat;
      this.assertCurrent(resource);
      const fileName = basename(opened.path);
      if (!fileName || fileName.length > 255 || /\p{Cc}/u.test(fileName)) throw new FileAccessError('not_available');
      const byteLength = Number(opened.stat.size);
      const inspection = await this.checked(resource, () => inspectFile(opened.handle, byteLength, fileName, 'publication'));
      const video = inspection.mimeType === 'video/mp4' && options
        ? await this.inspectPoster(resource, path, byteLength, options) : undefined;
      await this.verify(resource);
      if (resource.publication?.extracting) await this.verifyRequestedPath(resource, path);
      await this.checked(resource, () => this.closeHandle(resource));
      return { sourcePath: opened.path, fileName, mimeType: inspection.mimeType, byteLength, ...video };
    } catch (error) {
      if (error instanceof FileAccessError && error.handle) { resource.handle = error.handle; resource.closeFailed = true; }
      this.invalidate(resource, errorCode(error));
      throw error;
    } finally { await this.finish(resource); }
  }

  private async verifyRequestedPath(resource: Resource, path: string): Promise<void> {
    const canonical = await this.checked(resource, () => realpath(path).catch(() => undefined));
    if (canonical !== resource.path) throw new FileAccessError('file_changed');
  }

  private async inspectPoster(resource: Resource, path: string, byteLength: number,
    options: NonNullable<PublicationInspectionOptions['poster']>): Promise<PublicationPosterInspection | undefined> {
    const roots = await this.checked(resource, async () => {
      try {
        return { agentDir: canonicalizeDirectory(options.roots.agentDir, 'permission_denied'), dataRoot: await realpath(options.roots.dataRoot) };
      }
      catch { return undefined; }
    });
    if (!roots) return undefined;
    try {
      // 引用本身和规范目标都须可公开；不能确认时仍允许沿用原引用发布流程。
      assertPublicSource(path, options.roots);
      assertPublicSource(path, roots);
      assertPublicSource(resource.path!, roots);
    } catch (error) {
      if (error instanceof FileAccessError && error.code === 'permission_denied') return undefined;
      throw error;
    }
    const publication = resource.publication!;
    const signal = resource.abort.signal;
    const tools = await this.checked(resource, () => discoverPosterTools(options.workerPath, options.projectDirs, process.platform, signal));
    if (!tools.ffmpeg) return tools.missingTool === 'ffmpeg' ? { missingPosterTool: tools.missingTool } : undefined;
    await this.verify(resource);
    await this.verifyRequestedPath(resource, path);
    publication.extracting = true;
    const poster = await this.checked(resource, () => extractVideoPoster(resource.handle!, byteLength, tools, signal));
    if (!poster) return undefined;
    return { poster, ...(tools.missingTool === 'ffprobe' && { missingPosterTool: tools.missingTool }) };
  }

  async closeWhere(predicate: (scope: FileScope, source: FileSource) => boolean): Promise<void> {
    this.anchors.closeWhere(predicate);
    const matches = [...this.resources].filter(resource => resource.scope && resource.source && predicate({ ...resource.scope }, resource.source));
    for (const resource of matches) this.invalidate(resource);
    await Promise.all(matches.filter((resource) => !resource.active).map((resource) => this.cleanup(resource)));
  }

  /** Owner 被撤销或链路失效时只清理其名下传输；同 Worker 的其他 Owner 不受影响。 */
  async cancelOwner(ownerId: string): Promise<void> {
    await this.closeWhere((scope) => scope.ownerId === ownerId);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const resources = [...this.resources];
    for (const resource of resources) this.invalidate(resource, 'invalid_transfer', true);
    await Promise.all(resources.map(resource => {
      if (!resource.active) return this.cleanup(resource);
      if (resource.publication?.extracting) return resource.publication.inspection?.catch(() => undefined);
    }));
  }
}

class ReaderError extends Error {
  constructor(readonly code: FileErrorCode) { super(code); }
}
