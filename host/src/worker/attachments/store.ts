import { createHash, randomUUID, type Hash } from "node:crypto";
import { constants } from "node:fs";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { dirname, resolve as resolvePath } from "node:path";
import {
  ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_IN_FLIGHT, ATTACHMENT_MAX_MESSAGE_BYTES, FILE_PREVIEW_MAX_BYTES, MAX_QUEUED_MESSAGES,
  attachmentDescriptorSchema, attachmentIdsSchema, idSchema,
  type AttachmentDescriptor,
} from "@pi-air/protocol/session";
import { isMp4File } from "../files/content-type.js";
import { AttachmentHolds } from "./holds.js";
import { DiskReservation } from "./reservations.js";
import { attachmentStoragePath, defaultAttachmentRoot } from "./storage-path.js";
import {
  assertDirectories, assertOwnedDirectory, assertRegularFile, createOwnedDirectory,
  createPrivateFile, ensurePrivateDirectory, removeOwnedDirectory, type OwnedDirectory,
} from "./safe-files.js";
import {
  AttachmentStoreError, nodeErrorHasCode, sameAttachmentScope, storeError,
  type AttachmentBeginInput, type AttachmentLease, type AttachmentScope, type AttachmentStoreOptions, type AttachmentUploadState,
} from "./types.js";

export { AttachmentStoreError } from "./types.js";
export type {
  AttachmentBeginInput, AttachmentLease, AttachmentScope, AttachmentStoreOptions, AttachmentStoreTestHooks, AttachmentUploadState,
} from "./types.js";

const DEFAULT_FREE_BYTES = 64 * 1024 * 1024;
const MAX_OWNER_PENDING = 20;
const MAX_GLOBAL_ACTIVE = 20;
const MAX_METADATA_RECORDS = 4096;
// 排队、回填与活跃上传共享存储，件数和字节独立限制（旧代清理失败也占用）。
const MAX_STORED_COUNT = 2 * MAX_QUEUED_MESSAGES * ATTACHMENT_MAX_COUNT + MAX_GLOBAL_ACTIVE;
const MAX_STORED_BYTES = 5000 * 1024 * 1024;

interface Tombstone {
  attachmentId?: string;
  scope: AttachmentScope;
  cancelled: true;
  received: number;
}

type RecordEntry = Upload | Tombstone;

function isUpload(entry: RecordEntry): entry is Upload {
  return "tail" in entry;
}

interface Upload {
  key: string;
  scope: AttachmentScope;
  input?: AttachmentBeginInput;
  descriptor?: AttachmentDescriptor;
  path?: string;
  directory?: OwnedDirectory;
  handle?: FileHandle;
  inode?: number;
  device?: number;
  reservation?: DiskReservation;
  hash: Hash;
  received: number;
  complete: boolean;
  cancelled: boolean;
  retained: boolean;
  transferred?: boolean;
  modified?: number;
  failure?: AttachmentStoreError;
  tail: Promise<void>;
  pending: number;
  receiving?: { timer: NodeJS.Timeout; keepsWorker: boolean };
  cleanupTask?: Promise<void>;
  discardRetry?: { scope: AttachmentScope; channelId: string };
  cleanupFailure?: AttachmentStoreError;
}

function freezeDescriptor(descriptor: AttachmentDescriptor): AttachmentDescriptor {
  if (descriptor.preview) Object.freeze(descriptor.preview);
  return Object.freeze(descriptor);
}

export class AttachmentStore {
  private readonly root: string;
  private readonly floor: bigint;
  private uploads = new Map<string, RecordEntry>();
  private byAttachment = new Map<string, Upload>();
  private readonly resources = new Set<Upload>();
  private readonly metadataLimit: number;
  private readonly storedBytesLimit: number;
  private readonly holds: AttachmentHolds;
  private readonly ownerPending = new Map<string, number>();
  private readonly ownerScopes = new Map<string, string>();
  private readonly cleanups = new Set<Promise<void>>();
  private lease?: AttachmentLease;
  private disposed = false;
  private disposing?: Promise<void>;

