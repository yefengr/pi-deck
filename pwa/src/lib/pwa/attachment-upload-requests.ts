import { uploadHeaderSchema } from "@pi-air/protocol/outer";
import { clientFrameSchema, serverFrameSchema, type ClientFrame, type ServerFrame } from "@pi-air/protocol/session";
import type { SendUpload, UploadHeader } from "../pi-air/file-route";
import { AttachmentUploadError, type SendAttachmentFrame, type UploadResponse } from "./attachment-upload-types";

type RequestFrame = Extract<ClientFrame, { type: `attachment_${string}` }>;
type PendingRequest = {
  frame: RequestFrame | UploadHeader;
  canReply?: () => boolean;
  resolve: (frame: UploadResponse) => void;
  reject: (error: AttachmentUploadError) => void;
  cleanup: () => void;
};

export class AttachmentRequests {
  private readonly pending = new Map<string, PendingRequest>();
  constructor(private readonly timeoutMs: number, private readonly chunkTimeoutMs: number) {}

  request(frame: RequestFrame, send: SendAttachmentFrame, signal?: AbortSignal): Promise<UploadResponse> {
    if (!clientFrameSchema.safeParse(frame).success) return Promise.reject(new AttachmentUploadError("invalid_upload"));
    return this.start(frame, this.timeoutMs, signal, (startTimer) => {
      startTimer();
      return send(frame);
    });
  }

  upload(frame: UploadHeader, bytes: Uint8Array, send: SendUpload, signal: AbortSignal, onSent: () => void): Promise<UploadResponse> {
    if (bytes.byteLength !== frame.length || !uploadHeaderSchema.safeParse(frame).success) {
      return Promise.reject(new AttachmentUploadError("invalid_upload"));
    }
    const route = new AbortController();
    let sent = false;
    return this.start(frame, this.chunkTimeoutMs, signal, (startTimer, settle) => send(frame, bytes, {
      signal: route.signal,
      sent() {
        if (route.signal.aborted || sent) return;
        sent = true;
        onSent();
      },
      admitted(outcome) {
        switch (outcome) {
          case "accepted":
            if (sent) startTimer();
            break;
          case "busy":
          case "timeout":
            settle(new AttachmentUploadError(outcome, true));
            break;
          case "denied":
            settle(new AttachmentUploadError("invalid_scope"));
            break;
          case "stale":
          case "closed":
            settle(new AttachmentUploadError("disconnected", true));
            break;
        }
      },
    }), () => route.abort(), () => sent);
  }

  private start(frame: PendingRequest["frame"], timeoutMs: number, signal: AbortSignal | undefined,
    dispatch: (startTimer: () => void, settle: PendingRequest["reject"]) => boolean,
    cleanupTransport?: () => void, canReply?: () => boolean): Promise<UploadResponse> {
    if (signal?.aborted) return Promise.reject(new AttachmentUploadError("aborted"));
    return new Promise((resolve, reject) => {
      const settle = (error: AttachmentUploadError) => {
        const entry = this.pending.get(frame.id);
        if (!entry) return;
        this.pending.delete(frame.id);
        entry.cleanup();
        reject(error);
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const startTimer = () => {
        if (timer === undefined && this.pending.has(frame.id)) {
          timer = setTimeout(() => settle(new AttachmentUploadError("timeout", true)), timeoutMs);
        }
      };
      const abort = () => settle(new AttachmentUploadError("aborted"));
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        cleanupTransport?.();
      };
      this.pending.set(frame.id, { frame, canReply, resolve, reject, cleanup });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        if (!dispatch(startTimer, settle)) settle(new AttachmentUploadError("disconnected", true));
      } catch {
        settle(new AttachmentUploadError("disconnected", true));
      }
    });
  }

  receive(input: ServerFrame): boolean {
    if (!("in_reply_to" in input) || !input.in_reply_to) return false;
    const entry = this.pending.get(input.in_reply_to);
    if (!entry || entry.canReply?.() === false) return false;
    if (input.type !== "attachment_capabilities" && input.type !== "attachment_state"
      && input.type !== "attachment_error" && input.type !== "attachment_discarded" && input.type !== "protocol_error") return false;
    const parsed = serverFrameSchema.safeParse(input);
    if (!parsed.success) return false;
    const frame = parsed.data;
    const request = entry.frame;
    if ("target_channel_id" in frame && frame.target_channel_id !== request.channel_id) return false;
    const isCapability = request.type === "attachment_capabilities_request";
    if (frame.type === "protocol_error") {
      if (!isCapability) return false;
    } else if (frame.type === "attachment_capabilities" || frame.type === "attachment_state" || frame.type === "attachment_error" || frame.type === "attachment_discarded") {
      if (frame.session_id !== request.session_id) return false;
      if (isCapability) {
        if (frame.type !== "attachment_capabilities") return false;
      } else if (request.type === "attachment_discard") {
        if ((frame.type !== "attachment_discarded" && frame.type !== "attachment_error") ||
          frame.upload_scope !== request.upload_scope || frame.attachment_id !== request.attachment_id) return false;
      } else {
        if ((frame.type !== "attachment_state" && frame.type !== "attachment_error") || frame.upload_scope !== request.upload_scope
          || frame.upload_id !== request.upload_id) return false;
      }
    } else return false;
    this.pending.delete(request.id);
    entry.cleanup();
    if (frame.type === "protocol_error") entry.reject(new AttachmentUploadError("unsupported"));
    else if (frame.type === "attachment_error") entry.reject(new AttachmentUploadError(frame.code, frame.retryable));
    else entry.resolve(frame);
    return true;
  }

  reset(): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      entry.cleanup();
      entry.reject(new AttachmentUploadError("disconnected", true));
    }
  }
}
