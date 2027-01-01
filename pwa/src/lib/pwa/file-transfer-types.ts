import type { ClientFrame, FileErrorCode, ServerFrame } from "@pi-air/protocol/session";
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
export type FileTransferResult = { temporary?: boolean; blob: Blob; url: string; sha256: string; text?: string; poster?: import("@pi-air/protocol/session").AttachmentPreview };
export type FileTransferStage = "waiting" | "reconnecting" | "verifying" | "saving" | "save_ready" | "handed_off";
export type PublishedFileState = {
  phase: FileTransferPhase;
  stage?: FileTransferStage;
  descriptor: FileSource;
  current?: Pick<FileOpened, "file_name" | "mime_type" | "byte_length" | "preview">;
  receivedBytes: number;
  intent: FileTransferIntent;
  result?: FileTransferResult;
  streamPoster?: FileTransferResult['poster'];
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
export type FileTransferRequest = FileOpenRequest | Extract<ClientFrame, { type: "file_digest" }>;
export type FileTransferResponse = Extract<ServerFrame, { type: "file_opened" | "file_digest_result" }>;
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
  pool?: import("./file-transfer-cache").FileMemoryPool;
  /** 由页内任务表提供，单个控制器不自行建立连接。 */
  reconnect?: boolean;
};

/** 全件读取的内部状态；媒体接管已打开句柄后不再占用它。 */
export type FileReadTask = {
  descriptor: FileSource;
  key: string;
  intent: FileTransferIntent;
  reader?: Exclude<FileTransferIntent, 'auto'>;
  card: boolean;
  leftView?: boolean;
  scope: FileTransferScope;
  storage?: OriginalScope;
  send: FileTransferSend;
  readBlock?: import('./file-read-window').ReadBlock;
  abort: AbortController;
  valid: boolean;
  generation: number;
  openRequest?: FileOpenRequest;
  closeAttempted?: boolean;
  current?: FileOpened;
  bytes?: Uint8Array<ArrayBuffer>;
  temporary?: import('./file-destination').Temporary;
  expected?: string;
  recovery?: import('./file-task-window').ReadRecovery;
  link: AbortController;
  stage?: FileTransferStage;
  received: number;
  promise: Promise<void>;
};

export class FileTransferError extends Error {
  constructor(readonly code: FileTransferErrorCode) { super(code); }
}