  constructor(private readonly options: AttachmentStoreOptions,
    private readonly receiving?: { idleMs: number; changed: () => void }) {
    if (!idSchema.safeParse(options.runtimeId).success ||
        !Number.isSafeInteger(options.minFreeBytes ?? DEFAULT_FREE_BYTES) ||
        (options.minFreeBytes ?? DEFAULT_FREE_BYTES) < 0) throw new AttachmentStoreError("invalid_upload");
    this.root = resolvePath(options.rootDir ?? defaultAttachmentRoot());
    this.floor = BigInt(options.minFreeBytes ?? DEFAULT_FREE_BYTES);
    this.metadataLimit = options.testHooks?.metadataLimit ?? MAX_METADATA_RECORDS;
    this.storedBytesLimit = options.testHooks?.storedBytesLimit ?? MAX_STORED_BYTES;
    if (!Number.isSafeInteger(this.metadataLimit) || this.metadataLimit < 1 || this.metadataLimit > MAX_METADATA_RECORDS ||
        !Number.isSafeInteger(this.storedBytesLimit) || this.storedBytesLimit < 1 || this.storedBytesLimit > MAX_STORED_BYTES) {
      throw new AttachmentStoreError("invalid_upload");
    }
    this.holds = new AttachmentHolds(this.metadataLimit, (id, pendingDraft) => {
      const upload = this.byAttachment.get(id);
      if (!upload || upload.retained) return;
      // 最后一条消息已离队；余下的回填只能用其自身的权限，不能沿用原上传权限。
      upload.cancelled = true;
      if (!pendingDraft) void this.scheduleCleanup(upload);
    });
  }

  leaseFor(sessionId: string): AttachmentLease {
    if (this.disposed || !idSchema.safeParse(sessionId).success) throw new AttachmentStoreError("invalid_scope");
    if (this.lease?.sessionId !== sessionId) this.resetScope(sessionId);
    return this.lease!;
  }

  scopeFor(sessionId: string, ownerId: string): AttachmentScope {
    if (!idSchema.safeParse(ownerId).success) throw new AttachmentStoreError("invalid_scope");
    const lease = this.leaseFor(sessionId);
    let uploadScope = this.ownerScopes.get(ownerId);
    if (uploadScope === undefined) {
      uploadScope = randomUUID();
      this.ownerScopes.set(ownerId, uploadScope);
    }
    return { ...lease, ownerId, uploadScope };
  }

  resetScope(sessionId: string): void {
    if (this.disposed || !idSchema.safeParse(sessionId).success) throw new AttachmentStoreError("invalid_scope");
    this.ownerScopes.clear();
    this.holds.clear();
    this.lease = Object.freeze({ sessionId, leaseId: randomUUID() });
    this.uploads = new Map();
    this.byAttachment = new Map();
    // 索引只覆盖当前租约；此前失败的清理仍在资源集合中，后续 reset 也须重试。
    for (const entry of this.resources) void this.cancelUpload(entry).catch(() => undefined);
  }

  get receivingBusy(): boolean {
    for (const upload of this.resources) if (upload.receiving?.keepsWorker) return true;
    return false;
  }

  private stopReceiving(upload: Upload): void {
    clearTimeout(upload.receiving?.timer);
    upload.receiving = undefined;
  }

  private settleReceiving(upload: Upload, operation: () => Promise<AttachmentUploadState>, started = false): Promise<AttachmentUploadState> {
    return this.enqueue(upload, async () => {
      const before = upload.received;
      try {
        const state = await operation();
        if (state.status === "complete") this.stopReceiving(upload);
        else if (state.status === "receiving" && !upload.cancelled && this.receiving && (started || upload.received > before)) {
          // 状态查询、重复 begin 和已校验的旧块都不延长窗口。
          this.stopReceiving(upload);
          const timer = setTimeout(() => void this.expireReceiving(upload, timer), this.receiving.idleMs).unref();
          upload.receiving = { timer, keepsWorker: true };
        }
        return state;
      } catch (error) {
        // 失败待重试不阻止回收；原截止点仍负责释放部分文件。
        if (upload.receiving) upload.receiving.keepsWorker = false;
        throw error;
      }
    });
  }

