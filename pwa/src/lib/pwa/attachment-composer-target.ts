import type { SendUpload } from "../pi-air/file-route";
import type { AttachmentDescriptor } from "@pi-air/protocol/session";
import type { ClientFrame, ServerFrame } from "../pi-air/protocol-v2/frames";
import type { TimelineScope } from "./timeline-runtime";
import type { LocalCommand } from "./pending-command";
import type { AttachmentCapability, AttachmentUploadProgress } from "./attachment-upload-types";

export type AttachmentUploadPort = {
  connect(scope: TimelineScope, send: (frame: ClientFrame) => boolean, sendUpload?: SendUpload): void;
  disconnect(): void;
  receive(frame: ServerFrame): boolean;
  upload(file: File, uploadId: string, progress: (value: AttachmentUploadProgress) => void, signal?: AbortSignal): Promise<AttachmentDescriptor>;
  cancel(uploadId: string): Promise<void>;
  cancelAttachment(attachmentId: string, uploadScope: string): Promise<void>;
  release(uploadId: string): void;
  dispose(): void;
};
export type AttachmentComposerIssue = "too_many" | "too_large" | "total_too_large" | "invalid_file" |
  "unsupported" | "failed" | "disconnected" | "send_failed";
export type AttachmentDraftItem = {
  id: string;
  fileName: string;
  byteLength: number;
  status: "draft" | "preparing" | "uploading" | "paused" | "complete" | "failed";
  receivedBytes: number;
  attachment?: AttachmentDescriptor;
  errorCode?: string;
};
export type AttachmentComposerSnapshot = {
  target: string | null;
  capability: AttachmentCapability;
  items: readonly AttachmentDraftItem[];
  active: boolean;
  sending?: Pick<Batch, "id" | "text" | "context" | "createdAt"> & { waitingForConfiguration?: boolean };
  committing: boolean;
  issue?: AttachmentComposerIssue;
};
export type AttachmentSendContext = {
  draftKey: string; draftVersion: number; queueExpected?: boolean; clientRequestId?: string;
  localCommand?: LocalCommand;
  /** 目标切换或交接失败时，只在输入框仍属于本次发送时退回正文。 */
  restoreText?: () => boolean;
  /** 配置等待批次未交接且已隔离；是否退回原稿由调用方决定。 */
  onUnsubmitted?: () => void;
  /** 显式取消只放弃本批，与断线时保护原件分开。 */
  onDiscard?: () => void;
  /** 投递接管或用户移除最后一件且没有正文时，结束原稿的保留。 */
  settleText?: () => void;
  onUploaded?: (scope: TimelineScope, file: File, attachment: AttachmentDescriptor) => void;
};
export type AttachmentReadyMessage = {
  target: string;
  clientRequestId: string;
  text: string;
  attachments: readonly AttachmentDescriptor[];
  /** 交接时全部附件共同所属的上传租约；由交接点同步给出，不依赖渲染后的缓存。 */
  uploadScope: string;
  context: AttachmentSendContext;
};
export type DraftEntry = AttachmentDraftItem & {
  file?: File;
  uploadId?: string;
  uploadScope?: string;
  renewOnRetry?: boolean;
  revision: number;
  abort?: AbortController;
};
export const ATTACHMENT_RECONNECT_MS = 30_000;

export type Batch = {
  id: string; createdAt: number; text: string; context: AttachmentSendContext; committing: boolean; suspended?: boolean;
  configuration?: { uploadScope: string; waiting: boolean };
};
export type ConfigurationSendContext = AttachmentSendContext & { clientRequestId: string; onUnsubmitted: () => void };
export type IdleAttachmentDraft = { target: string; revision: number };
export type AttachmentImportReceipt = { target: string; uploadScope: string; itemIds: readonly string[]; token: string };
export type LocalAttachmentTarget = Pick<TimelineScope, "deviceId" | "endpointId" | "sessionId"> & { selfSenderRef?: string };
export type DraftConnection = { key: string; scope: TimelineScope; client: AttachmentUploadPort; mode: "foreground" | "background" | "offline" };
export type TargetDraft = {
  revision: number;
  address: LocalAttachmentTarget;
  connection?: DraftConnection;
  capability: AttachmentCapability;
  items: Map<string, DraftEntry>;
  isolated?: Map<string, Map<string, DraftEntry>>;
  batch?: Batch;
  interruption?: { batch?: Batch; receipt?: AttachmentImportReceipt; deadline: number; timer: ReturnType<typeof setTimeout> };
  imported?: AttachmentImportReceipt;
  issue?: AttachmentComposerIssue;
};

export function attachmentTargetKey(scope: TimelineScope): string {
  return JSON.stringify([scope.deviceId, scope.endpointId, scope.runtimeInstanceId, scope.sessionId, scope.selfSenderRef]);
}

export function matchesAttachmentConnection(connection: DraftConnection | undefined, scope: TimelineScope): connection is DraftConnection {
  return connection?.key === attachmentTargetKey(scope) && connection.scope.channelId === scope.channelId;
}

export function snapshotAttachmentDraft(draft: TargetDraft | null): AttachmentComposerSnapshot {
  return {
    target: draft?.connection?.key ?? null,
    capability: draft?.capability ?? { status: "unknown" },
    items: [...(draft?.items.values() ?? [])].map(({ id, fileName, byteLength, status, receivedBytes, attachment, errorCode }) =>
      ({ id, fileName, byteLength, status, receivedBytes, ...(attachment ? { attachment } : {}), ...(errorCode ? { errorCode } : {}) })),
    active: draft?.batch !== undefined,
    ...(draft?.batch ? { sending: { id: draft.batch.id, text: draft.batch.text, createdAt: draft.batch.createdAt, context: draft.batch.context,
      ...(draft.batch.configuration?.waiting ? { waitingForConfiguration: true } : {}) } } : {}),
    committing: draft?.batch?.committing ?? false,
    ...(draft?.issue ? { issue: draft.issue } : {}),
  };
}
