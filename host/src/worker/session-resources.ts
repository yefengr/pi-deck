import { randomUUID } from 'node:crypto';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import {
  ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES, ATTACHMENT_MAX_IN_FLIGHT, ATTACHMENT_MAX_MESSAGE_BYTES,
  ATTACHMENT_METADATA_TYPE, ATTACHMENT_MESSAGE_TYPE, attachmentMetadataSchema, attachmentMessageBindingSchema,
  type AttachmentMetadata, type ClientFrame, type MessageWithdrawDraft, type ServerFrame,
} from '@pi-deck/protocol/session';
import { AttachmentStore, AttachmentStoreError } from './attachments/store.js';
import { AttachmentSourceResolver } from './files/attachment-source.js';
import { collectPublications } from './files/publications.js';
import { FileReaderRuntime, type FileScope } from './files/reader.js';
import { resolveFileReference } from './files/reference.js';
import { attachmentContent, attachmentDisplayBlocks } from './timeline/attachment_content.js';
import type { TimelineRuntime, TimelineStarted } from './timeline/runtime.js';

type AttachRequest = Extract<ClientFrame, { type: `attachment_${string}` }>;
type FileRequest = Extract<ClientFrame, { type: `file_${string}` }>;
type Prompt = Extract<ClientFrame, { type: 'user_message' }>;

export function isAttachmentFrame(frame: ClientFrame): frame is AttachRequest { return frame.type.startsWith('attachment_'); }
export function isFileFrame(frame: ClientFrame): frame is FileRequest { return frame.type.startsWith('file_'); }

export class SessionResources {
  private readonly runtimeId = randomUUID();
  private readonly uploads: AttachmentStore;
  private readonly sources: AttachmentSourceResolver;
  readonly files: FileReaderRuntime;
  constructor(private readonly manager: SessionManager, root: string | undefined, timeline: TimelineRuntime,
    private readonly channelValid: (id: string, owner: string) => boolean) {
    this.uploads = new AttachmentStore({ runtimeId: this.runtimeId, ...(root ? { rootDir: root } : {}) });
    this.sources = new AttachmentSourceResolver(root);
    this.files = new FileReaderRuntime({
      isCurrent: (scope) => scope.runtimeId === this.runtimeId && scope.sessionId === this.manager.getSessionId() && channelValid(scope.channelId, scope.ownerId),
      resolve: (_scope, source) => {
        if (source.kind === 'attachment') return this.sources.resolve(this.manager, source.id);
        if (source.kind === 'reference') return resolveFileReference(timeline, this.manager, source.reference);
        const publication = collectPublications(this.manager).get(source.id);
        return publication ? { sourcePath: publication.sourcePath, fileName: publication.metadata.file_name, byteLength: publication.metadata.byte_length } : null;
      },
    });
  }

  async attachment(frame: AttachRequest, ownerId: string): Promise<ServerFrame> {
    const common = { protocol_version: 2 as const, target_channel_id: frame.channel_id, in_reply_to: frame.id, session_id: frame.session_id };
    const store = this.uploads;
    if (frame.type === 'attachment_capabilities_request') return {
      ...common, type: 'attachment_capabilities', upload_scope: store.scopeFor(frame.session_id),
      max_file_bytes: ATTACHMENT_MAX_FILE_BYTES, max_message_bytes: ATTACHMENT_MAX_MESSAGE_BYTES,
      max_attachments: ATTACHMENT_MAX_COUNT, chunk_bytes: ATTACHMENT_CHUNK_BYTES, max_in_flight: ATTACHMENT_MAX_IN_FLIGHT,
    };
    const base = { ...common, upload_scope: frame.upload_scope };
    const scope = { ownerId, sessionId: frame.session_id, uploadScope: frame.upload_scope };
    try {
      if (frame.type === 'attachment_discard') return { ...base, type: 'attachment_discarded', attachment_id: frame.attachment_id,
        status: await store.discard(scope, frame.attachment_id, frame.channel_id) };
      const state = await (() => {
        switch (frame.type) {
          case 'attachment_begin': return store.begin(scope, { uploadId: frame.upload_id, fileName: frame.file_name,
            mimeType: frame.mime_type, byteLength: frame.byte_length, sha256: frame.sha256, preview: frame.preview });
          case 'attachment_chunk': return store.write(scope, frame.upload_id, frame.offset, Buffer.from(frame.data_base64, 'base64'));
          case 'attachment_finish': return store.finish(scope, frame.upload_id);
          case 'attachment_status_request': return store.status(scope, frame.upload_id);
          case 'attachment_cancel': return store.cancel(scope, frame.upload_id);
        }
      })();
      return { ...base, type: 'attachment_state', upload_id: state.uploadId, received_bytes: state.receivedBytes,
        status: state.status, ...(state.attachment ? { attachment: state.attachment } : {}) } as ServerFrame;
    } catch (reason) {
      const error = reason instanceof AttachmentStoreError ? reason : new AttachmentStoreError('io_error', true);
      return { ...base, type: 'attachment_error', ...(frame.type === 'attachment_discard' ? { attachment_id: frame.attachment_id } : { upload_id: frame.upload_id }),
        code: error.code, retryable: error.retryable };
    }
  }

