import { PROTOCOL_VERSION, isPublishedAudioMime, type ServerFrame } from '@pi-air/protocol/session';
import { FILE_BLOCK_BYTES } from '@pi-air/protocol/outer';
import { fileKey, fileOpenOperation, isAttachmentFile, type FileSource } from './file-source';
import { FileTransferRequests, isOpenRequest } from './file-transfer-requests';
import { FileTransferError, type FileOpened, type FileTransferErrorCode, type FileTransferRequest, type FileTransferSend } from './file-transfer-types';
import { readFileWindow, type ReadBlock } from './file-read-window';
import { ReadRecovery } from './file-task-window';
import { NativePlayback } from './native-playback';
import { queryAppMediaController } from './update-guard';
import type { OriginalFile } from './original-cache';
import type { FileTransferScope, PublishedFileState } from './file-transfer-types';

export type PlaybackState = {
  playback?: NativePlayback;
  localUrl?: string;
  audio?: boolean;
  stage?: 'opening' | 'verifying' | 'reconnecting';
  error?: FileTransferErrorCode | 'media_unavailable' | 'decode';
};
type Link = { send: FileTransferSend; read: ReadBlock; abort: AbortController };
const IDLE_MS = 30_000;

/** 元数据打开后从阅读任务接管句柄。下载有自己的请求与结果，不能用媒体地址保存。 */
export class FilePlayback {
  readonly key: string;
  private link?: Link;
  private opened?: FileOpened;
  private readonly requests = new FileTransferRequests({
    setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
  private readonly recovery = new ReadRecovery();
  private pending?: Promise<void>;
  private lastRead = Date.now();
  private stopped = false;
  state: PlaybackState = { stage: 'opening' };

  private initial?: FileOpened;
  private readonly audio: boolean;
  private releaseCached?: () => void;
  private readonly lifetime = new AbortController();
  constructor(private readonly source: FileSource, private readonly scope: FileTransferScope, send: FileTransferSend | undefined,
    read: ReadBlock | undefined, private readonly changed: () => void, initial?: FileOpened, private readonly parallelVideo?: FileOpened) {
    this.key = fileKey(source);
    this.opened = this.initial = initial;
    this.audio = !initial && !parallelVideo;
    if (this.audio) this.state.audio = true;
    if (send && read) this.link = { send, read, abort: new AbortController() };
  }
  async listen(cached: () => Promise<OriginalFile | undefined>, retainCached: (file: OriginalFile, signal: AbortSignal) => Promise<{ url: string; release(): void } | undefined>,
    inspect: (file: NonNullable<PublishedFileState['current']>) => void) {
    try {
      const file = await cached();
      if (this.stopped) return;
      if (file) {
        if (!this.eligibleAudio(file)) { inspect(file); return this.fail('file_changed'); }
        const result = await retainCached(file, this.lifetime.signal);
        if (this.stopped) { result?.release(); return; }
        if (!result) return this.fail('no_space');
        this.releaseCached = result.release;
        this.recovery.clear();
        this.update({ localUrl: result.url });
        return;
      }
      if (!this.link && this.state.stage !== 'reconnecting') return this.fail('disconnected');
      await this.ready();
      if (this.stopped || !this.initial) return;
      inspect(this.initial);
      if (!this.eligibleAudio(this.initial)) return this.fail('file_changed');
      await this.start();
    } catch (error) { this.fail(error instanceof FileTransferError ? error.code : 'io_error'); }
  }
  private eligibleAudio(file: Pick<FileOpened, 'mime_type' | 'preview'>) {
    return 'publication_id' in this.source && file.preview.kind === 'audio' && isPublishedAudioMime(file.mime_type);
  }
  receive(frame: ServerFrame) { return this.requests.receive(frame); }
  private update(state: PlaybackState) { this.state = this.audio ? { ...state, audio: true } : state; this.changed(); }
  async start() {
    try {
      if (this.parallelVideo) await this.ready();
      if (this.stopped) return;
      const controller = await queryAppMediaController().catch(() => null);
      if (this.stopped) return;
      if (!controller) return this.fail('media_unavailable');
      if (!this.opened || !this.audio && !this.parallelVideo) await this.ready();
      if (this.stopped || !this.initial) return;
      if (navigator.serviceWorker.controller !== controller) return this.fail('media_unavailable');
      const playback = new NativePlayback(controller, {
        mime: this.initial.mime_type, size: this.initial.byte_length, valid: () => !this.stopped,
        read: (offset, length, signal) => this.read(offset, length, signal),
      }, () => this.fail('decode'));
      this.update({ playback });
    } catch (error) { this.fail(error instanceof FileTransferError ? error.code : 'media_unavailable'); }
  }
  private base() {
    return { protocol_version: PROTOCOL_VERSION, id: crypto.randomUUID(), channel_id: this.scope.channelId,
      session_id: this.scope.sessionId } as const;
  }
  private close(link: Link, opened: FileOpened) {
    try {
      void link.send({ ...this.base(), type: 'file_close', transfer_id: opened.transfer_id })?.catch(() => undefined);
    } catch { /* 断线后由 Host 回收。 */ }
  }
  private async request(link: Link, frame: FileTransferRequest) {
    try {
      return await this.requests.request(frame, link.send, () => this.requests.cancel('timeout'));
    } catch (error) {
      if (isOpenRequest(frame) && this.link === link) this.requests.retireOpen(frame, opened => this.close(link, opened));
      throw error;
    }
  }
  private async establish() {
    while (!this.stopped) {
      this.recovery.check();
      const link = this.link;
      if (!link) { await this.recovery.wait(); continue; }
      try {
        if (!this.opened) {
          const result = await this.request(link, { ...this.base(), ...fileOpenOperation(this.source), ...(this.initial && { resume_anchor: this.initial.resume_anchor }) });
          if (result.type !== 'file_opened') throw new FileTransferError('invalid_message');
          if (this.stopped || this.link !== link) { this.close(link, result); continue; }
          this.opened = result;
          // 并行下载仅提供版本约束，不能复用它的锚或句柄。
          const expected = this.initial ?? this.parallelVideo;
          if (expected && (result.file_version !== expected.file_version || result.byte_length !== expected.byte_length
            || result.mime_type !== expected.mime_type || result.preview.kind !== expected.preview.kind)) throw new FileTransferError('file_changed');
          this.initial ??= result;
        }
        const opened = this.opened;
        if (isAttachmentFile(this.source)) {
          this.update({ ...this.state, stage: 'verifying' });
          const digest = await this.request(link, { ...this.base(), type: 'file_digest', transfer_id: opened.transfer_id });
          if (digest.type !== 'file_digest_result' || digest.byte_length !== opened.byte_length || digest.file_version !== opened.file_version
            || digest.sha256 !== this.source.sha256) throw new FileTransferError('integrity_mismatch');
        }
        if (this.link !== link || this.stopped) continue;
        this.recovery.check();
        this.lastRead = Date.now();
        this.update({ playback: this.state.playback });
        return;
      } catch (error) {
        if (!(error instanceof FileTransferError && error.code === 'disconnected')) throw error;
        if (this.link === link) this.disconnect();
      }
    }
  }
  // 索引探测及拖动可并发，但每一代只重新打开、核验一次。
  private ready() {
    return this.pending ??= this.establish().finally(() => { this.pending = undefined; });
  }
  private async read(offset: number, length: number, signal: AbortSignal) {
    if (length > FILE_BLOCK_BYTES || length < 1) throw new FileTransferError('invalid_message');
    try {
      while (!this.stopped && !signal.aborted) {
        if (!this.opened || this.pending) await this.ready();
        if (this.stopped || signal.aborted) break;
        this.recovery.check();
        const link = this.link;
        const opened = this.opened;
        if (!link || !opened) continue;
        const current = AbortSignal.any([signal, link.abort.signal]);
        let block: Uint8Array | undefined;
        try {
          await readFileWindow(link.read, opened.transfer_id, offset, offset + length, current,
            async (_, bytes) => { block = bytes; });
          if (this.link !== link || opened !== this.opened) continue;
          if (!block) throw new FileTransferError('invalid_message');
          this.recovery.check();
          this.recovery.clear();
          this.lastRead = Date.now();
          return block;
        } catch (error) {
          if (signal.aborted || this.stopped) break;
          if (this.link !== link || opened !== this.opened) continue;
          if (error instanceof FileTransferError && error.code === 'disconnected') { this.disconnect(); continue; }
          // 长暂停后 Host 的空闲句柄已关；仅带原锚重开，不能重新打开新版本。
          if (error instanceof FileTransferError && error.code === 'invalid_transfer' && Date.now() - this.lastRead >= IDLE_MS) {
            this.opened = undefined;
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      if (!signal.aborted) this.fail(error instanceof FileTransferError ? error.code : 'io_error');
      throw error;
    }
    throw new FileTransferError('cancelled');
  }
  disconnect() {
    if (this.stopped || this.state.localUrl || !this.link) return;
    this.link.abort.abort(new FileTransferError('disconnected'));
    this.link = undefined;
    this.opened = undefined;
    this.requests.cancel('disconnected');
    this.recovery.interrupt(() => this.fail('disconnected'));
    this.update({ ...this.state, stage: 'reconnecting' });
  }
  connect(channel: string, send: FileTransferSend, read?: ReadBlock) {
    if (this.stopped || this.state.localUrl || this.link) return;
    if (channel !== this.scope.channelId || !read) return this.fail('permission_denied');
    this.link = { send, read, abort: new AbortController() };
    this.recovery.wake();
  }
  decodeFailed() { this.fail('decode'); }
  private fail(error: PlaybackState['error']) {
    if (this.stopped) return;
    this.dispose();
    this.update({ error });
  }
  dispose() {
    if (this.stopped) return;
    this.stopped = true;
    this.lifetime.abort();
    this.state.playback?.dispose();
    this.releaseCached?.();
    this.link?.abort.abort();
    this.recovery.clear();
    this.requests.cancel('cancelled');
    if (this.link && this.opened) this.close(this.link, this.opened);
  }
}