  private async expireReceiving(upload: Upload, timer: NodeJS.Timeout): Promise<void> {
    // 与已入队的写入、finish 串行；结算若有进展或已完成，旧计时器不能取消新状态。
    const expired = await this.enqueue(upload, async () => {
      if (upload.receiving?.timer !== timer || upload.cancelled || upload.complete ||
          this.uploads.get(upload.key) !== upload) return false;
      upload.cancelled = true;
      return true;
    }, true);
    if (!expired) return;
    await this.scheduleCleanup(upload).catch(() => undefined);
    if (upload.receiving?.timer !== timer) return;
    const wasBusy = upload.receiving.keepsWorker;
    this.stopReceiving(upload);
    // 已空闲的 Worker 可能持有回收凭证；清理失败待重试的上传不能重置它。
    if (wasBusy && !this.receivingBusy) this.receiving?.changed();
  }

  private cancelUpload(upload: Upload): Promise<void> {
    upload.cancelled = true;
    this.stopReceiving(upload);
    return this.scheduleCleanup(upload);
  }

  private validLease(lease: AttachmentLease): boolean {
    return !this.disposed && this.lease !== undefined &&
      this.lease.sessionId === lease.sessionId && this.lease.leaseId === lease.leaseId;
  }

  private validScope(scope: AttachmentScope): boolean {
    const current = this.ownerScopes.get(scope.ownerId);
    return current !== undefined && current === scope.uploadScope && this.validLease(scope);
  }

  checkScope(scope: AttachmentScope): void {
    if (!this.validScope(scope)) throw new AttachmentStoreError("invalid_scope");
  }

  private key(scope: AttachmentScope, uploadId: string): string {
    this.checkScope(scope);
    if (!idSchema.safeParse(uploadId).success) throw new AttachmentStoreError("invalid_upload");
    return JSON.stringify([scope.ownerId, scope.sessionId, scope.uploadScope, uploadId]);
  }

  private newUpload(key: string, scope: AttachmentScope): Upload {
    return {
      key, scope: { ...scope }, hash: createHash("sha256"), received: 0, complete: false,
      cancelled: false, retained: false, tail: Promise.resolve(), pending: 0,
    };
  }

  private checkMetadataBudget(): void {
    if (this.uploads.size >= this.metadataLimit) throw new AttachmentStoreError("busy", true);
  }

  private checkStorageBudget(scope: AttachmentScope, byteLength: number): void {
    let storedBytes = byteLength;
    let globalActive = 0;
    let ownerActive = 0;
    let ownerBytes = byteLength;
    for (const upload of this.resources) {
      const size = upload.input!.byteLength;
      storedBytes += size;
      // 已交接和失效代不占新草稿额度；实体仍占全局暂存，直到实际释放。
      if (upload.transferred || !this.validScope(upload.scope)) continue;
      globalActive++;
      if (sameAttachmentScope(upload.scope, scope)) {
        ownerActive++;
        ownerBytes += size;
      }
    }
    if (this.resources.size >= MAX_STORED_COUNT || storedBytes > this.storedBytesLimit ||
        globalActive >= MAX_GLOBAL_ACTIVE || ownerActive >= ATTACHMENT_MAX_COUNT || ownerBytes > ATTACHMENT_MAX_MESSAGE_BYTES ||
        (this.ownerPending.get(scope.uploadScope) ?? 0) >= MAX_OWNER_PENDING) throw new AttachmentStoreError("busy", true);
  }

  /** 仅测试观察数量，不包含路径、元信息或原始错误。 */
  debugCounts(): { records: number; attachments: number; resources: number; cleanups: number; pending: number } {
    return { records: this.uploads.size, attachments: this.byAttachment.size, resources: this.resources.size,
      cleanups: this.cleanups.size, pending: [...this.ownerPending.values()].reduce((sum, count) => sum + count, 0) };
  }

  private state(upload: RecordEntry, uploadId: string): AttachmentUploadState {
    if (!isUpload(upload) || upload.cancelled) {
      return { uploadId, receivedBytes: upload.received, status: "cancelled" };
    }
    return {
      uploadId, receivedBytes: upload.received, status: upload.complete ? "complete" : "receiving",
      ...(upload.complete ? { attachment: upload.descriptor } : {}),
    };
  }