  file(frame: FileRequest, ownerId: string): Promise<ServerFrame> {
    const scope: FileScope = { ownerId, channelId: frame.channel_id, runtimeId: this.runtimeId, sessionId: frame.session_id, generation: 0 };
    return this.files.handle(frame, scope);
  }

  private scope(ownerId: string, sessionId: string) {
    if (sessionId !== this.manager.getSessionId()) throw new AttachmentStoreError('invalid_scope');
    return { ownerId, sessionId, uploadScope: this.uploads.scopeFor(sessionId) };
  }

  hold(frame: Prompt, ownerId: string, key: string, reserve: () => boolean): boolean {
    if (!this.channelValid(frame.channel_id, ownerId)) throw new AttachmentStoreError('invalid_scope');
    return this.uploads.hold(this.scope(ownerId, frame.session_id), frame.channel_id, frame.attachment_ids ?? [], key, reserve);
  }

  release(key: string): void { this.uploads.release(key); }

  restoreHeld(key: string, ownerId: string, channelId: string): {
    attachments: NonNullable<MessageWithdrawDraft['attachments']>; rollback: () => void;
  } {
    if (!this.channelValid(channelId, ownerId)) throw new AttachmentStoreError('invalid_scope');
    const scope = this.scope(ownerId, this.manager.getSessionId());
    const { files, rollback } = this.uploads.restoreHeld(scope, channelId, key);
    const items = files.map(({ descriptor: { preview: _preview, ...descriptor } }) => descriptor);
    return { attachments: { upload_scope: scope.uploadScope, items }, rollback };
  }

  closeChannel(channelId: string): void { this.uploads.closeChannel(channelId, this.channelValid); }

  prepare(frame: Prompt, ownerId: string, senderRef: string, timeline: TimelineRuntime, key?: string): { body: string; metadata: AttachmentMetadata } {
    const attachmentIds = frame.attachment_ids ?? [];
    const scope = this.scope(ownerId, frame.session_id);
    const files = key === undefined ? this.uploads.resolve(scope, attachmentIds) : this.uploads.resolveHeld(scope, attachmentIds, key);
    const metadata = attachmentMetadataSchema.parse({ version: 1, client_request_id: frame.client_request_id, sender_ref: senderRef,
      text: frame.text, attachments: files.map((file) => file.descriptor) });
    const body = attachmentContent(frame.text, files);
    // 先保护引用再交给 SDK；任何后续异常也不能按“未发送”删掉可能被引用的文件。
    this.uploads.retain(scope, attachmentIds, key);
    timeline.appendDeferredCustom(this.manager, ATTACHMENT_METADATA_TYPE, metadata);
    return { body, metadata };
  }

  bind(started: TimelineStarted, metadata: AttachmentMetadata, timeline: TimelineRuntime): TimelineStarted {
    timeline.appendDeferredCustom(this.manager, ATTACHMENT_MESSAGE_TYPE, attachmentMessageBindingSchema.parse({
      version: 1, client_request_id: metadata.client_request_id, sender_ref: metadata.sender_ref, message_id: started.eventId,
    }));
    return { ...started, blocks: attachmentDisplayBlocks(metadata) };
  }

  reusableAttachments(ownerId: string, sessionId: string, metadata: AttachmentMetadata): MessageWithdrawDraft['attachments'] {
    const uploadScope = this.uploads.scopeFor(sessionId);
    const scope = { ownerId, sessionId, uploadScope };
    const items = metadata.attachments.flatMap(({ attachment_id }) => {
      try { return this.uploads.resolve(scope, [attachment_id]).map(({ descriptor: { preview: _preview, ...descriptor } }) => descriptor); }
      catch { return []; }
    });
    return items.length ? { upload_scope: uploadScope, items } : undefined;
  }

  async revoke(owner: string): Promise<void> { await Promise.all([this.uploads.cancelOwner(owner), this.files.cancelOwner(owner)]); }
  async dispose(): Promise<void> { await Promise.all([this.uploads.dispose(), this.files.dispose()]); }
}
