import {
  clientFrameSchema, fileDigestResultFrameSchema, fileErrorFrameSchema, fileOpenedFrameSchema,
  protocolErrorFrameSchema, type ServerFrame,
} from "@pi-air/protocol/session";
import { ControlClientError, ControlResponseError } from "../control/control-client";
import {
  FileTransferError, type FileOpenRequest, type FileOpened, type FileTransferErrorCode, type FileTransferRequest,
  type FileTransferResponse, type FileTransferSend, type FileTransferTimers,
} from "./file-transfer-types";

const REQUEST_TIMEOUT_MS = 15_000;
const DIGEST_TIMEOUT_MS = 90_000;
const RETIRED_OPEN_LIMIT = 8;
const LOCAL_PROTOCOL_ERRORS: Readonly<Record<string, FileTransferErrorCode>> = {
  unsupported_type: "unsupported", invalid_message: "invalid_message", too_large: "too_large", internal_error: "io_error",
};
export function isOpenRequest(request: FileTransferRequest): request is FileOpenRequest {
  return request.type !== "file_digest";
}
/** 打开回执必须回显同一来源；三类来源互不承认。 */
function echoesSource(request: FileOpenRequest, opened: FileOpened): boolean {
  if (request.resume_anchor && request.resume_anchor !== opened.resume_anchor) return false;
  if (request.type === "file_reference_open") {
    return "reference" in opened && opened.reference.event_id === request.reference.event_id
      && opened.reference.block_index === request.reference.block_index && opened.reference.offset === request.reference.offset;
  }
  return request.type === "file_open"
    ? "publication_id" in opened && opened.publication_id === request.publication_id
    : "attachment_id" in opened && opened.attachment_id === request.attachment_id;
}
function controlError(error: unknown): FileTransferErrorCode {
  if (error instanceof ControlResponseError) {
    if (error.code === "unauthorized") return "permission_denied";
    if (error.code === "not_found" || error.code === "stale") return "not_available";
  }
  if (!(error instanceof ControlClientError)) return "disconnected";
  if (error.code === "timeout" || error.code === "busy") return error.code;
  if (error.code === "invalid" || error.code === "invalid_message") return "invalid_message";
  return error instanceof ControlResponseError ? "io_error" : "disconnected";
}
function localProtocolError(request: FileTransferRequest, code: string): FileTransferErrorCode | undefined {
  // 旧 Extension 不认识附件打开 frame，解码失败时只回升级提示；仅对该请求视为功能不可用。
  if (code === "protocol_upgrade_required" && request.type === "file_attachment_open") return "unsupported";
  return LOCAL_PROTOCOL_ERRORS[code];
}

type Pending = {
  request: FileTransferRequest;
  resolve: (frame: FileTransferResponse) => void;
  reject: (error: FileTransferError) => void;
  timer: ReturnType<typeof setTimeout>;
};

type RetiredOpen = {
  request: FileOpenRequest;
  settle: (frame: FileOpened) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** 单活请求；退休 open 槽只用于有界清理，不能恢复任务。 */
export class FileTransferRequests {
  private pending?: Pending;
  private readonly retired = new Map<string, RetiredOpen>();
  constructor(private readonly timers: FileTransferTimers) {}

  request(frame: FileTransferRequest, send: (frame: FileTransferRequest) => ReturnType<FileTransferSend>,
    onTimeout: () => void): Promise<FileTransferResponse> {
    if (this.pending || !clientFrameSchema.safeParse(frame).success) {
      return Promise.reject(new FileTransferError("invalid_message"));
    }
    return new Promise((resolve, reject) => {
      const timer = this.timers.setTimeout(onTimeout, isOpenRequest(frame) ? REQUEST_TIMEOUT_MS : DIGEST_TIMEOUT_MS);
      const pending = this.pending = { request: frame, resolve, reject, timer };
      const fail = (error: unknown) => {
        if (this.pending === pending) this.cancel(controlError(error));
      };
      try {
        void send(frame)?.then(reply => {
          if (!this.receive(reply) && this.pending === pending) this.cancel("invalid_message");
        }).catch(fail);
      } catch (error) { fail(error); }
    });
  }

  receive(input: ServerFrame): boolean {
    const pending = this.pending;
    if (!("in_reply_to" in input)) return false;
    if (!pending || input.in_reply_to !== pending.request.id) return this.receiveRetired(input);
    const request = pending.request;
    if (input.type === "protocol_error") {
      const code = localProtocolError(request, input.code);
      // 身份、session、branch 恢复错误保留给父运行态，不用文件局部失败吞掉。
      if (!code || !protocolErrorFrameSchema.safeParse(input).success
        || ("target_channel_id" in input && input.target_channel_id !== request.channel_id)) return false;
      this.cancel(code);
      return true;
    }
    if (input.type !== "file_opened" && input.type !== "file_digest_result" && input.type !== "file_error") return false;
    if (input.target_channel_id !== request.channel_id || input.session_id !== request.session_id) return false;
    if (input.type === "file_error") {
      if (!fileErrorFrameSchema.safeParse(input).success) return false;
      if (isOpenRequest(request) ? input.transfer_id !== undefined : input.transfer_id !== request.transfer_id) return false;
      this.cancel(input.code);
      return true;
    }
    if (isOpenRequest(request)) {
      if (input.type !== "file_opened" || !fileOpenedFrameSchema.safeParse(input).success
        || !echoesSource(request, input)) return false;
    } else if (input.type !== "file_digest_result" || input.transfer_id !== request.transfer_id
      || !fileDigestResultFrameSchema.safeParse(input).success) return false;
    this.pending = undefined;
    this.timers.clearTimeout(pending.timer);
    pending.resolve(input);
    return true;
  }

  retireOpen(request: RetiredOpen["request"], settle: RetiredOpen["settle"]): void {
    if (this.retired.has(request.id)) return;
    if (this.retired.size >= RETIRED_OPEN_LIMIT) this.settleOpen(this.retired.keys().next().value!);
    const timer = this.timers.setTimeout(() => this.settleOpen(request.id), REQUEST_TIMEOUT_MS);
    this.retired.set(request.id, { request, settle, timer });
  }

  settleOpen(id: string): void {
    const retired = this.retired.get(id);
    if (!retired) return;
    this.retired.delete(id);
    this.timers.clearTimeout(retired.timer);
  }

  clearRetired(): void {
    for (const id of this.retired.keys()) this.settleOpen(id);
  }

  private receiveRetired(input: ServerFrame): boolean {
    if (input.type !== "file_opened") return false;
    const retired = this.retired.get(input.in_reply_to);
    if (!retired || input.target_channel_id !== retired.request.channel_id
      || input.session_id !== retired.request.session_id || !fileOpenedFrameSchema.safeParse(input).success
      || !echoesSource(retired.request, input)) return false;
    this.settleOpen(input.in_reply_to);
    retired.settle(input);
    return true;
  }

  cancel(code: FileTransferErrorCode): void {
    const pending = this.pending;
    this.pending = undefined;
    if (!pending) return;
    this.timers.clearTimeout(pending.timer);
    pending.reject(new FileTransferError(code));
  }
}