  private enqueue<T>(upload: Upload, operation: () => Promise<T>, internal = false): Promise<T> {
    const generation = upload.scope.uploadScope;
    const pending = this.ownerPending.get(generation) ?? 0;
    if (!internal) {
      if (upload.pending >= ATTACHMENT_MAX_IN_FLIGHT || pending >= MAX_OWNER_PENDING) {
        return Promise.reject(new AttachmentStoreError("busy", true));
      }
      upload.pending++;
      this.ownerPending.set(generation, pending + 1);
    }
    const task = upload.tail.then(async () => {
      if (!internal) this.checkScope(upload.scope);
      try { return await operation(); } catch (error) { throw storeError(error); }
    }).finally(() => {
      if (internal) return;
      upload.pending--;
      const remaining = (this.ownerPending.get(generation) ?? 1) - 1;
      if (remaining) this.ownerPending.set(generation, remaining);
      else this.ownerPending.delete(generation);
    });
    upload.tail = task.then(() => undefined, () => undefined);
    return task;
  }

  private get(scope: AttachmentScope, uploadId: string): RecordEntry {
    const upload = this.uploads.get(this.key(scope, uploadId));
    if (!upload) throw new AttachmentStoreError("not_found");
    return upload;
  }

  private assertFile(upload: Upload, finished = false): number {
    try {
      if (!upload.path) throw new AttachmentStoreError("invalid_upload");
      assertDirectories(dirname(upload.path));
      if (upload.directory) assertOwnedDirectory(upload.directory);
      const stat = assertRegularFile(upload.path);
      if (stat.ino !== upload.inode || stat.dev !== upload.device || stat.nlink !== 1 ||
          (finished && stat.size !== upload.input?.byteLength) ||
          (upload.modified !== undefined && stat.mtimeMs !== upload.modified)) throw new AttachmentStoreError("invalid_upload");
      return stat.mtimeMs;
    } catch (error) { throw storeError(error); }
  }

  private checkedState(upload: Upload, uploadId: string): AttachmentUploadState {
    this.checkScope(upload.scope);
    if (upload.failure && !upload.cancelled) throw upload.failure;
    return this.state(upload, uploadId);
  }

  async begin(scope: AttachmentScope, input: AttachmentBeginInput): Promise<AttachmentUploadState> {
    const key = this.key(scope, input.uploadId);
    if (Number.isFinite(input.byteLength) && input.byteLength > ATTACHMENT_MAX_FILE_BYTES) {
      throw new AttachmentStoreError("too_large");
    }
    const parsed = attachmentDescriptorSchema.safeParse({
      attachment_id: randomUUID(), file_name: input.fileName, mime_type: input.mimeType,
      byte_length: input.byteLength, sha256: input.sha256, ...(input.preview ? { preview: input.preview } : {}),
    });
    if (!parsed.success) throw new AttachmentStoreError("invalid_upload");
    const normalized: AttachmentBeginInput = {
      uploadId: input.uploadId, fileName: parsed.data.file_name, mimeType: parsed.data.mime_type,
      byteLength: parsed.data.byte_length, sha256: parsed.data.sha256,
      ...(parsed.data.preview ? { preview: parsed.data.preview } : {}),
    };
    const existing = this.uploads.get(key);
    if (existing) {
      if (!isUpload(existing) || existing.cancelled) return this.state(existing, input.uploadId);
      if (JSON.stringify(existing.input) !== JSON.stringify(normalized)) throw new AttachmentStoreError("invalid_upload");
      return this.enqueue(existing, async () => this.checkedState(existing, input.uploadId));
    }
    this.checkMetadataBudget();
    this.checkStorageBudget(scope, normalized.byteLength);
    const upload = this.newUpload(key, scope);
    upload.input = normalized;
    upload.descriptor = freezeDescriptor(parsed.data);
    // 首次 begin 即冻结本地日期；入队延迟或跨午夜重试都不改变原件位置。
    const path = attachmentStoragePath(this.root, parsed.data.attachment_id, normalized.fileName, new Date());
    this.uploads.set(key, upload);
    this.resources.add(upload);
    return this.settleReceiving(upload, async () => {
      if (upload.cancelled) return this.state(upload, input.uploadId);
      try {
        ensurePrivateDirectory(this.root);
        upload.reservation = new DiskReservation(this.root, this.options.runtimeId, input.uploadId,
          input.byteLength, this.floor, this.options.testHooks);
        await upload.reservation.publish();
        if (upload.cancelled || !this.validScope(upload.scope)) {
          await this.cleanup(upload);
          return this.checkedState(upload, input.uploadId);
        }
        const attachmentDirectory = dirname(path);
        ensurePrivateDirectory(dirname(attachmentDirectory));
        createOwnedDirectory(attachmentDirectory, (directory) => { upload.directory = directory; });
        upload.handle = await (this.options.testHooks?.createFile ?? createPrivateFile)(path);
        // 成功独占创建后才记录路径；失败不得触碰预先存在的文件。
        upload.path = path;
        const stat = await upload.handle.stat();
        upload.inode = stat.ino;
        upload.device = stat.dev;
        await this.options.testHooks?.afterCreate?.(upload.handle);
        this.checkScope(upload.scope);
        this.byAttachment.set(parsed.data.attachment_id, upload);
        return this.checkedState(upload, input.uploadId);
      } catch (error) {
        const failure = storeError(error);
        upload.failure = failure;
        try { await this.cleanup(upload); } catch { upload.cancelled = true; }
        if (!upload.cancelled && this.uploads.get(key) === upload) this.uploads.delete(key);
        throw failure;
      }
    }, true);
  }

