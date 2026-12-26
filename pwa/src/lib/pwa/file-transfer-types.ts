import type { ClientFrame, FileErrorCode, ServerFrame } from "@pi-deck/protocol/session";
import type { FileResourceRequest } from "./session-resource-transport";
import type { FileSource } from "./file-source";
import type { OriginalScope } from "./original-cache";

/** 与 Worker 代次无关；持久身份保持 W31 的 Owner 和配对规则。 */
export type FileTransferScope = Omit<OriginalScope, "pairedAt"> & { channelId: string };
export type FileTransferSend = (frame: FileResourceRequest) => void | Promise<Extract<ServerFrame, { type: `file_${string}` }>>;

export type FileTransferIntent = "auto" | "view" | "download";
export type FileTransferConsumer = "reader" | "card";
export type FileTransferPhase = "idle" | "opening" | "manual" | "reading" | "ready" | "error";
export type FileTransferErrorCode = FileErrorCode | "cancelled" | "disconnected" | "timeout"
  | "unsupported" | "invalid_message" | "integrity_mismatch" | "invalid_text" | "no_space";
export type FileOpened = Extract<ServerFrame, { type: "file_opened" }>;
export type FileTransferResult = { blob: Blob; url: string; sha256: string; text?: string; poster?: import("@pi-deck/protocol/session").AttachmentPreview };
export type PublishedFileState = {
  phase: FileTransferPhase;
  descriptor: FileSource;
  current?: Pick<FileOpened, "file_name" | "mime_type" | "byte_length" | "preview">;
  receivedBytes: number;
  intent: FileTransferIntent;
  result?: FileTransferResult;
  error?: FileTransferErrorCode;
};
export type FileTransferSnapshot = {
  /** 页面内缓存所有权身份；短断线与传输进度不改变它。 */
  readonly scopeToken: object;
  active: boolean;
  readonly activeKey?: string;
  readonly activeIntent?: FileTransferIntent;
  files: ReadonlyMap<string, PublishedFileState>;
};
export type FileOpenRequest = Extract<ClientFrame, { type: "file_open" | "file_attachment_open" | "file_reference_open" }>;
export type FileTransferRequest = FileOpenRequest | Extract<ClientFrame, { type: "file_read" }>;
export type FileTransferResponse = Extract<ServerFrame, { type: "file_opened" | "file_chunk" }>;
export type FileTransferTimers = {
  setTimeout: typeof globalThis.setTimeout;
  clearTimeout: typeof globalThis.clearTimeout;
};
export type FileTransferOptions = {
  requestId?: () => string;
  crypto?: Pick<Crypto, "subtle">;
  URL?: Pick<typeof URL, "createObjectURL" | "revokeObjectURL">;
  timers?: FileTransferTimers;
  /** 测试可收紧预算；生产默认 64 MiB，活读取预留也计入。 */
  cacheBytes?: number;
};

export class FileTransferError extends Error {
  constructor(readonly code: FileTransferErrorCode) { super(code); }
}
