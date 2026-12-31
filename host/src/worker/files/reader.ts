import { createHash, randomUUID, type Hash } from 'node:crypto';
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, parse } from 'node:path';
import { FILE_CHUNK_BYTES, FILE_MAX_BYTES, type AttachmentPreview, type ClientFrame, type FileErrorCode, type FileReference, type ServerFrame } from '@pi-air/protocol/session';
import { inspectFile } from './content-type.js';
import { discoverPosterTools, type PosterTool } from './poster-tools.js';
import { canonicalizeDirectory } from '../../daemon/supervisor-paths.js';
import { assertPublicSource, type PrivateRoots } from './reference.js';
import { FileAccessError, openSourceFile } from './safe-open.js';
import { extractVideoPoster } from './video-poster.js';

export type FileScope = {
  ownerId: string; channelId: string; deviceId: string; slotId: string; projectId: string; sessionId: string; aclRevision: number;
};
type OpenType = 'file_open' | 'file_attachment_open' | 'file_reference_open';
type Request = Extract<ClientFrame, { type: OpenType | 'file_read' | 'file_close' }>;
type OpenRequest = Extract<Request, { type: OpenType }>;
type Response = Extract<ServerFrame, { type: 'file_opened' | 'file_chunk' | 'file_closed' | 'file_error' }>;
export type FileSource = { kind: 'publication' | 'attachment'; id: string } | { kind: 'reference'; reference: FileReference };
/** 附件来源另带上传时记录的名称、长度和摘要；发布文件只有源路径。 */
export type ResolvedFile = {
  sourcePath: string; fileName?: string; byteLength?: number; sha256?: string;
  recheck?: () => Promise<void>;
};
export type AuthorizedFile = ResolvedFile & { recheck: () => Promise<void> };
type Options = {
  resolve: (scope: FileScope, source: FileSource) => AuthorizedFile | null | Promise<AuthorizedFile | null>;
  isCurrent: (scope: FileScope) => boolean;
  idleMs?: number;
  maxResources?: number;
  chunkBytes?: number;
};
type PublicationPosterInspection = { poster?: AttachmentPreview; missingPosterTool?: PosterTool };
export type PublicationInspection = PublicationPosterInspection & {
  sourcePath: string; fileName: string; mimeType: string; byteLength: number;
};
export type PublicationInspectionOptions = {
  signal?: AbortSignal;
  poster?: { roots: PrivateRoots; workerPath?: string; projectDirs: readonly string[] };
};
type Resource = {
  scope?: FileScope; key?: string; source?: FileSource; expected?: AuthorizedFile; transferId: string; lease: symbol;
  path?: string; stat?: BigIntStats; handle?: FileHandle; hash: Hash; offset: number;
  invalid: boolean; active: boolean; lastUsed: number; pending?: Promise<Response>;
  cancelled: Promise<never>; cancel: (code: FileErrorCode) => void; closing?: Promise<void>; closeFailed?: boolean; retryAt?: number;
  publication?: { abort: AbortController; inspection?: Promise<PublicationInspection>; extracting: boolean };
};
const DEFAULT_IDLE_MS = 30_000;
const DEFAULT_MAX_RESOURCES = 8;
// reload 后仍持有的资源继续占额；共享账本只存租约，不复用实例回调或 scope。
const RESOURCE_LEDGER = Symbol.for('pi-air:file-reader:resource-leases');
const processState = globalThis as typeof globalThis & { [key: symbol]: Set<symbol> | undefined };
const processLeases = processState[RESOURCE_LEDGER] ??= new Set<symbol>();

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs && a.mode === b.mode && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function errorCode(error: unknown): FileErrorCode {
  return error instanceof FileAccessError ? error.code : 'io_error';
}
function requestSource(frame: OpenRequest): FileSource {
  switch (frame.type) {
    case 'file_open': return { kind: 'publication', id: frame.publication_id };
    case 'file_attachment_open': return { kind: 'attachment', id: frame.attachment_id };
    case 'file_reference_open': return { kind: 'reference', reference: { ...frame.reference } };
  }
}
function sameSource(a: FileSource | undefined, b: FileSource): boolean {
  if (a?.kind !== b.kind) return false;
  if (a.kind === 'reference' && b.kind === 'reference') {
    return a.reference.event_id === b.reference.event_id && a.reference.block_index === b.reference.block_index
      && a.reference.offset === b.reference.offset;
  }
  return 'id' in a && 'id' in b && a.id === b.id;
}
function replySource(source: FileSource, stat: BigIntStats) {
  if (source.kind === 'reference') {
    // 与 sameFile 使用相同的身份和变化证据；不发送路径、原始属性，也不为核验再读一遍文件。
    const identity = [stat.dev, stat.ino, stat.birthtimeNs, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    return { reference: source.reference, file_version: createHash('sha256').update(identity).digest('hex') };
  }
  return source.kind === 'publication' ? { publication_id: source.id } : { attachment_id: source.id };
}
function scopeKey(scope: FileScope): string {
  return JSON.stringify([scope.deviceId, scope.ownerId, scope.channelId, scope.projectId, scope.slotId, scope.sessionId, scope.aclRevision]);
}

/** 所有异步任务共享额度；失效不等于内核 I/O 已停止或句柄已关闭。 */
export class FileReaderRuntime {
  private readonly resources = new Set<Resource>();
  private readonly opens = new Map<string, Resource>();
  private readonly idleMs: number;
  private readonly maxResources: number;
  private readonly chunkBytes: number;
  private timer?: ReturnType<typeof setTimeout>;
  private timerDeadline?: number;
  private disposed = false;

  constructor(private readonly options: Options) {
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.maxResources = options.maxResources ?? DEFAULT_MAX_RESOURCES;
    this.chunkBytes = options.chunkBytes ?? FILE_CHUNK_BYTES;
    if (!Number.isInteger(this.chunkBytes) || this.chunkBytes < 1 || this.chunkBytes > FILE_CHUNK_BYTES
      || !Number.isFinite(this.idleMs) || this.idleMs <= 0 || !Number.isInteger(this.maxResources)
      || this.maxResources < 1 || this.maxResources > DEFAULT_MAX_RESOURCES) throw new Error('invalid reader limits');
  }

  get resourceCount(): number { return this.resources.size; }

  private reserve(scope?: FileScope, key?: string, source?: FileSource): Resource {
    if (this.disposed) throw new FileAccessError('not_available');
    if (this.resources.size >= this.maxResources || processLeases.size >= DEFAULT_MAX_RESOURCES) throw new ReaderError('busy');
    let reject!: (error: Error) => void;
    const cancelled = new Promise<never>((_, failure) => { reject = failure; });
    // 没有请求等待的 idle 取消也不能制造 unhandled rejection。
    void cancelled.catch(() => undefined);
    const resource: Resource = {
      scope: scope && { ...scope }, key, source, transferId: randomUUID(), lease: Symbol(), hash: createHash('sha256'),
      offset: 0, invalid: false, active: true, lastUsed: Date.now(), cancelled,
      cancel: (code) => reject(new ReaderError(code)),
    };
    processLeases.add(resource.lease);
    this.resources.add(resource);
    if (key) this.opens.set(key, resource);
    this.schedule();
    return resource;
  }

  private schedule(): void {
    const deadline = this.resources.size ? Math.min(...[...this.resources].map((resource) => resource.invalid
      ? resource.retryAt! : resource.lastUsed + this.idleMs)) : undefined;
    if (this.timer && this.timerDeadline === deadline) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.timerDeadline = deadline;
    if (deadline === undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.timerDeadline = undefined;
      const now = Date.now();
      for (const resource of this.resources) {
        if (resource.invalid ? resource.retryAt! <= now : resource.lastUsed + this.idleMs <= now) {
          this.invalidate(resource);
          // 失效且底层 I/O 未结束或关闭失败时，不能按已过期 idle deadline 忙循环。
          resource.retryAt = now + this.idleMs;
          if (!resource.active) void this.cleanup(resource);
        }
      }
      this.schedule();
    }, Math.max(1, deadline - Date.now()));
    this.timer.unref?.();
  }

  private invalidate(resource: Resource, code: FileErrorCode = 'invalid_transfer'): void {
    resource.invalid = true;
    resource.retryAt ??= Date.now() + this.idleMs;
    resource.cancel(code);
    resource.publication?.abort.abort();
  }

  private assertCurrent(resource: Resource): void {
    if (resource.invalid || this.disposed || (resource.scope && !this.options.isCurrent(resource.scope))) {
      throw new ReaderError('invalid_transfer');
    }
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
    const path = resource.path!;
    try {
      const current = lstatSync(path, { bigint: true });
      if (current.isFile() && sameFile(resource.stat!, current) && realpathSync.native(path) === path) return;
    } catch { /* 路径失效与文件替换对外给出同一稳定错误。 */ }
    throw new FileAccessError('file_changed');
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
      if (resource.invalid) this.schedule();
      throw error;
    }
    finally { resource.closing = undefined; }
  }

  private async cleanup(resource: Resource): Promise<void> {
    try { await this.closeHandle(resource); } catch { /* 保留真实句柄和额度，下次取消/idle/dispose 重试。 */ }
    this.release(resource);
    this.schedule();
  }

  private async finish(resource: Resource): Promise<void> {
    resource.active = false;
    resource.lastUsed = Date.now();
    if (resource.invalid && !resource.closeFailed) await this.cleanup(resource);
    else this.release(resource);
    this.schedule();
  }

  private reply(frame: Request, scope: FileScope) {
    return { protocol_version: 2 as const, target_channel_id: scope.channelId, session_id: scope.sessionId, in_reply_to: frame.id };
  }

  private failure(frame: Request, scope: FileScope, error: unknown): Response {
    const code = error instanceof ReaderError ? error.code : errorCode(error);
    return { ...this.reply(frame, scope), type: 'file_error', code,
      ...('transfer_id' in frame ? { transfer_id: frame.transfer_id } : {}) };
  }

  async handle(frame: Request, suppliedScope: FileScope): Promise<Response> {
    const scope = { ...suppliedScope };
    try {
      if (this.disposed || !this.options.isCurrent(scope)) throw new ReaderError('invalid_transfer');
      if (frame.type === 'file_open' || frame.type === 'file_attachment_open' || frame.type === 'file_reference_open') {
        return await this.open(frame, scope);
      }
      const resource = [...this.resources].find((item) => item.transferId === frame.transfer_id
        && item.scope && scopeKey(item.scope) === scopeKey(scope));
      if (!resource) throw new ReaderError('invalid_transfer');
      if (frame.type === 'file_close') {
        this.invalidate(resource);
        if (resource.active) throw new ReaderError('busy');
        await this.closeHandle(resource);
        this.release(resource);
        if (this.disposed || !this.options.isCurrent(scope)) throw new ReaderError('invalid_transfer');
        return { ...this.reply(frame, scope), type: 'file_closed', transfer_id: frame.transfer_id };
      }
      this.assertCurrent(resource);
      if (resource.active) throw new ReaderError('busy');
      if (frame.offset !== resource.offset) throw new ReaderError('offset_mismatch');
      resource.active = true;
      resource.lastUsed = Date.now();
      this.schedule();
      const response = await Promise.race([this.readTask(resource, frame, scope), resource.cancelled]);
      if (response.type !== 'file_error') this.assertCurrent(resource);
      return response;
    } catch (error) { return this.failure(frame, scope, error); }
  }

  private async open(frame: OpenRequest, scope: FileScope): Promise<Response> {
    const key = `${scopeKey(scope)}:${JSON.stringify(frame.id)}`;
    const existing = this.opens.get(key);
    const source = requestSource(frame);
    if (existing) {
      if (!sameSource(existing.source, source)) throw new ReaderError('invalid_transfer');
      this.assertCurrent(existing);
      // 所有来源都只在原 openTask 中取得一次句柄；openResponse 仍逐次核验分支和磁盘版本。
      return this.openResponse(existing, existing.pending!);
    }
    const resource = this.reserve(scope, key, source);
    resource.pending = this.openTask(resource, frame, scope);
    return this.openResponse(resource, resource.pending);
  }

  private async openResponse(resource: Resource, pending: Promise<Response>): Promise<Response> {
    try {
      const response = await Promise.race([pending, resource.cancelled]);
      if (response.type !== 'file_error') {
        await Promise.race([this.eligible(resource), resource.cancelled]);
        this.assertCurrent(resource);
      }
      resource.lastUsed = Date.now();
      this.schedule();
      return response;
    } catch (error) {
      this.invalidate(resource, error instanceof ReaderError ? error.code : errorCode(error));
      if (!resource.active && !resource.closeFailed) void this.cleanup(resource);
      throw error;
    }
  }

  private async openTask(resource: Resource, frame: OpenRequest, scope: FileScope): Promise<Response> {
    try {
      await this.eligible(resource);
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
      if (resource.expected?.sha256 && opened.stat.size > this.chunkBytes) {
        await this.verifyAttachment(resource, Number(opened.stat.size), resource.expected.sha256);
      }
      const inspection = await this.checked(resource, () => inspectFile(opened.handle, Number(opened.stat.size), fileName));
      await this.verify(resource);
      this.assertCurrent(resource);
      return { ...this.reply(frame, scope), type: 'file_opened', ...replySource(resource.source!, opened.stat),
        transfer_id: resource.transferId, file_name: fileName, byte_length: Number(opened.stat.size),
        mime_type: inspection.mimeType, preview: inspection.preview };
    } catch (error) {
      if (error instanceof FileAccessError && error.handle) { resource.handle = error.handle; resource.closeFailed = true; }
      this.invalidate(resource, error instanceof ReaderError ? error.code : errorCode(error));
      return this.failure(frame, scope, error);
    } finally { await this.finish(resource); }
  }

  /** 多块附件必须在交付第一块前排除同名、同长度但摘要不符的替换件。 */
  private async verifyAttachment(resource: Resource, size: number, expected: string): Promise<void> {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(FILE_CHUNK_BYTES);
    for (let position = 0; position < size;) {
      const { bytesRead } = await this.checked(resource, () => resource.handle!.read(buffer, 0,
        Math.min(buffer.length, size - position), position));
      if (!bytesRead) throw new FileAccessError('file_changed');
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    if (hash.digest('hex') !== expected) throw new FileAccessError('file_changed');
  }

  private async verify(resource: Resource): Promise<void> {
    const current = await this.checked(resource, () => resource.handle!.stat({ bigint: true }));
    if (!sameFile(resource.stat!, current)) throw new FileAccessError('file_changed');
    // 对父路径逐层拒绝后来引入的链接；同一句柄属性检查不能替代路径身份检查。
    let parent = dirname(resource.path!);
    const root = parse(parent).root;
    while (true) {
      const stat = await this.checked(resource, () => lstat(parent, { bigint: true }));
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new FileAccessError('file_changed');
      if (parent === root) break;
      parent = dirname(parent);
    }
    try {
      const atPath = await this.checked(resource, () => lstat(resource.path!, { bigint: true }));
      if (atPath.isSymbolicLink() || !sameFile(resource.stat!, atPath)) throw new FileAccessError('file_changed');
      const canonical = await this.checked(resource, () => realpath(resource.path!));
      if (canonical !== resource.path) throw new FileAccessError('file_changed');
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(String(error.code))) {
        throw new FileAccessError('file_changed');
      }
      throw error;
    }
  }

  private async readTask(resource: Resource, frame: Extract<Request, { type: 'file_read' }>, scope: FileScope): Promise<Response> {
    try {
      // 来源资格在请求入口和响应出口重查；底层 I/O 仍逐次检查 scope 和磁盘身份。
      await this.eligible(resource);
      const response = await this.read(resource, frame, scope);
      if (response.type !== 'file_error') await this.eligible(resource);
      return response;
    } catch (error) {
      this.invalidate(resource, error instanceof ReaderError ? error.code : errorCode(error));
      return this.failure(frame, scope, error);
    } finally { await this.finish(resource); }
  }

  private async read(resource: Resource, frame: Extract<Request, { type: 'file_read' }>, scope: FileScope): Promise<Response> {
    try {
      await this.verify(resource);
      const total = Number(resource.stat!.size);
      const data = Buffer.alloc(Math.min(this.chunkBytes, total - resource.offset));
      let count = 0;
      while (count < data.length) {
        const result = await this.checked(resource, () => resource.handle!.read(data, count, data.length - count, resource.offset + count));
        if (!result.bytesRead) throw new FileAccessError('file_changed');
        count += result.bytesRead;
      }
      await this.verify(resource);
      resource.hash.update(data);
      resource.offset += data.length;
      const common = { ...this.reply(frame, scope), type: 'file_chunk' as const, transfer_id: resource.transferId,
        offset: frame.offset, data_base64: data.toString('base64') };
      if (resource.offset !== total) return { ...common, final: false };
      const sha256 = resource.hash.digest('hex');
      // 附件原件须与上传记录一致；被 Pi 或用户改动后不交付改动后的内容。
      if (resource.expected?.sha256 !== undefined && sha256 !== resource.expected.sha256) throw new FileAccessError('file_changed');
      await this.checked(resource, () => this.closeHandle(resource));
      this.assertCurrent(resource);
      return { ...common, final: true, total_bytes: total, sha256 };
    } catch (error) {
      this.invalidate(resource, error instanceof ReaderError ? error.code : errorCode(error));
      return this.failure(frame, scope, error);
    }
  }

  async inspectForPublication(path: string, options: PublicationInspectionOptions = {}): Promise<PublicationInspection> {
    if (options.signal?.aborted) throw new ReaderError('invalid_transfer');
    const resource = this.reserve();
    const publication: NonNullable<Resource['publication']> = { abort: new AbortController(), extracting: false };
    resource.publication = publication;
    const cancel = () => this.invalidate(resource);
    options.signal?.addEventListener('abort', cancel, { once: true });
    const task = publication.inspection = this.inspectTask(resource, path, options.poster);
    try {
      return await Promise.race([task, resource.cancelled]);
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
      const inspection = await this.checked(resource, () => inspectFile(opened.handle, byteLength, fileName));
      const video = inspection.mimeType === 'video/mp4' && options
        ? await this.inspectPoster(resource, path, byteLength, options) : undefined;
      await this.verify(resource);
      if (resource.publication?.extracting) await this.verifyRequestedPath(resource, path);
      await this.checked(resource, () => this.closeHandle(resource));
      return { sourcePath: opened.path, fileName, mimeType: inspection.mimeType, byteLength, ...video };
    } catch (error) {
      if (error instanceof FileAccessError && error.handle) { resource.handle = error.handle; resource.closeFailed = true; }
      this.invalidate(resource, error instanceof ReaderError ? error.code : errorCode(error));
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
    const signal = publication.abort.signal;
    const tools = await this.checked(resource, () => discoverPosterTools(options.workerPath, options.projectDirs, process.platform, signal));
    if (!tools.ffmpeg) return tools.missingTool === 'ffmpeg' ? { missingPosterTool: tools.missingTool } : undefined;
    await this.verify(resource);
    await this.verifyRequestedPath(resource, path);
    publication.extracting = true;
    const poster = await this.checked(resource, () => extractVideoPoster(resource.handle!, byteLength, tools, signal));
    if (!poster) return undefined;
    return { poster, ...(tools.missingTool === 'ffprobe' && { missingPosterTool: tools.missingTool }) };
  }

  async closeWhere(predicate: (scope: FileScope, source?: FileSource) => boolean): Promise<void> {
    const matches = [...this.resources].filter((resource) => resource.scope && predicate({ ...resource.scope }, resource.source));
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
    for (const resource of resources) this.invalidate(resource);
    await Promise.all(resources.map(resource => {
      if (!resource.active) return this.cleanup(resource);
      if (resource.publication?.extracting) return resource.publication.inspection?.catch(() => undefined);
    }));
  }
}

class ReaderError extends Error {
  constructor(readonly code: FileErrorCode) { super(code); }
}