  async write(scope: AttachmentScope, uploadId: string, offset: number, bytes: Uint8Array): Promise<AttachmentUploadState> {
    const upload = this.get(scope, uploadId);
    if (!Number.isSafeInteger(offset) || offset < 0 || bytes.byteLength < 1 || bytes.byteLength > ATTACHMENT_CHUNK_BYTES) {
      throw new AttachmentStoreError("invalid_upload");
    }
    if (!isUpload(upload)) return this.state(upload, uploadId);
    // 请求入队时复制，调用方不可在等待期间修改同一 ArrayBuffer。
    const data = Buffer.from(bytes);
    return this.settleReceiving(upload, async () => {
      if (upload.cancelled) return this.state(upload, uploadId);
      if (upload.failure) throw upload.failure;
      this.assertFile(upload);
      if (offset < upload.received) {
        if (offset + data.length > upload.received) throw new AttachmentStoreError("offset_mismatch");
        await this.compareChunk(upload, offset, data);
        return this.checkedState(upload, uploadId);
      }
      if (offset !== upload.received) throw new AttachmentStoreError("offset_mismatch");
      if (upload.received + data.length > upload.input!.byteLength) throw new AttachmentStoreError("too_large");
      await upload.reservation!.check();
      await this.options.testHooks?.beforeWrite?.();
      if (upload.cancelled || !this.validScope(upload.scope)) return this.checkedState(upload, uploadId);
      this.assertFile(upload);
      let written = 0;
      try {
        while (written < data.length) {
          this.checkScope(upload.scope);
          if (upload.cancelled) return this.state(upload, uploadId);
          const chunk = data.subarray(written);
          const count = this.options.testHooks?.write ?
            await this.options.testHooks.write(upload.handle!, chunk, offset + written) :
            (await upload.handle!.write(chunk, 0, chunk.length, offset + written)).bytesWritten;
          if (!Number.isSafeInteger(count) || count <= 0 || count > chunk.length) throw new AttachmentStoreError("io_error", true);
          written += count;
        }
      } catch (error) {
        try { await upload.handle!.truncate(upload.received); } catch { void this.cancelUpload(upload); }
        throw error;
      }
      upload.hash.update(data);
      upload.received += data.length;
      await this.options.testHooks?.afterWrite?.(data.length);
      // 整块确实落盘后才减少预留；失败时旧账本仍保守占预算。
      await upload.reservation!.reduce(upload.input!.byteLength - upload.received);
      return this.checkedState(upload, uploadId);
    });
  }

