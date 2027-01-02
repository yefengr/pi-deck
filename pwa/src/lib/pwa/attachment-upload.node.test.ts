import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadHeaderSchema } from "@pi-air/protocol/outer";
import type { FileCallbacks, SendUpload, UploadHeader } from "../pi-air/file-route";
import {
  ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_IN_FLIGHT, ATTACHMENT_MAX_MESSAGE_BYTES, PROTOCOL_VERSION, clientFrameSchema,
  type AttachmentDescriptor, type ClientFrame, type ServerFrame,
} from "@pi-air/protocol/session";
import { AttachmentUploadClient, AttachmentUploadError } from "./attachment-upload";
import type { TimelineScope } from "./timeline-runtime";
import type { AttachmentCapability } from "./attachment-upload-types";

vi.mock("./attachment-upload-prepare", () => {
  let tail: Promise<unknown> = Promise.resolve();
  return { prepareAttachmentFile(file: File) {
    const next = tail.then(async () => ({ sha256: createHash("sha256").update(new Uint8Array(await file.arrayBuffer())).digest("hex") }));
    tail = next.catch(() => undefined);
    return next;
  } };
});

type AttachmentRequest = Extract<ClientFrame, { type: `attachment_${string}` }>;
type Request = AttachmentRequest | UploadHeader;
type RequestType = Request["type"];
type ErrorCode = Extract<ServerFrame, { type: "attachment_error" }>["code"];
const scope: TimelineScope = {
  deviceId: "device", endpointId: "endpoint", runtimeInstanceId: "runtime", sessionId: "session",
  selfSenderRef: "sender", channelId: "channel", leafId: "leaf",
};
const clients: AttachmentUploadClient[] = [];
afterEach(() => {
  clients.splice(0).forEach((client) => client.dispose());
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function file(size: number, name = "file.bin"): File {
  return new File([new Uint8Array(size).fill(123)], name);
}
class Transport {
  frames: Request[] = [];
  held: Request[] = [];
  hold = new Set<RequestType>();
  uploadScope = "lease";
  states = new Map<string, { bytes: number; descriptor: AttachmentDescriptor; complete: boolean; cancelled: boolean }>();
  uploads = new Map<string, { bytes: Uint8Array; callbacks: FileCallbacks }>();
  error?: { type: RequestType; code: ErrorCode; retryable: boolean };
  capability: AttachmentCapability = { status: "unknown" };
  inFlight = 0;
  maxInFlight = 0;
  deferUpload = false;
  client: AttachmentUploadClient;
  constructor(timeout = 2000, private readonly onBlockCount?: (delta: number) => void) {
    this.client = new AttachmentUploadClient({ onCapabilityChange: (value) => { this.capability = value; }, requestTimeoutMs: timeout, chunkTimeoutMs: timeout });
    clients.push(this.client);
  }
  send = (input: ClientFrame): boolean => {
    expect(clientFrameSchema.safeParse(input).success).toBe(true);
    this.queue(input as AttachmentRequest);
    return true;
  };
  sendUpload: SendUpload = (header, bytes, callbacks) => {
    expect(uploadHeaderSchema.safeParse(header).success).toBe(true);
    expect(header.length).toBe(bytes.byteLength);
    this.uploads.set(header.id, { bytes, callbacks });
    ++this.inFlight;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    this.onBlockCount?.(1);
    callbacks.signal.addEventListener("abort", () => {
      --this.inFlight;
      this.onBlockCount?.(-1);
    }, { once: true });
    if (!this.deferUpload) {
      callbacks.sent();
      callbacks.admitted("accepted");
    }
    this.queue(header);
    return true;
  };
  private queue(frame: Request): void {
    this.frames.push(frame);
    if (this.hold.has(frame.type)) this.held.push(frame);
    else queueMicrotask(() => this.answer(frame));
  }
  replyBase(frame: Request) {
    return { protocol_version: PROTOCOL_VERSION, in_reply_to: frame.id, target_channel_id: frame.channel_id,
      session_id: frame.session_id, upload_scope: this.uploadScope };
  }
  uploadFrames(): UploadHeader[] { return this.frames.filter((frame) => frame.type === "upload"); }
  answer(frame: Request, emit = true): ServerFrame {
    const base = this.replyBase(frame);
    let response: ServerFrame;
    if (frame.type === "attachment_capabilities_request") {
      response = { ...base, type: "attachment_capabilities", max_file_bytes: ATTACHMENT_MAX_FILE_BYTES,
        max_message_bytes: ATTACHMENT_MAX_MESSAGE_BYTES, max_attachments: ATTACHMENT_MAX_COUNT,
        chunk_bytes: ATTACHMENT_CHUNK_BYTES, max_in_flight: ATTACHMENT_MAX_IN_FLIGHT };
    } else if (frame.type === "attachment_discard") {
      const state = [...this.states.values()].find((item) => item.descriptor.attachment_id === frame.attachment_id);
      if (state) state.cancelled = true;
      response = { ...base, type: "attachment_discarded", attachment_id: frame.attachment_id, status: "cancelled" };
    } else {
      const upload_id = frame.upload_id;
      if (this.error?.type === frame.type) {
        const error = this.error;
        this.error = undefined;
        response = { ...base, type: "attachment_error", upload_id, code: error.code, retryable: error.retryable };
      } else {
        if (frame.type === "attachment_begin") {
          this.states.set(upload_id, { bytes: 0, complete: false, cancelled: false, descriptor: {
            attachment_id: `attachment-${upload_id}`, file_name: frame.file_name, mime_type: frame.mime_type,
            byte_length: frame.byte_length, sha256: frame.sha256, ...(frame.preview ? { preview: frame.preview } : {}),
          } });
        }
        const state = this.states.get(upload_id);
        if (!state) response = { ...base, type: "attachment_error", upload_id, code: "not_found", retryable: false };
        else if (frame.type === "upload" && (frame.offset > state.bytes
          || (frame.offset < state.bytes && frame.offset + frame.length > state.bytes))) {
          response = { ...base, type: "attachment_error", upload_id, code: "offset_mismatch", retryable: false };
        } else {
          if (frame.type === "upload") state.bytes = Math.max(state.bytes, frame.offset + frame.length);
          if (frame.type === "attachment_finish") {
            expect(state.bytes).toBe(state.descriptor.byte_length);
            state.complete = true;
          }
          if (frame.type === "attachment_cancel") state.cancelled = true;
          response = state.cancelled
            ? { ...base, type: "attachment_state", upload_id, status: "cancelled", received_bytes: state.bytes }
            : state.complete
              ? { ...base, type: "attachment_state", upload_id, status: "complete", received_bytes: state.bytes, attachment: state.descriptor }
              : { ...base, type: "attachment_state", upload_id, status: "receiving", received_bytes: state.bytes };
        }
      }
    }
    if (emit) this.client.receive(response);
    return response;
  }
  async connect(nextScope = scope, upload = this.sendUpload) {
    this.client.connect(nextScope, this.send, upload);
    await vi.waitFor(() => expect(this.capability.status).toBe("supported"));
  }
  async heldFrame<T extends RequestType>(type: T, id?: string): Promise<Extract<Request, { type: T }>> {
    const matches = (frame: Request) => frame.type === type && (!id || ("upload_id" in frame && frame.upload_id === id));
    await vi.waitFor(() => expect(this.held.some(matches)).toBe(true));
    return this.held.splice(this.held.findIndex(matches), 1)[0] as Extract<Request, { type: T }>;
  }
}
function rejection<T>(promise: Promise<T>): Promise<unknown> { return promise.catch((error: unknown) => error); }

describe("AttachmentUploadClient", () => {
  it("sends ordered exact binary bytes including the short tail, and finishes empty files without data frames", async () => {
    const transport = new Transport();
    await transport.connect();
    const input = Uint8Array.from({ length: ATTACHMENT_CHUNK_BYTES * 2 + 7 }, (_, index) => Math.floor(index / 101) % 256);
    const source = new File([input], "file.bin");
    const progress = vi.fn();
    const descriptor = await transport.client.upload(source, "one", progress);
    expect(descriptor.byte_length).toBe(source.size);
    expect(descriptor.mime_type).toBe("application/octet-stream");
    expect(descriptor.sha256).toBe(createHash("sha256").update(input).digest("hex"));
    const chunks = transport.uploadFrames();
    expect(chunks.map((frame) => [frame.offset, frame.length])).toEqual([
      [0, ATTACHMENT_CHUNK_BYTES], [ATTACHMENT_CHUNK_BYTES, ATTACHMENT_CHUNK_BYTES], [2 * ATTACHMENT_CHUNK_BYTES, 7],
    ]);
    const received = Buffer.concat(chunks.map((chunk) => transport.uploads.get(chunk.id)!.bytes));
    expect(received.equals(Buffer.from(input))).toBe(true);
    expect(progress).toHaveBeenLastCalledWith({ status: "uploading", receivedBytes: source.size });
    expect((await transport.client.upload(file(0), "empty", vi.fn())).byte_length).toBe(0);
    expect(transport.uploadFrames().some((frame) => frame.upload_id === "empty")).toBe(false);
  });

  it("fills one file's pipeline, caps the page across clients, and hands the next slot to a waiter", async () => {
    let inFlight = 0;
    let peak = 0;
    const onBlockCount = (delta: number) => { inFlight += delta; peak = Math.max(peak, inFlight); };
    const first = new Transport(2000, onBlockCount);
    const second = new Transport(2000, onBlockCount);
    await first.connect();
    await second.connect({ ...scope, channelId: "other" });
    first.hold.add("upload");
    const a = first.client.upload(file(ATTACHMENT_CHUNK_BYTES * (ATTACHMENT_MAX_IN_FLIGHT + 2)), "one", vi.fn());
    await vi.waitFor(() => expect(first.held).toHaveLength(ATTACHMENT_MAX_IN_FLIGHT));
    second.hold.add("attachment_begin");
    const b = second.client.upload(file(1), "two", vi.fn());
    const begin = await second.heldFrame("attachment_begin");
    second.answer(begin);
    await vi.waitFor(() => expect(second.states.get("two")?.bytes).toBe(0));
    expect(second.uploadFrames()).toHaveLength(0);
    first.answer(await first.heldFrame("upload"));
    first.answer(await first.heldFrame("upload"));
    await vi.waitFor(() => expect(second.uploadFrames()).toHaveLength(1), { timeout: 500 });
    await b;
    first.hold.clear();
    first.held.splice(0).forEach((frame) => first.answer(frame));
    await a;
    expect(first.frames.filter((frame) => frame.type === "attachment_status_request")).toHaveLength(1);
    expect(peak).toBe(ATTACHMENT_MAX_IN_FLIGHT);
    expect(inFlight).toBe(0);
  });

  it.each(["gap_first", "busy_first"] as const)("coalesces %s failures into one status and fresh window", async (first) => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("upload");
    transport.deferUpload = true;
    const count = ATTACHMENT_MAX_IN_FLIGHT;
    const upload = transport.client.upload(file(count * ATTACHMENT_CHUNK_BYTES), "one", vi.fn());
    await vi.waitFor(() => expect(transport.held).toHaveLength(count));
    const old = transport.uploadFrames();
    for (const chunk of old) transport.uploads.get(chunk.id)!.callbacks.sent();
    for (const chunk of old.slice(1)) transport.uploads.get(chunk.id)!.callbacks.admitted("accepted");
    const busy = () => transport.uploads.get(old[0].id)!.callbacks.admitted("busy");
    if (first === "busy_first") busy();
    for (const chunk of old.slice(1)) expect(transport.answer(chunk)).toMatchObject({ code: "offset_mismatch" });
    if (first === "gap_first") busy();
    transport.deferUpload = false;
    transport.hold.clear();
    await upload;
    const fresh = transport.uploadFrames().slice(count);
    expect(fresh.map((chunk) => chunk.offset)).toEqual(old.map((chunk) => chunk.offset));
    expect(new Set(transport.uploadFrames().map((chunk) => chunk.id)).size).toBe(2 * count);
    expect(old.every((chunk) => transport.uploads.get(chunk.id)!.callbacks.signal.aborted)).toBe(true);
    expect(transport.client.receive(transport.answer(old[0], false))).toBe(false);
    expect(transport.frames.filter((frame) => frame.type === "attachment_status_request")).toHaveLength(2);
    expect(transport.frames.filter((frame) => frame.type === "attachment_finish")).toHaveLength(1);
  });

  it("accepts a cumulative duplicate ACK and never regresses on older valid positions", async () => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("upload");
    const size = 2 * ATTACHMENT_CHUNK_BYTES + 9;
    const progress = vi.fn();
    const upload = transport.client.upload(file(size), "one", progress);
    await vi.waitFor(() => expect(transport.held).toHaveLength(3));
    const chunks = transport.uploadFrames();
    const acks = chunks.map((chunk) => transport.answer(chunk, false));
    const duplicate = transport.answer(chunks[0], false);
    expect(duplicate).toMatchObject({ received_bytes: size });
    expect(transport.client.receive(duplicate)).toBe(true);
    expect(transport.client.receive(acks[1])).toBe(true);
    expect(transport.client.receive(acks[2])).toBe(true);
    await upload;
    expect(progress.mock.calls.flatMap(([value]) => value.status === "uploading" ? [value.receivedBytes] : [])).toEqual([0, size]);
    expect(transport.uploadFrames()).toHaveLength(3);
  });

  it.each(["before_end", "not_boundary", "queued_only"] as const)("fails on %s block acknowledgements", async (mode) => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("upload");
    transport.deferUpload = true;
    const result = rejection(transport.client.upload(file(2 * ATTACHMENT_CHUNK_BYTES), "one", vi.fn()));
    await vi.waitFor(() => expect(transport.held).toHaveLength(2));
    const [first, second] = transport.uploadFrames();
    const reply = { ...transport.replyBase(first), type: "attachment_state" as const, status: "receiving" as const,
      upload_id: "one", received_bytes: mode === "before_end" ? 0 : mode === "not_boundary"
        ? ATTACHMENT_CHUNK_BYTES + 1 : 2 * ATTACHMENT_CHUNK_BYTES };
    expect(transport.client.receive(reply)).toBe(false);
    transport.uploads.get(first.id)!.callbacks.sent();
    if (mode === "not_boundary") transport.uploads.get(second.id)!.callbacks.sent();
    for (const mutation of [{ target_channel_id: "other" }, { session_id: "other" }, { upload_scope: "other" }, { upload_id: "other" }]) {
      expect(transport.client.receive({ ...reply, ...mutation })).toBe(false);
    }
    expect(transport.client.receive(reply)).toBe(true);
    expect(await result).toMatchObject({ code: "invalid_upload" });
    expect(transport.frames.some((frame) => frame.type === "attachment_finish")).toBe(false);
    expect(transport.uploads.get(second.id)!.callbacks.signal.aborted).toBe(true);
  });

  it("does not start the block timeout in the local queue or before admission, and ignores admission after a business reply", async () => {
    const transport = new Transport(100);
    await transport.connect();
    transport.hold.add("upload");
    transport.deferUpload = true;
    const upload = transport.client.upload(file(1), "one", vi.fn());
    const chunk = await transport.heldFrame("upload");
    const { callbacks } = transport.uploads.get(chunk.id)!;
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(200);
    expect(callbacks.signal.aborted).toBe(false);
    callbacks.sent();
    await vi.advanceTimersByTimeAsync(200);
    expect(callbacks.signal.aborted).toBe(false);
    transport.answer(chunk);
    expect(callbacks.signal.aborted).toBe(true);
    callbacks.admitted("busy");
    await upload;
    expect(transport.frames.filter((frame) => frame.type === "attachment_status_request")).toHaveLength(1);
  });

  it.each(["accepted", "timeout"] as const)("recovers a missing block reply after %s via status without resending written bytes", async (route) => {
    const transport = new Transport(100);
    await transport.connect();
    transport.hold.add("upload");
    transport.deferUpload = true;
    const upload = transport.client.upload(file(1), "one", vi.fn());
    const chunk = await transport.heldFrame("upload");
    const { callbacks } = transport.uploads.get(chunk.id)!;
    const late = transport.answer(chunk, false);
    vi.useFakeTimers();
    callbacks.sent();
    callbacks.admitted(route);
    await vi.advanceTimersByTimeAsync(200);
    expect(callbacks.signal.aborted).toBe(true);
    expect(transport.client.receive(late)).toBe(false);
    await expect(upload).resolves.toMatchObject({ byte_length: 1 });
    expect(transport.frames.filter((frame) => frame.type === "attachment_status_request")).toHaveLength(2);
    expect(transport.uploadFrames()).toHaveLength(1);
  });

  it("retries a stalled offset at most three times with new IDs", async () => {
    const transport = new Transport();
    await transport.connect(scope, (header, bytes, callbacks) => {
      transport.error = { type: "upload", code: "busy", retryable: true };
      return transport.sendUpload(header, bytes, callbacks);
    });
    await expect(transport.client.upload(file(1), "one", vi.fn())).rejects.toMatchObject({ code: "busy" });
    const chunks = transport.uploadFrames();
    expect(chunks.map((chunk) => chunk.offset)).toEqual([0, 0, 0, 0]);
    expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(4);
    expect(transport.frames.filter((frame) => frame.type === "attachment_finish")).toHaveLength(0);
  });

  it.each(["regressed", "unaligned", "beyond_sent", "not_found", "valid"] as const)(
    "recovery checks %s status against the confirmed and previously sent range", async (mode) => {
      const transport = new Transport();
      await transport.connect();
      transport.hold.add("upload");
      transport.deferUpload = true;
      const progress = vi.fn();
      const upload = rejection(transport.client.upload(file(3 * ATTACHMENT_CHUNK_BYTES), "one", progress));
      await vi.waitFor(() => expect(transport.held).toHaveLength(3));
      const [first, second] = transport.uploadFrames();
      transport.uploads.get(first.id)!.callbacks.sent();
      transport.uploads.get(second.id)!.callbacks.sent();
      transport.answer(first);
      await vi.waitFor(() => expect(progress).toHaveBeenLastCalledWith({ status: "uploading", receivedBytes: ATTACHMENT_CHUNK_BYTES }));
      transport.hold.add("attachment_status_request");
      transport.uploads.get(second.id)!.callbacks.admitted("busy");
      const status = await transport.heldFrame("attachment_status_request");
      const base = { ...transport.replyBase(status), upload_id: "one" };
      if (mode === "not_found") {
        expect(transport.client.receive({ ...base, type: "attachment_error", code: "not_found", retryable: false })).toBe(true);
      } else {
        const positions = { regressed: 0, unaligned: ATTACHMENT_CHUNK_BYTES + 1,
          beyond_sent: 3 * ATTACHMENT_CHUNK_BYTES, valid: 2 * ATTACHMENT_CHUNK_BYTES };
        if (mode === "valid") {
          transport.states.get("one")!.bytes = positions.valid;
          transport.deferUpload = false;
          transport.hold.clear();
        }
        expect(transport.client.receive({ ...base, type: "attachment_state", status: "receiving", received_bytes: positions[mode] })).toBe(true);
      }
      expect(transport.frames.filter((frame) => frame.type === "attachment_begin")).toHaveLength(1);
      if (mode === "valid") {
        expect(await upload).toMatchObject({ byte_length: 3 * ATTACHMENT_CHUNK_BYTES });
        expect(transport.uploadFrames().slice(3).map((chunk) => chunk.offset)).toEqual([2 * ATTACHMENT_CHUNK_BYTES]);
      } else {
        expect(await upload).toMatchObject({ code: mode === "not_found" ? "not_found" : "invalid_upload" });
        expect(transport.uploadFrames()).toHaveLength(3);
        expect(transport.frames.some((frame) => frame.type === "attachment_finish")).toBe(false);
      }
    },
  );

  it("does not read ahead or send a slice whose read finishes after cancellation", async () => {
    const transport = new Transport();
    await transport.connect();
    const source = file(ATTACHMENT_CHUNK_BYTES + 1);
    const actualSlice = source.slice.bind(source);
    let finishRead!: (bytes: ArrayBuffer) => void;
    const slice = vi.spyOn(source, "slice").mockImplementation((start, end) => {
      const chunk = actualSlice(start, end);
      vi.spyOn(chunk, "arrayBuffer").mockImplementation(() => new Promise((resolve) => { finishRead = resolve; }));
      return chunk;
    });
    const controller = new AbortController();
    const stopped = rejection(transport.client.upload(source, "stopped", vi.fn(), controller.signal));
    await vi.waitFor(() => expect(finishRead).toBeTypeOf("function"));
    expect(slice.mock.calls).toEqual([[0, ATTACHMENT_CHUNK_BYTES]]);
    controller.abort();
    await transport.client.upload(file(1), "other", vi.fn());
    finishRead(new ArrayBuffer(ATTACHMENT_CHUNK_BYTES));
    expect(await stopped).toMatchObject({ code: "aborted" });
    expect(transport.uploadFrames().map((chunk) => chunk.upload_id)).toEqual(["other"]);
  });

  it("does not let a stale sent callback raise the resumed status limit", async () => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("upload");
    transport.deferUpload = true;
    const upload = rejection(transport.client.upload(file(1), "one", vi.fn()));
    const chunk = await transport.heldFrame("upload");
    const { callbacks } = transport.uploads.get(chunk.id)!;
    transport.client.disconnect();
    expect(callbacks.signal.aborted).toBe(true);
    callbacks.sent();
    transport.states.get("one")!.bytes = 1;
    await transport.connect({ ...scope, channelId: "new" });
    expect(await upload).toMatchObject({ code: "invalid_upload" });
    expect(transport.frames.some((frame) => frame.type === "attachment_finish")).toBe(false);
  });

  it("requires the dedicated binary sender and never falls back to a text chunk", async () => {
    const transport = new Transport();
    transport.client.connect(scope, transport.send);
    await vi.waitFor(() => expect(transport.capability.status).toBe("supported"));
    await expect(transport.client.upload(file(1), "one", vi.fn())).rejects.toMatchObject({ code: "unsupported" });
    expect(transport.frames.map((frame) => frame.type)).toEqual(["attachment_capabilities_request"]);
  });

  it.each(["false", "stale", "closed"] as const)("pauses on %s and only checks status after the rebind", async (mode) => {
    const transport = new Transport();
    await transport.connect(scope, (_header, _bytes, callbacks) => {
      if (mode === "false") return false;
      callbacks.sent();
      callbacks.admitted(mode);
      return true;
    });
    const upload = transport.client.upload(file(1), "one", vi.fn());
    await vi.waitFor(() => expect(transport.capability.status).toBe("unknown"));
    expect(transport.frames.filter((frame) => frame.type === "attachment_status_request")).toHaveLength(1);
    await transport.connect({ ...scope, channelId: "rebound" });
    await upload;
    expect(transport.frames.filter((frame) => frame.channel_id === "rebound").map((frame) => frame.type)).toEqual([
      "attachment_capabilities_request", "attachment_status_request", "upload", "attachment_finish",
    ]);
  });

  it("terminates route denial without querying status again", async () => {
    const transport = new Transport();
    await transport.connect(scope, (_header, _bytes, callbacks) => {
      callbacks.sent();
      callbacks.admitted("denied");
      return true;
    });
    await expect(transport.client.upload(file(1), "one", vi.fn())).rejects.toMatchObject({ code: "invalid_scope" });
    expect(transport.frames.filter((frame) => frame.type === "attachment_status_request")).toHaveLength(1);
  });

  it("does not extend the 30-second short-reconnect budget without progress", async () => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("upload");
    const upload = rejection(transport.client.upload(file(1), "one", vi.fn()));
    await transport.heldFrame("upload");
    vi.useFakeTimers();
    transport.client.disconnect();
    await vi.advanceTimersByTimeAsync(29_000);
    transport.client.disconnect();
    await vi.advanceTimersByTimeAsync(1001);
    expect(await upload).toMatchObject({ code: "timeout" });
    vi.useRealTimers();
    await transport.connect({ ...scope, channelId: "late" });
    expect(transport.frames.filter((frame) => frame.channel_id === "late").map((frame) => frame.type)).toEqual(["attachment_capabilities_request"]);
  });

  it("strictly matches requests, channel, session, upload id and scope", async () => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("attachment_status_request");
    const upload = transport.client.upload(file(1), "one", vi.fn());
    const request = await transport.heldFrame("attachment_status_request");
    const response = { ...transport.replyBase(request), type: "attachment_error" as const,
      upload_id: "one", code: "not_found" as const, retryable: false };
    for (const mutation of [{ in_reply_to: "unrelated" }, { target_channel_id: "other" },
      { session_id: "other" }, { upload_scope: "other" }, { upload_id: "other" }, { unexpected: true }]) {
      expect(transport.client.receive({ ...response, ...mutation } as ServerFrame)).toBe(false);
    }
    transport.hold.clear();
    expect(transport.client.receive(response)).toBe(true);
    expect(transport.client.receive(response)).toBe(false);
    await upload;
  });

  it("discards released descriptors and strictly separates attachment reply identity from upload requests", async () => {
    const transport = new Transport();
    await transport.connect();
    const descriptor = await transport.client.upload(file(1), "one", vi.fn());
    transport.client.release("one");
    transport.hold.add("attachment_discard");
    const discard = transport.client.cancelAttachment(descriptor.attachment_id, "lease");
    const request = await transport.heldFrame("attachment_discard");
    const response = { ...transport.replyBase(request), type: "attachment_discarded" as const,
      attachment_id: descriptor.attachment_id, status: "cancelled" as const };
    for (const mutation of [{ in_reply_to: "unrelated" }, { target_channel_id: "other" }, { session_id: "other" },
      { upload_scope: "other" }, { attachment_id: "other" }, { upload_id: "one" }, { unexpected: true }]) {
      expect(transport.client.receive({ ...response, ...mutation } as ServerFrame)).toBe(false);
    }
    expect(transport.client.receive({ ...transport.replyBase(request), type: "attachment_state", upload_id: descriptor.attachment_id,
      status: "cancelled", received_bytes: 0 })).toBe(false);
    expect(transport.client.receive({ ...transport.replyBase(request), type: "attachment_error", upload_id: descriptor.attachment_id,
      code: "not_found", retryable: false })).toBe(false);
    expect(transport.client.receive(response)).toBe(true);
    await discard;
    expect(transport.client.receive(response)).toBe(false);
    transport.hold.add("attachment_status_request");
    const uploading = transport.client.upload(file(1), descriptor.attachment_id, vi.fn());
    const status = await transport.heldFrame("attachment_status_request");
    expect(transport.client.receive({ ...response, in_reply_to: status.id })).toBe(false);
    expect(transport.client.receive({ ...transport.replyBase(status), type: "attachment_error", attachment_id: descriptor.attachment_id,
      code: "not_found", retryable: false })).toBe(false);
    transport.hold.clear();
    transport.answer(status);
    await uploading;
  });

  it.each(["retained", "error"] as const)("settles only the matching descriptor cleanup %s reply", async (mode) => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("attachment_discard");
    const discard = transport.client.cancelAttachment("restored", "lease");
    const request = await transport.heldFrame("attachment_discard");
    const base = { ...transport.replyBase(request), attachment_id: "restored" };
    expect(transport.client.receive(mode === "retained" ? { ...base, type: "attachment_discarded", status: "retained" }
      : { ...base, type: "attachment_error", code: "not_found", retryable: false })).toBe(true);
    await discard;
    expect(transport.frames.filter((frame) => frame.type === "attachment_begin")).toHaveLength(0);
  });

  it("keeps only exact descriptor cleanup intentions offline and sends after lease confirmation", async () => {
    const transport = new Transport();
    await transport.connect();
    transport.client.disconnect();
    await transport.client.cancelAttachment("restored", "lease");
    expect(transport.frames.some((frame) => frame.type === "attachment_discard")).toBe(false);
    await transport.connect({ ...scope, channelId: "new" });
    await vi.waitFor(() => expect(transport.frames.findLast((frame) => frame.type === "attachment_discard")).toMatchObject({
      channel_id: "new", attachment_id: "restored", upload_scope: "lease",
    }));
  });

  it.each(["runtimeInstanceId", "sessionId", "deviceId", "endpointId", "selfSenderRef", "lease"] as const)(
    "never retargets descriptor cleanup after changing %s", async (key) => {
      const transport = new Transport();
      await transport.connect();
      transport.client.disconnect();
      await transport.client.cancelAttachment("restored", "lease");
      if (key === "lease") transport.uploadScope = "new-lease";
      await transport.connect(key === "lease" ? { ...scope, channelId: "new" } : { ...scope, [key]: "other", channelId: "new" });
      expect(transport.frames.some((frame) => frame.type === "attachment_discard")).toBe(false);
    });

  it("keeps files across disconnect and resumes after a lost chunk acknowledgement by status", async () => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("upload");
    const source = file(ATTACHMENT_CHUNK_BYTES + 4);
    const hash = vi.spyOn(source, "arrayBuffer");
    const upload = transport.client.upload(source, "one", vi.fn());
    const lost = await transport.heldFrame("upload");
    transport.client.disconnect();
    const oldReply = transport.answer(lost, false); // 已经写入，但旧回执不能消费。
    expect(transport.client.receive(oldReply)).toBe(false);
    transport.hold.clear();
    await transport.connect({ ...scope, channelId: "channel-new", leafId: "leaf-new" });
    await upload;
    expect(hash).toHaveBeenCalledTimes(1);
    const chunks = transport.uploadFrames().filter((frame) => frame.channel_id === "channel-new");
    expect(chunks.map((frame) => frame.offset)).toEqual([ATTACHMENT_CHUNK_BYTES]);
    expect(transport.frames.filter((frame) => frame.type === "attachment_begin")).toHaveLength(1);
  });

  it("does not interrupt on leaf changes or reupload complete local/remote files", async () => {
    const transport = new Transport();
    await transport.connect();
    const source = file(3);
    const complete = await transport.client.upload(source, "one", vi.fn());
    const count = transport.frames.length;
    transport.client.connect({ ...scope, leafId: "next" }, transport.send, transport.sendUpload);
    expect(await transport.client.upload(source, "one", vi.fn())).toEqual(complete);
    expect(transport.frames).toHaveLength(count);
    transport.client.release("one");
    expect(await transport.client.upload(source, "one", vi.fn())).toEqual(complete);
    expect(transport.uploadFrames()).toHaveLength(1);
    expect(transport.frames.filter((frame) => frame.type === "attachment_cancel")).toHaveLength(0);
  });

  it("rejects reuse of an upload id with a different File and validates file metadata", async () => {
    const transport = new Transport();
    await transport.connect();
    await transport.client.upload(file(1), "one", vi.fn());
    await expect(transport.client.upload(file(1), "one", vi.fn())).rejects.toMatchObject({ code: "invalid_upload" });
    await expect(transport.client.upload(file(1, "bad\nname"), "bad", vi.fn())).rejects.toMatchObject({ code: "invalid_upload" });
    const huge = file(0);
    Object.defineProperty(huge, "size", { value: ATTACHMENT_MAX_FILE_BYTES + 1 });
    await expect(transport.client.upload(huge, "large", vi.fn())).rejects.toMatchObject({ code: "too_large" });
  });

  it("cancels one file synchronously while another continues and ignores a late finish", async () => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("attachment_finish");
    const first = rejection(transport.client.upload(file(1), "one", vi.fn()));
    const finish = await transport.heldFrame("attachment_finish", "one");
    await transport.client.cancel("one");
    expect(await first).toMatchObject({ code: "aborted" });
    const late = transport.answer(finish);
    expect(transport.client.receive(late)).toBe(false);
    transport.hold.clear();
    expect((await transport.client.upload(file(1), "two", vi.fn())).byte_length).toBe(1);
    const count = transport.frames.length;
    await transport.client.cancel("unknown");
    expect(transport.frames).toHaveLength(count);
  });

  it("checks cancellation after hash and before finish including reentrant progress callbacks", async () => {
    const transport = new Transport();
    await transport.connect();
    const source = file(1);
    let resolveHash!: (value: ArrayBuffer) => void;
    const hash = vi.spyOn(source, "arrayBuffer").mockImplementation(() => new Promise((resolve) => { resolveHash = resolve; }));
    const upload = rejection(transport.client.upload(source, "one", vi.fn()));
    await vi.waitFor(() => expect(hash).toHaveBeenCalled());
    await transport.client.cancel("one");
    expect(await upload).toMatchObject({ code: "aborted" });
    resolveHash(new ArrayBuffer(1));
    await expect(transport.client.upload(file(1), "two", (progress) => {
      if (progress.status === "uploading" && progress.receivedBytes === 1) void transport.client.cancel("two");
    })).rejects.toMatchObject({ code: "aborted" });
    expect(transport.frames.some((frame) => frame.type === "attachment_begin" && frame.upload_id === "one")).toBe(false);
    expect(transport.frames.some((frame) => frame.type === "attachment_finish" && frame.upload_id === "two")).toBe(false);
  });

  it("retains offline cancellation intentions only for the same target and lease", async () => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("upload");
    const upload = rejection(transport.client.upload(file(1), "one", vi.fn()));
    const chunk = await transport.heldFrame("upload");
    transport.client.disconnect();
    expect(transport.uploads.get(chunk.id)!.callbacks.signal.aborted).toBe(true);
    await transport.client.cancel("one");
    expect(await upload).toMatchObject({ code: "aborted" });
    expect(transport.frames.some((frame) => frame.type === "attachment_cancel")).toBe(false);
    await transport.connect({ ...scope, channelId: "new" });
    await vi.waitFor(() => expect(transport.frames.some((frame) => frame.type === "attachment_cancel" && frame.channel_id === "new")).toBe(true));
  });

  it.each(["runtimeInstanceId", "sessionId", "deviceId", "endpointId", "selfSenderRef"] as const)("never retargets live uploads after changing %s", async (key) => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("upload");
    const upload = rejection(transport.client.upload(file(1), "one", vi.fn()));
    await transport.heldFrame("upload");
    await transport.connect({ ...scope, [key]: "different", channelId: "new" });
    expect(await upload).toMatchObject({ code: "invalid_scope" });
    await transport.client.cancel("one");
    expect(transport.frames.filter((frame) => frame.channel_id === "new").every((frame) => frame.type === "attachment_capabilities_request")).toBe(true);
  });

  it("invalidates an old lease even on the same target", async () => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("upload");
    const upload = rejection(transport.client.upload(file(1), "one", vi.fn()));
    await transport.heldFrame("upload");
    transport.client.disconnect();
    transport.uploadScope = "new-lease";
    await transport.connect({ ...scope, channelId: "new" });
    expect(await upload).toMatchObject({ code: "invalid_scope" });
    expect(transport.frames.filter((frame) => frame.channel_id === "new")).toHaveLength(1);
  });

  it.each(["no_space", "io_error", "integrity_mismatch", "offset_mismatch"] as const)("exposes fixed %s errors and retries through status with the cached hash", async (code) => {
    const transport = new Transport();
    await transport.connect();
    const source = file(1);
    const hash = vi.spyOn(source, "arrayBuffer");
    transport.error = { type: "upload", code, retryable: true };
    const error = await rejection(transport.client.upload(source, "one", vi.fn()));
    expect(error).toBeInstanceOf(AttachmentUploadError);
    expect(error).toMatchObject({ code, retryable: true, message: `Attachment upload: ${code}` });
    await transport.client.upload(source, "one", vi.fn());
    expect(hash).toHaveBeenCalledTimes(1);
    expect(transport.frames.filter((frame) => frame.type === "attachment_status_request")).toHaveLength(2);
  });

  it("times out safely and confirms a lost finish before returning the already complete descriptor", async () => {
    const transport = new Transport(25);
    await transport.connect();
    transport.hold.add("attachment_finish");
    const source = file(1);
    const upload = rejection(transport.client.upload(source, "one", vi.fn()));
    const finish = await transport.heldFrame("attachment_finish");
    expect(await upload).toMatchObject({ code: "timeout", retryable: true });
    transport.answer(finish);
    transport.hold.clear();
    await transport.client.upload(source, "one", vi.fn());
    expect(transport.uploadFrames()).toHaveLength(1);
    expect(transport.frames.filter((frame) => frame.type === "attachment_finish")).toHaveLength(1);
  });

  it.each(["protocol_error", "timeout"])("downgrades legacy capability %s without consuming unrelated errors", async (mode) => {
    const capabilities: AttachmentCapability[] = [];
    const client = new AttachmentUploadClient({ requestTimeoutMs: 25, onCapabilityChange: (value) => capabilities.push(value) });
    clients.push(client);
    let request!: AttachmentRequest;
    client.connect(scope, (frame) => { request = frame as AttachmentRequest; return true; });
    expect(client.receive({ protocol_version: PROTOCOL_VERSION, type: "protocol_error", in_reply_to: "unrelated", code: "unsupported_type", message: "legacy" })).toBe(false);
    if (mode === "protocol_error") {
      expect(client.receive({ protocol_version: PROTOCOL_VERSION, type: "protocol_error", in_reply_to: request.id, code: "unsupported_type", message: "legacy" })).toBe(true);
    }
    await vi.waitFor(() => expect(capabilities.at(-1)).toEqual({ status: "unsupported" }));
    await expect(client.upload(file(1), "one", vi.fn())).rejects.toMatchObject({ code: "unsupported" });
  });

  it("rejects complete descriptors that do not match begin metadata", async () => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("attachment_finish");
    const upload = rejection(transport.client.upload(file(1), "one", vi.fn()));
    const finish = await transport.heldFrame("attachment_finish");
    const stored = transport.states.get("one")!;
    stored.descriptor.file_name = "different.bin";
    transport.answer(finish);
    expect(await upload).toMatchObject({ code: "integrity_mismatch" });
  });

  it("rechecks status when a progress callback replaces the channel before the next chunk", async () => {
    const transport = new Transport();
    await transport.connect();
    let replaced = false;
    await transport.client.upload(file(1), "one", (progress) => {
      if (progress.status === "uploading" && !replaced) {
        replaced = true;
        transport.client.connect({ ...scope, channelId: "new" }, transport.send, transport.sendUpload);
      }
    });
    const newFrames = transport.frames.filter((frame) => frame.channel_id === "new");
    expect(newFrames.map((frame) => frame.type)).toEqual([
      "attachment_capabilities_request", "attachment_status_request", "upload", "attachment_finish",
    ]);
  });

  it("rejects an already resolved old-channel acknowledgement before its continuation runs", async () => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("upload");
    const upload = transport.client.upload(file(ATTACHMENT_CHUNK_BYTES + 1), "one", vi.fn());
    const chunk = await transport.heldFrame("upload");
    transport.answer(chunk);
    transport.client.disconnect();
    transport.hold.clear();
    await transport.connect({ ...scope, channelId: "new" });
    await upload;
    const frames = transport.frames.filter((frame) => frame.channel_id === "new");
    expect(frames[1].type).toBe("attachment_status_request");
    expect(frames.filter((frame) => frame.type === "upload").map((frame) => frame.offset)).toEqual([ATTACHMENT_CHUNK_BYTES]);
  });

  it("does not forward queued cancellation after changing targets and releases local state without cancel", async () => {
    const transport = new Transport();
    await transport.connect();
    transport.hold.add("upload");
    const upload = rejection(transport.client.upload(file(1), "one", vi.fn()));
    await transport.heldFrame("upload");
    transport.client.disconnect();
    await transport.client.cancel("one");
    expect(await upload).toMatchObject({ code: "aborted" });
    await transport.connect({ ...scope, runtimeInstanceId: "new-runtime", channelId: "new" });
    expect(transport.frames.filter((frame) => frame.type === "attachment_cancel")).toHaveLength(0);
    transport.client.release("one");
    transport.hold.clear();
    await transport.client.upload(file(1), "one", vi.fn());
    expect(transport.frames.filter((frame) => frame.type === "attachment_cancel")).toHaveLength(0);
  });

  it("sequences full-file reads and abort affects only its own file", async () => {
    const transport = new Transport();
    await transport.connect();
    const first = file(1);
    const second = file(1);
    const order: string[] = [];
    let resolveFirst!: (value: ArrayBuffer) => void;
    vi.spyOn(first, "arrayBuffer").mockImplementation(() => {
      order.push("first");
      return new Promise((resolve) => { resolveFirst = resolve; });
    });
    vi.spyOn(second, "arrayBuffer").mockImplementation(async () => { order.push("second"); return new ArrayBuffer(1); });
    const controller = new AbortController();
    const firstUpload = rejection(transport.client.upload(first, "one", vi.fn(), controller.signal));
    const secondUpload = transport.client.upload(second, "two", vi.fn());
    await vi.waitFor(() => expect(order).toEqual(["first"]));
    controller.abort();
    expect(await firstUpload).toMatchObject({ code: "aborted" });
    resolveFirst(new ArrayBuffer(1));
    await secondUpload;
    expect(order).toEqual(["first", "second"]);
  });
});