  private async compareChunk(upload: Upload, offset: number, data: Buffer): Promise<void> {
    const temporary = !upload.handle;
    const handle = upload.handle ?? await open(upload.path!, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.ino !== upload.inode || stat.dev !== upload.device || stat.nlink !== 1) {
        throw new AttachmentStoreError("invalid_upload");
      }
      const previous = Buffer.alloc(data.length);
      let read = 0;
      while (read < previous.length) {
        this.checkScope(upload.scope);
        const result = await handle.read(previous, read, previous.length - read, offset + read);
        if (!result.bytesRead) throw new AttachmentStoreError("io_error", true);
        read += result.bytesRead;
      }
      if (!previous.equals(data)) throw new AttachmentStoreError("integrity_mismatch");
    } finally {
      if (temporary) await handle.close();
    }
  }

  async finish(scope: AttachmentScope, uploadId: string): Promise<AttachmentUploadState> {
    const upload = this.get(scope, uploadId);
    if (!isUpload(upload)) return this.state(upload, uploadId);
    return this.settleReceiving(upload, async () => {
      if (upload.cancelled || upload.complete) return this.checkedState(upload, uploadId);
      if (upload.received !== upload.input!.byteLength ||
          upload.hash.copy().digest("hex") !== upload.input!.sha256) throw new AttachmentStoreError("integrity_mismatch");
      upload.modified = this.assertFile(upload, true);
      if (upload.handle) {
        const { preview, ...descriptor } = upload.descriptor!;
        if (preview && descriptor.byte_length > FILE_PREVIEW_MAX_BYTES) {
          // 只过滤正式描述符；begin 重试仍与原规范化输入比较。
          const mp4 = await isMp4File(upload.handle, descriptor.byte_length);
          if (upload.cancelled) return this.checkedState(upload, uploadId);
          this.checkScope(upload.scope);
          this.assertFile(upload, true);
          if (!mp4) upload.descriptor = freezeDescriptor(descriptor);
        }
        await upload.handle.sync();
        await upload.handle.close();
        upload.handle = undefined;
      }
      await upload.reservation!.remove();
      this.checkScope(upload.scope);
      if (!upload.cancelled) upload.complete = true;
      return this.state(upload, uploadId);
    });
  }

  async status(scope: AttachmentScope, uploadId: string): Promise<AttachmentUploadState> {
    const upload = this.get(scope, uploadId);
    if (!isUpload(upload)) return this.state(upload, uploadId);
    return this.enqueue(upload, async () => this.checkedState(upload, uploadId));
  }

  async cancel(scope: AttachmentScope, uploadId: string): Promise<AttachmentUploadState> {
    const key = this.key(scope, uploadId);
    let upload = this.uploads.get(key);
    if (!upload) {
      this.checkMetadataBudget();
      upload = { scope: { ...scope }, cancelled: true, received: 0 };
      this.uploads.set(key, upload);
    }
    if (!isUpload(upload) || upload.retained) return this.state(upload, uploadId);
    await this.cancelUpload(upload);
    return this.checkedState(upload, uploadId);
  }

  /** 只撤销该 Owner 的上传和回填权限；消息持有与正式保留不受影响。 */
  async cancelOwner(ownerId: string): Promise<void> {
    if (this.disposed || !idSchema.safeParse(ownerId).success) throw new AttachmentStoreError("invalid_scope");
    // 必须先同步作废授权代；已入队的异步操作只认原代，不能借新授权结算。
    this.ownerScopes.delete(ownerId);
    const released = this.holds.revoke(ownerId);
    for (const [key, entry] of this.uploads) {
      if (!isUpload(entry) && entry.scope.ownerId === ownerId) this.uploads.delete(key);
    }
    const targets = [...this.resources].filter((upload) => upload.scope.ownerId === ownerId ||
      upload.discardRetry?.scope.ownerId === ownerId || (upload.cancelled && upload.descriptor && released.has(upload.descriptor.attachment_id)));
    // 每个目标独立排队；单个清理失败不取消其余撤销，失败资源保留到下次重试。
    await Promise.all(targets.map((upload) => this.cancelUpload(upload)));
  }

  async discard(scope: AttachmentScope, attachmentId: string, channelId?: string): Promise<"cancelled" | "retained"> {
    this.checkScope(scope);
    if (!idSchema.safeParse(attachmentId).success) throw new AttachmentStoreError("invalid_upload");
    const upload = this.byAttachment.get(attachmentId);
    if (channelId && this.holds.discard(scope, channelId, attachmentId)) {
      // 放弃即撤掉读取和重发权限。最后一份引用清理失败时，只允许同一操作端重试删除。
      if (upload?.cleanupTask) {
        upload.discardRetry = { scope: { ...scope }, channelId };
        await upload.cleanupTask;
        this.checkScope(scope);
      }
      return upload?.retained ? "retained" : "cancelled";
    }
    if (upload?.discardRetry && channelId === upload.discardRetry.channelId && sameAttachmentScope(upload.discardRetry.scope, scope)) {
      await this.scheduleCleanup(upload);
      this.checkScope(scope);
      return "cancelled";
    }
    if (!upload) {
      // 墓碑沿用有界 uploads 账本，不另存可无限增长的附件 ID 索引。
      const cancelled = [...this.uploads.values()].some((entry) => !isUpload(entry) && entry.attachmentId === attachmentId &&
        sameAttachmentScope(entry.scope, scope));
      if (cancelled) return "cancelled";
      throw new AttachmentStoreError("not_found");
    }
    if (!sameAttachmentScope(upload.scope, scope)) throw new AttachmentStoreError("not_found");
    if (upload.retained) return "retained";
    await this.cancel(scope, upload.input!.uploadId);
    return "cancelled";
  }

  resolve(scope: AttachmentScope, attachmentIds: readonly string[]) { return this.resolveDraft(scope, attachmentIds); }

  private resolveDraft(scope: AttachmentScope, attachmentIds: readonly string[], channelId?: string) {
    this.checkScope(scope);
    return this.checkFiles(attachmentIds, (id, upload) => {
      if (channelId && this.holds.granted(scope, channelId, id)) return;
      if (!sameAttachmentScope(upload.scope, scope)) throw new AttachmentStoreError("not_found");
      if (upload.cancelled) throw new AttachmentStoreError("cancelled");
    });
  }

  private checkFiles(attachmentIds: readonly string[], authorize?: (id: string, upload: Upload) => void) {
    if (!attachmentIdsSchema.safeParse(attachmentIds).success) throw new AttachmentStoreError("invalid_upload");
    let total = 0;
    const resolved = attachmentIds.map((id) => {
      const upload = this.byAttachment.get(id);
      if (!upload || !this.validLease(upload.scope)) throw new AttachmentStoreError("not_found");
      authorize?.(id, upload);
      if (!upload.complete) throw new AttachmentStoreError("invalid_upload");
      if (upload.received !== upload.descriptor!.byte_length || upload.hash.copy().digest("hex") !== upload.descriptor!.sha256) {
        throw new AttachmentStoreError("integrity_mismatch");
      }
      this.assertFile(upload, true);
      total += upload.descriptor!.byte_length;
      return Object.freeze({ descriptor: upload.descriptor!, path: upload.path! });
    });
    if (total > ATTACHMENT_MAX_MESSAGE_BYTES) throw new AttachmentStoreError("too_large");
    return Object.freeze(resolved);
  }

  hold(scope: AttachmentScope, channelId: string, attachmentIds: readonly string[], key: string, reserve?: () => boolean): boolean {
    this.resolveDraft(scope, attachmentIds, channelId);
    if (!this.holds.hold(key, scope, channelId, attachmentIds, reserve)) return false;
    for (const id of attachmentIds) this.byAttachment.get(id)!.transferred = true;
    return true;
  }

  release(key: string): void { this.holds.release(key); }

  restoreHeld(scope: AttachmentScope, channelId: string, key: string) {
    this.checkScope(scope);
    const files = this.resolveHeld(scope, this.holds.ids(key), key);
    return { files, rollback: this.holds.restore(key, scope, channelId) };
  }

  closeChannel(channelId: string, valid: (id: string, owner: string) => boolean): void {
    this.holds.closeChannel(channelId, valid);
  }

  resolveHeld(lease: AttachmentLease, attachmentIds: readonly string[], key: string) {
    if (!this.validLease(lease)) throw new AttachmentStoreError("invalid_scope");
    const held = this.holds.ids(key);
    if (held.length !== attachmentIds.length || held.some((id, i) => id !== attachmentIds[i])) {
      throw new AttachmentStoreError("invalid_upload");
    }
    return this.checkFiles(attachmentIds);
  }

  retain(scope: AttachmentScope, attachmentIds: readonly string[]): void;
  retain(lease: AttachmentLease, attachmentIds: readonly string[], key: string): void;
  retain(scope: AttachmentLease | AttachmentScope, attachmentIds: readonly string[], key?: string): void {
    const resolved = key !== undefined ? this.resolveHeld(scope, attachmentIds, key) :
      "ownerId" in scope ? this.resolve(scope, attachmentIds) : undefined;
    if (!resolved) throw new AttachmentStoreError("invalid_scope");
    // 同步先完成全部校验再标记；cancel/dispose 无法在中间插入。
    for (const item of resolved) {
      const upload = this.byAttachment.get(item.descriptor.attachment_id)!;
      upload.retained = true;
      this.resources.delete(upload);
    }
    if (key !== undefined) this.release(key);
  }

  private async cleanup(upload: Upload): Promise<void> {
    if (upload.retained) return;
    let failure: AttachmentStoreError | undefined;
    const attempt = async (operation: () => Promise<void>) => {
      try { await operation(); } catch (error) { failure ??= storeError(error); }
    };
    try {
      // stat 初始化失败仍必须关句柄；只有能证明 inode 所有权时才删除路径。
      if (upload.handle && upload.inode === undefined) {
        await attempt(async () => {
          const stat = await upload.handle!.stat();
          upload.inode = stat.ino;
          upload.device = stat.dev;
        });
      }
      if (upload.path) {
        await attempt(async () => {
          if (upload.inode === undefined) throw new AttachmentStoreError("invalid_upload");
          try {
            assertDirectories(dirname(upload.path!));
            if (upload.directory) assertOwnedDirectory(upload.directory);
            const stat = assertRegularFile(upload.path!);
            if (stat.ino !== upload.inode || stat.dev !== upload.device || stat.nlink !== 1) {
              throw new AttachmentStoreError("invalid_upload");
            }
            await unlink(upload.path!);
          } catch (error) {
            if (!nodeErrorHasCode(error, "ENOENT")) throw error;
          }
          upload.path = undefined;
        });
      }
    } finally {
      if (upload.handle) {
        await attempt(async () => {
          await upload.handle!.close();
          upload.handle = undefined;
        });
      }
      // 原件路径和句柄均释放后才清理目录；失败保留 identity 供后续真实重试。
      if (!upload.path && !upload.handle && upload.directory) {
        await attempt(async () => {
          removeOwnedDirectory(upload.directory!);
          upload.directory = undefined;
        });
      }
      await attempt(async () => {
        await upload.reservation?.remove();
        upload.reservation = undefined;
      });
    }
    // 失败仍占有界资源预算；仅完整释放后提交成功墓碑并撤销该资源的旧错误。
    upload.cleanupFailure = failure;
    if (failure) throw failure;
    this.resources.delete(upload);
    if (upload.descriptor && this.byAttachment.get(upload.descriptor.attachment_id) === upload) {
      this.byAttachment.delete(upload.descriptor.attachment_id);
    }
    if (upload.cancelled && this.uploads.get(upload.key) === upload) {
      if (this.validScope(upload.scope)) {
        this.uploads.set(upload.key, { scope: upload.scope, cancelled: true, received: upload.received,
          ...(upload.descriptor ? { attachmentId: upload.descriptor.attachment_id } : {}) });
      } else this.uploads.delete(upload.key);
    }
  }

  private scheduleCleanup(upload: Upload): Promise<void> {
    if (this.holds.protects(upload.descriptor!.attachment_id)) return Promise.resolve();
    if (upload.cleanupTask) return upload.cleanupTask;
    const task = this.enqueue(upload, () => this.cleanup(upload), true)
      .finally(() => { upload.cleanupTask = undefined; });
    upload.cleanupTask = task;
    const observed = task.catch(() => undefined);
    this.cleanups.add(observed);
    void observed.then(() => this.cleanups.delete(observed));
    return task;
  }

  dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    this.disposed = true;
    this.ownerScopes.clear();
    this.holds.clear();
    for (const upload of this.resources) void this.cancelUpload(upload).catch(() => undefined);
    this.disposing = (async () => {
      await Promise.all([...this.cleanups]);
      const failure = [...this.resources].find((upload) => upload.cleanupFailure)?.cleanupFailure;
      if (failure) throw failure;
      this.uploads.clear();
      this.byAttachment.clear();
    })().catch((error: unknown) => {
      // 保留失败资源，但不缓存拒绝结果；重复 dispose 必须再次执行磁盘清理。
      this.disposing = undefined;
      throw error;
    });
    return this.disposing;
  }
}
