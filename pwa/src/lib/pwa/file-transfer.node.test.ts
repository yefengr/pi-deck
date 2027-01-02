import { createHash, webcrypto } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FILE_AUTO_IMAGE_BYTES, FILE_MAX_BYTES,
  type ClientFrame, type FilePreview, type FileReference, type PublishedFileDescriptor, type ServerFrame,
} from "@pi-air/protocol/session";
import { FILE_BLOCK_BYTES } from "@pi-air/protocol/outer";
import { FileTransferController, type FileOpened, type FileTransferOptions } from "./file-transfer";
import type { ReadBlock } from "./file-read-window";
import type { TimelineScope } from "./timeline-runtime";
import { FILE_TEXT_PREVIEW_BYTES, FILE_TEXT_RENDER_CHARACTERS } from "./file-preview";
import { publishedFilesView } from "../../components/pwa/published-files-bridge";
import { fileKey, type AttachmentFileDescriptor } from "./file-source";

const scope: TimelineScope = {
  deviceId: "device", endpointId: "endpoint", runtimeInstanceId: "runtime", sessionId: "session",
  channelId: "channel", leafId: "leaf", selfSenderRef: "sender",
};
const descriptor = (id = "publication"): PublishedFileDescriptor => ({
  publication_id: id, file_name: "original.txt", mime_type: "text/plain", byte_length: 99, tool_call_id: "tool",
});
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const drain = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };
const bytes = new TextEncoder().encode("hello");
const fileVersion = "a".repeat(64);
const resumeAnchor = "12345678-1234-4234-8234-123456789abc";
type DigestResult = Extract<ServerFrame, { type: "file_digest_result" }>;

function harness(options: FileTransferOptions = {}) {
  let nextId = 0;
  let nextUrl = 0;
  const frames: ClientFrame[] = [];
  const create = vi.fn(() => `blob:test-${++nextUrl}`);
  const revoke = vi.fn();
  const controller = new FileTransferController({
    crypto: webcrypto as unknown as Crypto, requestId: () => `request-${++nextId}`,
    URL: { createObjectURL: create, revokeObjectURL: revoke }, ...options,
  });
  let payload: { transferId: string; data: Uint8Array } | undefined;
  const readBlock = vi.fn<ReadBlock>(async (transferId, offset, length, signal) => {
    signal.throwIfAborted();
    if (payload?.transferId !== transferId) throw new Error(`Unexpected block for ${transferId}`);
    return payload.data.subarray(offset, offset + length);
  });
  function connect(target = scope, pairedAt?: string) {
    controller.connect(target, (frame) => { frames.push(frame); }, pairedAt, readBlock);
  }
  connect();
  function last<T extends ClientFrame["type"]>(type: T): Extract<ClientFrame, { type: T }> {
    const frame = [...frames].reverse().find((value) => value.type === type);
    if (!frame) throw new Error(`missing ${type}`);
    return frame as Extract<ClientFrame, { type: T }>;
  }
  function opened(length = bytes.byteLength, preview: FilePreview = { kind: "text" }, patch: Partial<FileOpened> = {}) {
    const request = last("file_open");
    const response: FileOpened = {
      protocol_version: 3, type: "file_opened", in_reply_to: request.id, target_channel_id: request.channel_id,
      session_id: request.session_id, publication_id: request.publication_id, transfer_id: `transfer-${request.id}`,
      file_version: fileVersion, resume_anchor: resumeAnchor,
      file_name: "current.txt", mime_type: "text/plain", byte_length: length, preview, ...patch,
    };
    return response;
  }
  function referenceOpened(patch: Partial<FileReference> = {}): FileOpened {
    const request = last("file_reference_open");
    return { protocol_version: 3, type: "file_opened", in_reply_to: request.id, target_channel_id: request.channel_id,
      session_id: request.session_id, reference: { ...request.reference, ...patch }, transfer_id: `transfer-${request.id}`,
      file_version: fileVersion, resume_anchor: resumeAnchor,
      file_name: "current.txt", mime_type: "text/plain", byte_length: bytes.byteLength, preview: { kind: "text" } };
  }
  function digestResult(content = bytes, patch: Partial<DigestResult> = {}): DigestResult {
    const request = last("file_digest");
    return {
      protocol_version: 3, type: "file_digest_result", in_reply_to: request.id,
      target_channel_id: request.channel_id, session_id: request.session_id, transfer_id: request.transfer_id,
      file_version: fileVersion, byte_length: content.byteLength, sha256: digest(content), ...patch,
    };
  }
  function deliver(content = bytes, patch: Partial<DigestResult> = {}) {
    const reply = digestResult(content, patch);
    expect(controller.receive(reply)).toBe(true);
    payload = { transferId: reply.transfer_id, data: content };
    return reply;
  }
  function holdBlock() {
    const block = Promise.withResolvers<Uint8Array>();
    readBlock.mockReturnValueOnce(block.promise);
    return block;
  }
  async function acquire(id = "publication", content = bytes, intent: "view" | "download" = "download",
    preview: FilePreview = { kind: "text" }) {
    const promise = controller.open(descriptor(id), intent);
    await drain();
    expect(controller.receive(opened(content.byteLength, preview, preview.kind === "video" ? { mime_type: "video/mp4" } : {}))).toBe(true);
    await drain();
    deliver(content);
    await promise;
    return controller.snapshot().files.get(id)!;
  }
  return { controller, connect, frames, create, revoke, readBlock, last, opened, referenceOpened, digestResult, deliver, holdBlock, acquire };
}

afterEach(() => { vi.useRealTimers(); });

describe("page transfers", () => {
  it("blocks late preview and download intents only during the update handoff", async () => {
    const h = harness();
    let handingOff = false;
    const view = publishedFilesView(h.controller, h.controller.snapshot(), true, undefined, undefined, undefined, () => handingOff);
    handingOff = true;
    void view.open(descriptor(), 'auto');
    void view.download?.(descriptor(), 'card');
    view.touch?.(descriptor());
    await drain();
    expect(h.frames).toEqual([]);
    handingOff = false;
    const pending = view.open(descriptor(), 'view');
    await drain();
    expect(h.last('file_open').publication_id).toBe('publication');
    h.controller.dispose();
    await pending;
  });

  it("admits at most four opens and cancels an invisible waiter without a request", async () => {
    const pages = Array.from({ length: 6 }, () => harness());
    const started = pages.map((h, i) => h.controller.open(descriptor(String(i)), "download"));
    try {
      await drain();
      expect(pages.map(h => h.frames.length)).toEqual([1, 1, 1, 1, 0, 0]);
      pages[4].controller.cancel();
      pages[1].controller.cancel();
      await drain();
      expect(pages[4].frames).toEqual([]);
      expect(pages[5].last("file_open").publication_id).toBe("5");
    } finally { for (const h of pages) h.controller.dispose(); await Promise.all(started); }
  });

  it("reopens with the anchor, checks the same digest and keeps only committed bytes", async () => {
    const h = harness({ reconnect: true });
    const content = new Uint8Array(FILE_BLOCK_BYTES + 1).fill(17);
    const done = h.controller.open(descriptor(), "download");
    try {
      await drain();
      h.controller.receive(h.opened(content.length));
      await drain();
      h.readBlock.mockResolvedValueOnce(content.slice(0, FILE_BLOCK_BYTES)).mockImplementationOnce((_id, _o, _l, signal) =>
        new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
      h.deliver(content);
      await vi.waitFor(() => expect(h.controller.snapshot().files.get("publication")?.receivedBytes).toBe(FILE_BLOCK_BYTES));
      h.controller.disconnect();
      expect(h.controller.snapshot().files.get("publication")?.stage).toBe("reconnecting");
      h.connect();
      await vi.waitFor(() => expect(h.last("file_open").resume_anchor).toBe(resumeAnchor));
      h.controller.receive(h.opened(content.length));
      await drain();
      h.deliver(content);
      await done;
      expect(h.readBlock.mock.calls.map(call => call[1])).toEqual([0, FILE_BLOCK_BYTES, FILE_BLOCK_BYTES]);
      expect(h.controller.snapshot().files.get("publication")?.result?.sha256).toBe(digest(content));
    } finally { h.controller.dispose(); }
  });

  it("expires after 30s with no progress even across multiple handshakes", async () => {
    vi.useFakeTimers();
    const h = harness({ reconnect: true });
    const done = h.controller.open(descriptor(), "download");
    await drain();
    h.controller.disconnect();
    await vi.advanceTimersByTimeAsync(20_000);
    h.connect();
    await drain();
    h.controller.disconnect();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(h.controller.snapshot().active).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    h.connect();
    expect(h.controller.snapshot().files.get("publication")?.error).toBe("disconnected");
    expect(h.frames).toHaveLength(2);
    h.controller.dispose();
  });
});

describe("FileTransferController", () => {
  it("reserves video memory only on demand, respects visible pins and evicts the local poster with the original", async () => {
    // 按生产 64:8:49:40 比例缩小，覆盖相同的准入、共享与逐出路径。
    const unit = 1024;
    const h = harness({ cacheBytes: 64 * unit });
    const file = descriptor("movie");
    const auto = h.controller.open(file, "auto");
    await drain();
    h.controller.receive(h.opened(20, { kind: "video" }, { mime_type: "video/mp4" }));
    await auto;
    expect(h.controller.snapshot().files.get("movie")?.phase).toBe("manual");
    expect(h.frames.map(frame => frame.type)).toEqual(["file_open", "file_close"]);
    expect(h.readBlock).not.toHaveBeenCalled();
    for (const id of ["one", "two"]) {
      await h.acquire(id, new Uint8Array(8 * unit), "view", { kind: "image", width: 100, height: 100 });
      h.controller.pin(id);
    }
    const preview = h.controller.open(file, 'view');
    await drain();
    h.controller.receive(h.opened(49 * unit, { kind: 'video' }, { mime_type: 'video/mp4' }));
    await preview;
    expect(h.controller.playback('movie')).toEqual({ error: 'media_unavailable' });
    expect(h.frames.slice(-2).map(frame => frame.type)).toEqual(['file_open', 'file_close']);
    h.controller.cancel('movie', 'reader');
    const blocked = h.controller.open(file, "download");
    await drain();
    h.controller.receive(h.opened(49 * unit, { kind: "video" }, { mime_type: "video/mp4" }));
    await blocked;
    expect(h.controller.snapshot().files.get("movie")?.error).toBe("no_space");
    h.controller.unpin("one");
    const { result } = await h.acquire("movie", new Uint8Array(49 * unit), "download", { kind: "video" });
    expect(result?.blob.type).toBe("video/mp4");
    const poster = { mime_type: "image/jpeg" as const, width: 1, height: 1, data: "AQ==", byte_length: 1 };
    const { scopeToken } = h.controller.snapshot();
    h.controller.rememberPoster("movie", {}, result!.url, result!.sha256, poster);
    h.controller.rememberPoster("movie", scopeToken, result!.url, "wrong", poster);
    expect(h.controller.snapshot().files.get("movie")?.result?.poster).toBeUndefined();
    h.controller.rememberPoster("movie", scopeToken, result!.url, result!.sha256, poster);
    expect(h.controller.snapshot().files.get("movie")?.result?.poster).toBe(poster);
    for (const id of ["a", "b"]) {
      const ready = await h.acquire(id, new Uint8Array(40 * unit), "download", { kind: "video" });
      expect(ready.phase).toBe("ready");
      await h.controller.open(descriptor(id), "download");
      expect(h.controller.snapshot().files.get(id)?.result).toBe(ready.result);
    }
    expect(h.controller.snapshot().files.get("movie")?.result).toBeUndefined();
    expect(h.controller.snapshot().files.get("two")?.phase).toBe("ready");
    h.controller.dispose();
  });
  it("opens only the reference position, checks all echo fields, and refreshes current metadata and bytes", async () => {
    const h = harness();
    const source = { reference: { event_id: "assistant", block_index: 1, offset: 6 } };
    const key = fileKey(source);
    const view = publishedFilesView(h.controller, h.controller.snapshot(), true);
    expect(fileKey({ reference: { ...source.reference, block_index: 2 } })).not.toBe(key);
    expect(fileKey({ reference: { ...source.reference, offset: 7 } })).not.toBe(key);
    expect(fileKey(descriptor(source.reference.event_id))).not.toBe(key);
    const first = view.refreshReference!(source, "view");
    await drain();
    expect(h.last("file_reference_open")).toEqual({
      protocol_version: 3, type: "file_reference_open", id: "request-1", channel_id: scope.channelId,
      session_id: scope.sessionId, reference: source.reference,
    });
    expect(h.controller.receive(h.referenceOpened({ event_id: "other" }))).toBe(false);
    expect(h.controller.receive(h.referenceOpened({ block_index: 2 }))).toBe(false);
    expect(h.controller.receive(h.referenceOpened({ offset: 7 }))).toBe(false);
    const { reference, ...reply } = h.referenceOpened() as FileOpened & { reference: FileReference };
    expect(h.controller.receive({ ...reply, publication_id: reference.event_id })).toBe(false);
    expect(h.controller.receive(h.referenceOpened())).toBe(true);
    await drain();
    h.deliver();
    await first;
    expect(view.getState(key)).toMatchObject({ phase: "ready", fileName: "current.txt", text: "hello", url: "blob:test-1" });

    const second = view.refreshReference!(source, "view");
    await drain();
    expect(h.frames.filter(frame => frame.type === "file_reference_open")).toHaveLength(2);
    const changed = new TextEncoder().encode("updated file");
    expect(h.controller.receive({ ...h.referenceOpened(), file_name: "renamed.md", mime_type: "text/markdown", byte_length: changed.length })).toBe(true);
    await drain();
    h.deliver(changed);
    await second;
    expect(view.getState(key)).toMatchObject({ phase: "ready", fileName: "renamed.md", text: "updated file", url: "blob:test-2" });
    expect(h.revoke).toHaveBeenCalledWith("blob:test-1");
    h.controller.dispose();
  });

  it('preserves a pending reference save while a later click rechecks the current source', async () => {
    const h = harness();
    const source = { reference: { event_id: 'reply', block_index: 0, offset: 3 } };
    const key = fileKey(source);
    const first = h.controller.download(source, () => false);
    await drain();
    h.controller.receive(h.referenceOpened());
    await drain();
    h.deliver();
    await first;
    const refresh = h.controller.retry(source, 'view');
    await drain();
    expect(h.frames.filter(frame => frame.type === 'file_reference_open')).toHaveLength(2);
    h.controller.cancel();
    await refresh;
    const [saved] = h.controller.savedCopies(key);
    expect(h.controller.snapshot().files.get(saved)).toMatchObject({ stage: 'save_ready', result: { url: 'blob:test-1' } });
    expect(h.revoke).not.toHaveBeenCalled();
    h.controller.handedOff(saved, 'blob:test-1');
    expect(h.controller.protected).toBe(false);
    expect(h.controller.savedCopies(key)).toEqual([]);
    h.controller.dispose();
    expect(h.revoke).toHaveBeenCalledWith('blob:test-1');
  });

  it("switching file links settles the first as cancelled without rejecting the user's click", async () => {
    const h = harness();
    const view = publishedFilesView(h.controller, h.controller.snapshot(), true);
    const source = { reference: { event_id: "reply", block_index: 0, offset: 3 } };
    const next = { reference: { ...source.reference, offset: 12 } };
    const first = view.refreshReference!(source, "view");
    await drain();
    const late = h.referenceOpened();
    const second = view.refreshReference!(next, "view");
    await expect(first).resolves.toBeUndefined();
    expect(view.getState(fileKey(source))?.error).toBe("cancelled");
    expect(h.controller.receive(late)).toBe(true);
    expect(h.last("file_close").transfer_id).toBe(late.transfer_id);
    expect(h.controller.receive(h.referenceOpened())).toBe(true);
    await drain();
    h.deliver();
    await second;
    expect(view.getState(fileKey(next))).toMatchObject({ phase: "ready", text: "hello" });
    h.controller.dispose();
  });

  it("only closes a late reference transfer when its retired opening echoes the same position", async () => {
    const h = harness();
    const source = { reference: { event_id: "assistant", block_index: 0, offset: 5 } };
    const pending = h.controller.retry(source, "view");
    await drain();
    h.controller.cancel();
    await pending;
    expect(h.controller.receive(h.referenceOpened({ offset: 6 }))).toBe(false);
    expect(h.controller.receive(h.referenceOpened())).toBe(true);
    expect(h.last("file_close").transfer_id).toBe(h.referenceOpened().transfer_id);
    expect(h.frames.map(frame => frame.type)).toEqual(["file_reference_open", "file_close"]);
    expect(h.readBlock).not.toHaveBeenCalled();
    expect(h.controller.snapshot().files.get(fileKey(source))).toMatchObject({ phase: "error", error: "cancelled" });
    h.controller.dispose();
  });

  it("keeps cache ownership through transfer state, retries and same-target reconnection", async () => {
    const h = harness();
    const token = h.controller.snapshot().scopeToken;
    const other = harness();
    expect(token).toEqual({});
    expect(other.controller.snapshot().scopeToken).not.toBe(token);
    other.controller.dispose();
    const observed: object[] = [];
    const unsubscribe = h.controller.subscribe(() => observed.push(h.controller.snapshot().scopeToken));
    const ready = await h.acquire("ready");
    await h.controller.open(descriptor("ready"), "view");
    const operation = h.controller.retry(descriptor("ready"), "view");
    await drain();
    h.controller.receive(h.opened());
    await drain();
    h.deliver();
    await operation;
    const refreshed = h.controller.snapshot().files.get("ready")!.result;
    expect(refreshed).not.toBe(ready.result);
    const cancelled = h.controller.open(descriptor("cancelled"), "download");
    h.controller.cancel();
    await cancelled;
    h.connect({ ...scope });
    const advanced = { ...scope, leafId: "next-leaf" };
    h.connect(advanced);
    h.controller.disconnect();
    expect(h.controller.snapshot().files.get("ready")?.result).toBe(refreshed);
    expect(h.controller.snapshot().scopeToken).toBe(token);
    h.connect({ ...scope, channelId: "new-channel" });
    expect(h.controller.snapshot().scopeToken).toBe(token);
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every(value => value === token)).toBe(true);
    unsubscribe(); h.controller.dispose();
  });

  it.each(["deviceId", "endpointId", "sessionId", "selfSenderRef"] as const)("changes ownership on a real %s switch and exposes it through an old bridge", field => {
    const h = harness();
    const old = h.controller.snapshot();
    const view = publishedFilesView(h.controller, old, true);
    expect(view.scopeToken).toBe(old.scopeToken);
    h.connect({ ...scope, [field]: "new-target" });
    expect(h.controller.snapshot().scopeToken).not.toBe(old.scopeToken);
    expect(view.scopeToken).toBe(h.controller.snapshot().scopeToken);
    h.controller.dispose();
  });

  it("changes ownership on every explicit reset and dispose, not subsequent connects", () => {
    const h = harness();
    const old = h.controller.snapshot();
    const view = publishedFilesView(h.controller, old, true);
    h.controller.reset();
    const reset = h.controller.snapshot().scopeToken;
    expect(reset).not.toBe(old.scopeToken);
    expect(view.scopeToken).toBe(reset);
    h.connect();
    expect(h.controller.snapshot().scopeToken).toBe(reset);
    h.controller.reset();
    expect(h.controller.snapshot().scopeToken).not.toBe(reset);
    const previous = h.controller.snapshot().scopeToken;
    h.controller.dispose();
    expect(h.controller.snapshot().scopeToken).not.toBe(previous);
    expect(view.scopeToken).toBe(h.controller.snapshot().scopeToken);
  });

  it("publishes synchronous stable snapshots, verifies bytes/hash, and exposes bounded safe text", async () => {
    const h = harness();
    const initial = h.controller.snapshot();
    expect(h.controller.snapshot()).toBe(initial);
    const listener = vi.fn();
    const unsubscribe = h.controller.subscribe(listener);
    const operation = h.controller.open(descriptor(), "view");
    expect(h.controller.snapshot().active).toBe(true);
    expect(h.controller.snapshot().files.get("publication")?.phase).toBe("opening");
    expect(listener).toHaveBeenCalledTimes(1);
    await drain();
    expect(h.controller.receive(h.opened())).toBe(true);
    await drain();
    expect(h.readBlock).not.toHaveBeenCalled();
    const { transfer_id } = h.deliver();
    await operation;
    expect(h.readBlock).toHaveBeenCalledExactlyOnceWith(transfer_id, 0, bytes.length, expect.any(AbortSignal));
    expect(h.frames.map(frame => frame.type)).toEqual(["file_open", "file_digest", "file_close"]);
    const state = h.controller.snapshot();
    const file = state.files.get("publication")!;
    expect(state.active).toBe(false);
    expect(file.phase).toBe("ready");
    expect(file.current?.file_name).toBe("current.txt");
    expect(file.descriptor).toMatchObject({ file_name: "original.txt" });
    expect(file.receivedBytes).toBe(bytes.byteLength);
    expect(file.result?.text).toBe("hello");
    expect(file.result?.blob.type).toBe("application/octet-stream");
    expect(new Uint8Array(await file.result!.blob.arrayBuffer())).toEqual(bytes);
    expect(h.controller.snapshot()).toBe(state);
    const count = h.frames.length;
    await h.controller.open(descriptor(), "download");
    expect(h.frames).toHaveLength(count);
    unsubscribe();
    h.controller.dispose();
    expect(h.revoke).toHaveBeenCalledWith(file.result!.url);
  });

  it.each([
    ["auto", FILE_AUTO_IMAGE_BYTES + 1, { kind: "image", width: 1, height: 1 }],
    ["auto", 2, { kind: "none" }],
    ["auto", 2, { kind: "text" }],
    ["view", 2, { kind: "none" }],
  ] as const)("%s uses current metadata and closes manual-only content (%s)", async (intent, size, preview) => {
    const h = harness();
    const promise = h.controller.open(descriptor(), intent);
    await drain();
    expect(h.controller.receive(h.opened(size, preview))).toBe(true);
    await promise;
    expect(h.controller.snapshot().files.get("publication")?.phase).toBe("manual");
    expect(h.frames.map((frame) => frame.type)).toEqual(["file_open", "file_close"]);
    await h.controller.open(descriptor(), "auto");
    expect(h.frames).toHaveLength(2);
    h.controller.dispose();
  });

  it.each([
    ["image/png", "auto"], ["image/png", "view"],
    ["image/gif", "auto"], ["image/gif", "view"],
    ["image/webp", "auto"], ["image/webp", "view"],
  ] as const)("keeps server-denied %s out of %s preview while downloading the unchanged original", async (mime, intent) => {
    const h = harness();
    const file = { ...descriptor(), mime_type: mime, file_name: "animation.bin", byte_length: bytes.length };
    try {
      const preview = h.controller.open(file, intent);
      await drain();
      expect(h.controller.receive(h.opened(bytes.length, { kind: "none" }, { mime_type: mime, file_name: file.file_name }))).toBe(true);
      await preview;
      expect(h.frames.map(frame => frame.type)).toEqual(["file_open", "file_close"]);
      expect(h.controller.snapshot().files.get(file.publication_id)?.phase).toBe("manual");
      expect(h.create).not.toHaveBeenCalled();

      const download = h.controller.open(file, "download");
      await drain();
      expect(h.controller.receive(h.opened(bytes.length, { kind: "none" }, { mime_type: mime, file_name: file.file_name }))).toBe(true);
      await drain();
      h.deliver();
      await download;
      const result = h.controller.snapshot().files.get(file.publication_id)!;
      expect(result.phase).toBe("ready");
      expect(result.current?.mime_type).toBe(mime);
      expect(result.result?.blob.type).toBe("application/octet-stream");
      expect(result.result?.text).toBeUndefined();
      expect(new Uint8Array(await result.result!.blob.arrayBuffer())).toEqual(bytes);
    } finally { h.controller.dispose(); }
  });

  it("automatically fetches only schema-qualified small images, not historical image metadata", async () => {
    const h = harness();
    const promise = h.controller.open(descriptor(), "auto");
    await drain();
    expect(h.controller.receive(h.opened(bytes.length, { kind: "image", width: 5000, height: 5000 }))).toBe(false);
    expect(h.frames).toHaveLength(1);
    expect(h.controller.receive(h.opened(bytes.length, { kind: "image", width: 2, height: 2 }, { mime_type: "image/png" }))).toBe(true);
    await drain();
    h.deliver();
    await promise;
    expect(h.controller.snapshot().files.get("publication")?.result?.blob.type).toBe("image/png");
    h.controller.dispose();
  });

  it("manually reads images above 10 MiB while automatic reads remain disabled", async () => {
    const h = harness();
    const data = new Uint8Array(FILE_AUTO_IMAGE_BYTES + 1).fill(65);
    const preview: FilePreview = { kind: "image", width: 2, height: 2 };
    const automatic = h.controller.open(descriptor("large-image"), "auto");
    await drain();
    h.controller.receive(h.opened(data.length, preview));
    await automatic;
    expect(h.controller.snapshot().files.get("large-image")?.phase).toBe("manual");
    expect(h.frames.map(frame => frame.type)).toEqual(["file_open", "file_close"]);
    expect(h.readBlock).not.toHaveBeenCalled();
    const file = await h.acquire("large-image", data, "view", preview);
    expect(file.phase).toBe("ready");
    expect(file.result?.blob.size).toBe(data.length);
    expect(digest(new Uint8Array(await file.result!.blob.arrayBuffer()))).toBe(digest(data));
    h.controller.dispose();
  });

  it("manually previews large text within render limits while retaining the complete original download", async () => {
    const h = harness();
    const data = new Uint8Array(FILE_TEXT_PREVIEW_BYTES + 1).fill(65);
    const file = await h.acquire("large-text", data, "view");
    expect(file.phase).toBe("ready");
    expect(file.result?.blob.size).toBe(data.byteLength);
    expect(file.result?.text).toBe("A".repeat(FILE_TEXT_RENDER_CHARACTERS));
    expect(digest(new Uint8Array(await file.result!.blob.arrayBuffer()))).toBe(digest(data));
    const count = h.frames.length;
    await h.controller.open(descriptor("large-text"), "download");
    expect(h.frames).toHaveLength(count);
    expect(h.controller.snapshot().files.get("large-text")?.result?.blob.size).toBe(data.byteLength);
    expect(h.readBlock.mock.calls.map(([, offset, length]) => [offset, length])).toEqual(
      Array.from({ length: Math.ceil(data.length / FILE_BLOCK_BYTES) }, (_, index) => {
        const offset = index * FILE_BLOCK_BYTES;
        return [offset, Math.min(FILE_BLOCK_BYTES, data.length - offset)];
      }),
    );
    h.controller.dispose();
  });

  it("rejects wrong-channel/session/publication/request/transfer and malformed control replies", async () => {
    const h = harness();
    const promise = h.controller.open(descriptor(), "view");
    await drain();
    for (const patch of [{ in_reply_to: "unknown" }, { target_channel_id: "other" }, { session_id: "other" },
      { publication_id: "other" }, { resume_anchor: resumeAnchor.toUpperCase() }, { file_version: "bad" }]) {
      expect(h.controller.receive(h.opened(bytes.length, { kind: "text" }, patch))).toBe(false);
    }
    expect(h.controller.receive(h.opened())).toBe(true);
    await drain();
    for (const patch of [{ in_reply_to: "unknown" }, { target_channel_id: "other" }, { session_id: "other" },
      { transfer_id: "other" }, { byte_length: -1 }, { sha256: "bad" }, { unexpected: true }]) {
      expect(h.controller.receive({ ...h.digestResult(), ...patch })).toBe(false);
    }
    expect(h.readBlock).not.toHaveBeenCalled();
    const reply = h.deliver();
    expect(h.controller.receive(reply)).toBe(false);
    await promise;
    expect(h.controller.snapshot().files.get("publication")?.phase).toBe("ready");
    h.controller.dispose();
  });

  it("leaves recovery protocol errors to the parent, but consumes matching local errors only", async () => {
    const h = harness();
    const promise = h.controller.open(descriptor(), "download");
    await drain();
    const reply = { protocol_version: 3 as const, type: "protocol_error" as const,
      in_reply_to: h.last("file_open").id, target_channel_id: "channel", message: "fixed" };
    for (const code of ["reset_required", "invalid_channel", "invalid_leaf", "invalid_cursor", "protocol_upgrade_required"] as const) {
      expect(h.controller.receive({ ...reply, code })).toBe(false);
    }
    expect(h.controller.receive({ ...reply, code: "unsupported_type", in_reply_to: "other" })).toBe(false);
    expect(h.controller.receive({ ...reply, code: "unsupported_type", target_channel_id: "other" })).toBe(false);
    expect(h.controller.receive({ ...reply, code: "unsupported_type" })).toBe(true);
    await promise;
    expect(h.controller.snapshot().files.get("publication")?.error).toBe("unsupported");
    await h.controller.open(descriptor(), "auto");
    expect(h.frames).toHaveLength(1);
    h.controller.dispose();
  });

  it("does not settle file errors for a wrong transfer, and allows a manual retry", async () => {
    const h = harness();
    const promise = h.controller.open(descriptor(), "download");
    await drain();
    h.controller.receive(h.opened());
    await drain();
    const request = h.last("file_digest");
    const error = { protocol_version: 3 as const, type: "file_error" as const, in_reply_to: request.id,
      target_channel_id: "channel", session_id: "session", code: "file_changed" as const };
    expect(h.controller.receive({ ...error, transfer_id: "wrong" })).toBe(false);
    expect(h.controller.receive(error)).toBe(false);
    expect(h.controller.receive({ ...error, transfer_id: request.transfer_id })).toBe(true);
    await promise;
    expect(h.controller.snapshot().files.get("publication")?.error).toBe("file_changed");
    expect(h.readBlock).not.toHaveBeenCalled();
    const state = await h.acquire();
    expect(state.phase).toBe("ready");
    h.controller.dispose();
  });

  it.each(["hash", "length", "version", "oversized block", "short block"] as const)("rejects %s mismatches before creating URLs", async (mode) => {
    const h = harness();
    const promise = h.controller.open(descriptor(), "download");
    await drain();
    expect(h.controller.receive(h.opened())).toBe(true);
    await drain();
    if (mode === "oversized block") h.readBlock.mockResolvedValueOnce(new Uint8Array(bytes.length + 1));
    if (mode === "short block") h.readBlock.mockResolvedValueOnce(bytes.subarray(0, bytes.length - 1));
    const reply = h.deliver(bytes, mode === "hash" ? { sha256: "0".repeat(64) }
      : mode === "length" ? { byte_length: bytes.length + 1 } : mode === "version" ? { file_version: "b".repeat(64) } : {});
    await promise;
    expect(h.controller.snapshot().files.get("publication")?.error).toBe(mode.endsWith("block") ? "invalid_message" : "integrity_mismatch");
    expect(h.readBlock).toHaveBeenCalledTimes(mode === "length" || mode === "version" ? 0 : 1);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.last("file_close").transfer_id).toBe(reply.transfer_id);
    h.controller.dispose();
  });

  it("invalidates cancellation before best-effort close, and never waits for close to start the next file", async () => {
    const h = harness();
    const promise = h.controller.open(descriptor(), "download");
    await drain();
    h.controller.receive(h.opened());
    await drain();
    const late = h.holdBlock();
    const { transfer_id } = h.deliver();
    await drain();
    expect(h.readBlock).toHaveBeenCalledExactlyOnceWith(transfer_id, 0, bytes.length, expect.any(AbortSignal));
    h.controller.cancel();
    const stopped = h.controller.snapshot();
    expect(stopped.active).toBe(false);
    expect(stopped.files.get("publication")?.error).toBe("cancelled");
    expect(h.readBlock.mock.calls[0][3].aborted).toBe(true);
    expect(h.last("file_close").transfer_id).toBe(transfer_id);
    late.resolve(bytes);
    await promise;
    expect(h.controller.snapshot()).toBe(stopped);
    expect(h.create).not.toHaveBeenCalled();
    await h.controller.open(descriptor(), "auto");
    expect(h.frames.filter((frame) => frame.type === "file_open")).toHaveLength(1);
    expect((await h.acquire("next")).phase).toBe("ready");
    h.controller.dispose();
  });

  it.each(["cancel", "timeout"] as const)("settles a late opened after %s without restoring state or reading", async (mode) => {
    vi.useFakeTimers();
    const h = harness({ timers: { setTimeout, clearTimeout } });
    const operation = h.controller.open(descriptor(), "download");
    await drain();
    const opened = h.opened();
    if (mode === "cancel") h.controller.cancel(); else await vi.advanceTimersByTimeAsync(15_000);
    await operation;
    const stopped = h.controller.snapshot();
    expect(stopped.files.get("publication")?.error).toBe(mode === "cancel" ? "cancelled" : "timeout");
    for (const patch of [{ in_reply_to: "other" }, { target_channel_id: "other" }, { session_id: "other" },
      { publication_id: "other" }, { unexpected: true }]) {
      expect(h.controller.receive({ ...opened, ...patch } as ServerFrame)).toBe(false);
    }
    expect(h.controller.receive({ protocol_version: 3, type: "protocol_error", in_reply_to: opened.in_reply_to,
      target_channel_id: "channel", code: "invalid_channel", message: "fixed" })).toBe(false);
    expect(h.controller.receive(opened)).toBe(true);
    expect(h.controller.receive(opened)).toBe(false);
    expect(h.controller.snapshot()).toBe(stopped);
    expect(h.frames.map((frame) => frame.type)).toEqual(["file_open", "file_close"]);
    expect(h.last("file_close")).toMatchObject({ transfer_id: opened.transfer_id, channel_id: "channel", session_id: "session" });
    expect(vi.getTimerCount()).toBe(0);
    h.controller.dispose();
  });

  it("closes an opened resolved just before cancellation without affecting the next task", async () => {
    const h = harness();
    const previous = h.controller.open(descriptor(), "download");
    await drain();
    const opened = h.opened();
    expect(h.controller.receive(opened)).toBe(true);
    h.controller.cancel();
    const next = h.controller.open(descriptor("next"), "download");
    await drain();
    await previous;
    expect(h.last("file_close").transfer_id).toBe(opened.transfer_id);
    expect(h.frames.filter((frame) => frame.type === "file_digest")).toHaveLength(0);
    expect(h.readBlock).not.toHaveBeenCalled();
    expect(h.controller.snapshot().files.get("publication")?.error).toBe("cancelled");
    expect(h.controller.snapshot().files.get("next")?.phase).toBe("opening");
    h.controller.receive(h.opened());
    await drain();
    h.deliver();
    await next;
    expect(h.controller.snapshot().files.get("next")?.phase).toBe("ready");
    h.controller.dispose();
  });

  it("bounds retired opens to eight slots and expires them after 15 seconds", async () => {
    vi.useFakeTimers();
    const h = harness({ timers: { setTimeout, clearTimeout } });
    const late: FileOpened[] = [];
    for (let index = 0; index < 9; index++) {
      const operation = h.controller.open(descriptor(`cancel-${index}`), "download");
      await drain();
      late.push(h.opened());
      h.controller.cancel();
      await operation;
    }
    expect(vi.getTimerCount()).toBe(8);
    expect(h.controller.receive(late[0])).toBe(false);
    expect(h.controller.receive(late[1])).toBe(true);
    expect(vi.getTimerCount()).toBe(7);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.controller.receive(late[8])).toBe(false);
    expect(h.frames.filter((frame) => frame.type === "file_close")).toHaveLength(1);
    h.controller.dispose();
  });

  it.each(["disconnect", "reset", "dispose", "channel"] as const)("clears late-open slots on %s, including resolved microtasks", async (action) => {
    vi.useFakeTimers();
    const h = harness({ timers: { setTimeout, clearTimeout } });
    const retired = h.controller.open(descriptor("retired"), "download");
    await drain();
    const late = h.opened();
    h.controller.cancel();
    await retired;
    const resolved = h.controller.open(descriptor("resolved"), "download");
    await drain();
    expect(h.controller.receive(h.opened())).toBe(true);
    if (action === "channel") h.connect({ ...scope, channelId: "new-channel" });
    else h.controller[action]();
    await resolved;
    expect(h.controller.receive(late)).toBe(false);
    expect(h.frames.map(frame => frame.type)).toEqual(["file_open", "file_open"]);
    expect(h.readBlock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    h.controller.dispose();
  });

  it("treats a failed late close as best effort, not success or a retry loop", async () => {
    vi.useFakeTimers();
    const h = harness({ timers: { setTimeout, clearTimeout } });
    const close = vi.fn(() => { throw new Error("offline"); });
    h.controller.connect(scope, (frame) => { if (frame.type === "file_close") close(); else h.frames.push(frame); }, undefined, h.readBlock);
    const operation = h.controller.open(descriptor(), "download");
    await drain();
    const late = h.opened();
    h.controller.cancel();
    await operation;
    const stopped = h.controller.snapshot();
    expect(h.controller.receive(late)).toBe(true);
    expect(h.controller.snapshot()).toBe(stopped);
    expect(h.controller.receive(late)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(close).toHaveBeenCalledTimes(1);
    expect(h.controller.snapshot().files.get("publication")?.error).toBe("cancelled");
    h.controller.dispose();
  });

  it("does not create cleanup slots when cancelled before file_open is sent", async () => {
    vi.useFakeTimers();
    const h = harness({ timers: { setTimeout, clearTimeout } });
    const operation = h.controller.open(descriptor(), "download");
    h.controller.cancel();
    await operation;
    expect(h.frames).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    h.controller.dispose();
  });

  it("settles an older open while a different file is waiting without disturbing its request", async () => {
    const h = harness();
    const previous = h.controller.open(descriptor("previous"), "download");
    await drain();
    const late = h.opened();
    h.controller.cancel();
    await previous;
    const next = h.controller.open(descriptor("next"), "download");
    await drain();
    const current = h.opened();
    const opening = h.controller.snapshot();
    expect(h.controller.receive(late)).toBe(true);
    expect(h.controller.snapshot()).toBe(opening);
    expect(h.last("file_close").transfer_id).toBe(late.transfer_id);
    expect(h.controller.receive(current)).toBe(true);
    await drain();
    expect(h.last("file_digest").transfer_id).toBe(current.transfer_id);
    h.deliver();
    await next;
    expect(h.readBlock).toHaveBeenCalledExactlyOnceWith(current.transfer_id, 0, bytes.length, expect.any(AbortSignal));
    expect(h.controller.snapshot().files.get("next")?.phase).toBe("ready");
    expect(h.controller.snapshot().files.get("previous")?.error).toBe("cancelled");
    h.controller.dispose();
  });

  it("gives the digest 90 seconds, then closes and never retries automatically", async () => {
    vi.useFakeTimers();
    const h = harness({ timers: { setTimeout, clearTimeout } });
    const promise = h.controller.open(descriptor(), "download");
    await drain();
    h.controller.receive(h.opened());
    await drain();
    const late = h.digestResult();
    await vi.advanceTimersByTimeAsync(89_999);
    expect(h.controller.snapshot().active).toBe(true);
    expect(h.frames.map(frame => frame.type)).toEqual(["file_open", "file_digest"]);
    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(h.controller.snapshot().files.get("publication")?.error).toBe("timeout");
    expect(h.controller.receive(late)).toBe(false);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(h.frames.map(frame => frame.type)).toEqual(["file_open", "file_digest", "file_close"]);
    expect(h.last("file_close").transfer_id).toBe(late.transfer_id);
    expect(h.readBlock).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  it("keeps ready files across disconnect/channel changes and ignores leaf changes during reads", async () => {
    const h = harness();
    const ready = await h.acquire("ready");
    const active = h.controller.open(descriptor("active"), "download");
    await drain();
    const advanced = { ...scope, leafId: "later-leaf" };
    h.connect(advanced);
    expect(h.controller.receive(h.opened())).toBe(true);
    await drain();
    const late = h.holdBlock();
    const { transfer_id } = h.deliver();
    await drain();
    expect(h.readBlock).toHaveBeenLastCalledWith(transfer_id, 0, bytes.length, expect.any(AbortSignal));
    h.controller.disconnect();
    expect(h.readBlock.mock.lastCall?.[3].aborted).toBe(true);
    late.resolve(bytes);
    await active;
    expect(h.controller.snapshot().files.get("active")).toMatchObject({ phase: "error", error: "disconnected" });
    expect(h.controller.snapshot().files.get("ready")?.result).toBe(ready.result);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.revoke).not.toHaveBeenCalled();
    h.connect({ ...scope, channelId: "new-channel" });
    expect((await h.acquire("new")).phase).toBe("ready");
    expect(h.last("file_digest").channel_id).toBe("new-channel");
    const restarted = { ...scope, channelId: "new-channel", runtimeInstanceId: "different-runtime" };
    h.connect(restarted);
    expect(h.controller.snapshot().files.get("ready")?.result).toBe(ready.result);
    expect(h.revoke).not.toHaveBeenCalled();
    h.connect(restarted, "new-pairing");
    expect(h.controller.snapshot().files.size).toBe(0);
    expect(h.revoke).toHaveBeenCalledTimes(2);
    h.controller.dispose();
  });

  it("resets branch state and releases ready URLs and active buffers, with late replies ignored", async () => {
    const h = harness();
    await h.acquire("ready");
    const promise = h.controller.open(descriptor("active"), "download");
    await drain();
    h.controller.receive(h.opened());
    await drain();
    const late = h.holdBlock();
    h.deliver();
    await drain();
    expect(h.readBlock).toHaveBeenCalledTimes(2);
    h.controller.reset();
    const stopped = h.controller.snapshot();
    expect(stopped).toEqual({ scopeToken: expect.any(Object), active: false, files: new Map() });
    expect(h.revoke).toHaveBeenCalledTimes(1);
    expect(h.readBlock.mock.lastCall?.[3].aborted).toBe(true);
    late.resolve(bytes);
    await promise;
    expect(h.controller.snapshot()).toBe(stopped);
    expect(h.create).toHaveBeenCalledTimes(1);
    h.controller.dispose();
  });

  it("uses current byte sizes for cache admission, LRU eviction, and pin accounting", async () => {
    const h = harness({ cacheBytes: 10 });
    const first = await h.acquire("first");
    await h.acquire("second");
    h.controller.pin("first");
    const third = await h.acquire("third");
    expect(third.phase).toBe("ready");
    expect(h.controller.snapshot().files.get("first")?.result).toBe(first.result);
    expect(h.controller.snapshot().files.get("second")?.phase).toBe("idle");
    expect(h.revoke).toHaveBeenCalledWith("blob:test-2");
    h.controller.pin("third");
    h.controller.pin("blocked");
    const operation = h.controller.open(descriptor("blocked"), "download");
    await drain();
    h.controller.receive(h.opened());
    await operation;
    expect(h.controller.snapshot().files.get("blocked")?.error).toBe("no_space");
    expect(h.frames.filter(frame => frame.type === "file_digest")).toHaveLength(3);
    expect(h.readBlock).toHaveBeenCalledTimes(3);
    h.controller.unpin("first");
    expect((await h.acquire("blocked")).phase).toBe("ready");
    expect(h.controller.snapshot().files.get("first")?.phase).toBe("idle");
    h.controller.dispose();
  });

  it("manually retries just one cached item with a new complete URL through the real stale-snapshot bridge", async () => {
    const h = harness({ cacheBytes: 10 });
    const original = await h.acquire("retry");
    const other = await h.acquire("other");
    const oldSnapshot = h.controller.snapshot();
    const view = publishedFilesView(h.controller, oldSnapshot, true, () => true, vi.fn());
    h.controller.pin("retry");
    h.controller.pin("other");
    const operation = view.retry!(descriptor("retry"), "view");
    expect(h.revoke).toHaveBeenCalledExactlyOnceWith(original.result!.url);
    expect(view.getState("retry")?.phase).toBe("opening");
    expect(oldSnapshot.files.get("retry")?.result).toBe(original.result);
    await drain();
    expect(h.frames.filter((frame) => frame.type === "file_open")).toHaveLength(3);
    expect(h.last("file_open").publication_id).toBe("retry");
    const replacement = new TextEncoder().encode("world");
    h.controller.receive(h.opened(replacement.length));
    await drain();
    h.deliver(replacement);
    await operation;
    const refreshed = h.controller.snapshot().files.get("retry")!;
    expect(view.getState("retry")).toMatchObject({ phase: "ready", text: "world", url: refreshed.result!.url });
    expect(refreshed.result!.url).not.toBe(original.result!.url);
    expect(new Uint8Array(await refreshed.result!.blob.arrayBuffer())).toEqual(replacement);
    expect(h.controller.snapshot().files.get("other")?.result).toBe(other.result);
    expect(h.revoke).toHaveBeenCalledTimes(1);
    // drop 保留 pin；第三项不得逐出重试结果或绕过字节预算。
    const blocked = h.controller.open(descriptor("blocked"), "download");
    await drain();
    h.controller.receive(h.opened());
    await blocked;
    expect(h.controller.snapshot().files.get("blocked")?.error).toBe("no_space");
    expect(h.controller.snapshot().files.get("retry")?.result).toBe(refreshed.result);
    expect(h.revoke).toHaveBeenCalledTimes(1);
    h.controller.dispose();
  });

  it("does not loop retries or bypass a pinned budget when the replacement grows", async () => {
    const h = harness({ cacheBytes: 10 });
    const original = await h.acquire("retry");
    const other = await h.acquire("other");
    h.controller.pin("retry");
    h.controller.pin("other");
    const operation = h.controller.retry(descriptor("retry"), "download");
    await drain();
    h.controller.receive(h.opened(6));
    await operation;
    expect(h.controller.snapshot().files.get("retry")?.error).toBe("no_space");
    expect(h.controller.snapshot().files.get("other")?.result).toBe(other.result);
    expect(h.revoke).toHaveBeenCalledExactlyOnceWith(original.result!.url);
    await h.controller.open(descriptor("retry"), "auto");
    await drain();
    expect(h.frames.filter((frame) => frame.type === "file_open")).toHaveLength(3);
    expect(h.frames.filter(frame => frame.type === "file_digest")).toHaveLength(2);
    expect(h.readBlock).toHaveBeenCalledTimes(2);
    h.controller.dispose();
  });

  it("reads the controller's completed state through a bridge created before opening", async () => {
    const h = harness();
    const initial = h.controller.snapshot();
    const view = publishedFilesView(h.controller, initial, true, () => true, vi.fn());
    const operation = view.open(descriptor(), "download");
    await drain();
    h.controller.receive(h.opened());
    await drain();
    h.deliver();
    await operation;
    expect(initial.files.size).toBe(0);
    expect(view.getState("publication")).toMatchObject({ phase: "ready", url: "blob:test-1", text: "hello" });
    h.controller.dispose();
  });

  it("fails closed above the pinned budget without evicting unrelated cache on failed admission", async () => {
    const h = harness({ cacheBytes: 10 });
    const first = await h.acquire("first");
    await h.acquire("second");
    h.controller.pin("first");
    const promise = h.controller.open(descriptor("huge"), "download");
    await drain();
    h.controller.receive(h.opened(FILE_MAX_BYTES));
    await promise;
    expect(h.controller.snapshot().files.get("huge")?.error).toBe("no_space");
    expect(h.revoke).not.toHaveBeenCalled();
    expect(h.controller.snapshot().files.get("first")?.result).toBe(first.result);
    expect(h.controller.snapshot().files.get("second")?.phase).toBe("ready");
    h.controller.dispose();
  });

  it("bounds empty-file URLs even when byte usage is zero, and verifies empty hashes", async () => {
    const h = harness({ cacheBytes: 0 });
    const empty = new Uint8Array();
    const invalid = h.controller.open(descriptor("invalid-empty"), "download");
    await drain();
    expect(h.controller.receive(h.opened(0))).toBe(true);
    await drain();
    h.deliver(empty, { sha256: "0".repeat(64) });
    await invalid;
    expect(h.controller.snapshot().files.get("invalid-empty")?.error).toBe("integrity_mismatch");
    expect(h.create).not.toHaveBeenCalled();
    for (let index = 0; index < 65; index++) expect((await h.acquire(`empty-${index}`, empty)).phase).toBe("ready");
    expect(h.frames.filter(frame => frame.type === "file_digest")).toHaveLength(66);
    expect(h.frames.filter(frame => frame.type === "file_close")).toHaveLength(66);
    expect(h.readBlock).not.toHaveBeenCalled();
    expect(h.revoke).toHaveBeenCalledTimes(1);
    expect([...h.controller.snapshot().files.values()].filter((file) => file.phase === "ready")).toHaveLength(64);
    h.controller.dispose();
    expect(h.revoke).toHaveBeenCalledTimes(65);
  });

  it("drops cancelled hashing results and does not create late object URLs", async () => {
    let finishHash!: (value: ArrayBuffer) => void;
    const crypto = { subtle: { digest: vi.fn(() => new Promise<ArrayBuffer>((resolve) => { finishHash = resolve; })) } } as unknown as Crypto;
    const h = harness({ crypto });
    const operation = h.controller.open(descriptor(), "download");
    await drain();
    h.controller.receive(h.opened());
    await drain();
    const { transfer_id } = h.deliver();
    await vi.waitFor(() => expect(crypto.subtle.digest).toHaveBeenCalledTimes(1));
    expect(h.last("file_close").transfer_id).toBe(transfer_id);
    h.controller.cancel();
    finishHash(new Uint8Array(Buffer.from(digest(bytes), "hex")).buffer);
    await operation;
    expect(h.create).not.toHaveBeenCalled();
    expect(h.controller.snapshot().files.get("publication")?.error).toBe("cancelled");
    h.controller.dispose();
  });

  it("does not expose invalid UTF-8 preview text or activate HTML/SVG MIME types", async () => {
    const h = harness();
    const operation = h.controller.open(descriptor(), "view");
    await drain();
    h.controller.receive(h.opened(1, { kind: "text" }, { mime_type: "text/html" }));
    await drain();
    h.deliver(new Uint8Array([255]));
    await operation;
    const entry = h.controller.snapshot().files.get("publication");
    expect(entry).toMatchObject({ phase: "ready", current: { preview: { kind: "none" } } });
    expect(entry?.result?.text).toBeUndefined();
    expect(entry?.result?.blob.type).toBe("application/octet-stream");
    expect(new Uint8Array(await entry!.result!.blob.arrayBuffer())).toEqual(new Uint8Array([255]));
    h.controller.dispose();
  });
});

describe("FileTransferController shared consumers", () => {
  it.each(["view", "download"] as const)("promotes auto to %s on the same promise and notifies through the existing facade", async intent => {
    const h = harness();
    const view = publishedFilesView(h.controller, h.controller.snapshot(), true);
    const changes: Array<typeof view.activeIntent> = [];
    const unsubscribe = h.controller.subscribe(() => changes.push(view.activeIntent));
    try {
      const auto = view.open(descriptor(), "auto");
      expect([view.active, view.activeKey, view.activeIntent]).toEqual([true, "publication", "auto"]);
      await drain();
      const preview = intent === "view" ? { kind: "text" } as const : { kind: "none" } as const;
      // 回复已经到达、尚未按 auto 判定时接管：两种显式意图都应按新规则继续。
      expect(h.controller.receive(h.opened(bytes.length, preview))).toBe(true);
      expect(view.open(descriptor(), intent)).toBe(auto);
      expect([view.active, view.activeKey, view.activeIntent]).toEqual([true, "publication", intent]);
      expect(view.getState("publication")?.phase).toBe("opening");
      await drain();
      h.deliver();
      await auto;
      expect(h.frames.map(frame => frame.type)).toEqual(["file_open", "file_digest", "file_close"]);
      expect([view.active, view.activeKey, view.activeIntent]).toEqual([false, undefined, undefined]);
      // 逐块进度之后再通知一次全件核验。
      expect(changes).toEqual(["auto", intent, intent, intent, intent, undefined]);
    } finally { unsubscribe(); h.controller.dispose(); }
  });

  it("releases a card download without stopping the same-key view or resurrecting auto", async () => {
    const h = harness();
    const view = publishedFilesView(h.controller, h.controller.snapshot(), true);
    try {
      const pending = view.open(descriptor(), "auto");
      expect(view.open(descriptor(), "view")).toBe(pending);
      expect(view.open(descriptor(), "download")).toBe(pending);
      await drain();
      expect(h.controller.receive(h.opened())).toBe(true);
      await drain();
      const block = h.holdBlock();
      h.deliver();
      await drain();
      view.cancel("publication", "card");
      expect([view.active, view.activeIntent]).toEqual([true, "view"]);
      expect(view.getState("publication")?.phase).toBe("reading");
      expect(h.readBlock.mock.lastCall?.[3].aborted).toBe(false);
      block.resolve(bytes);
      await pending;
      expect(view.getState("publication")).toMatchObject({ phase: "ready", text: "hello" });
      expect(h.frames.map(frame => frame.type)).toEqual(["file_open", "file_digest", "file_close"]);

      const promoted = view.open(descriptor("other-auto"), "auto");
      expect(view.open(descriptor("other-auto"), "view")).toBe(promoted);
      view.cancel("other-auto", "reader");
      expect(view.getState("other-auto")).toMatchObject({ phase: "error", error: "cancelled" });
      await promoted;
      await view.open(descriptor("other-auto"), "auto");
      expect(h.frames.filter(frame => frame.type === "file_open")).toHaveLength(1);
    } finally { h.controller.dispose(); }
  });

  it.each([
    ["view", "reader"], ["download", "reader"], ["download", "card"],
  ] as const)("retry(%s) keeps a separate consumer when %s cancels a non-previewable original", async (intent, released) => {
    const h = harness();
    const view = publishedFilesView(h.controller, h.controller.snapshot(), true);
    try {
      const pending = view.open(descriptor(), "view");
      expect(view.open(descriptor(), "download")).toBe(pending);
      expect(view.retry!(descriptor(), intent)).toBe(pending);
      await drain();
      expect(h.controller.receive(h.opened(bytes.length, { kind: "none" }))).toBe(true);
      await drain();
      view.cancel("publication", released);
      // 重复释放也不能删掉仍持有的另一个 download。
      view.cancel("publication", released);
      expect([view.active, view.activeKey, view.activeIntent]).toEqual([true, "publication", "download"]);
      h.deliver();
      await pending;
      const result = h.controller.snapshot().files.get("publication");
      expect(result).toMatchObject({ phase: "ready", intent: "download", current: { preview: { kind: "none" } } });
      expect(new Uint8Array(await result!.result!.blob.arrayBuffer())).toEqual(bytes);
      expect(h.frames.map(frame => frame.type)).toEqual(["file_open", "file_digest", "file_close"]);
    } finally { h.controller.dispose(); }
  });

  it("cancels pending binary reads back to manual when only a reader view remains", async () => {
    const data = new Uint8Array(FILE_BLOCK_BYTES + bytes.length);
    const h = harness({ cacheBytes: data.length });
    const view = publishedFilesView(h.controller, h.controller.snapshot(), true);
    try {
      const pending = view.open(descriptor(), "view");
      expect(view.open(descriptor(), "download")).toBe(pending);
      await drain();
      const opened = h.opened(data.length, { kind: "none" });
      expect(h.controller.receive(opened)).toBe(true);
      await drain();
      h.readBlock.mockResolvedValueOnce(data.subarray(0, FILE_BLOCK_BYTES));
      const late = h.holdBlock();
      h.deliver(data);
      await vi.waitFor(() => expect(view.getState("publication")?.receivedBytes).toBe(FILE_BLOCK_BYTES));
      expect(h.readBlock).toHaveBeenNthCalledWith(2, opened.transfer_id, FILE_BLOCK_BYTES, bytes.length, expect.any(AbortSignal));
      view.cancel("publication", "card");
      expect([view.active, view.activeKey, view.activeIntent]).toEqual([false, undefined, undefined]);
      expect(view.getState("publication")).toMatchObject({ phase: "manual", preview: { kind: "none" }, byteLength: opened.byte_length });
      expect(h.last("file_close").transfer_id).toBe(opened.transfer_id);
      expect(h.readBlock.mock.calls[1][3].aborted).toBe(true);
      late.resolve(data.subarray(FILE_BLOCK_BYTES));
      await pending;
      expect(view.getState("publication")?.phase).toBe("manual");
      expect(h.create).not.toHaveBeenCalled();
      expect((await h.acquire("publication", data, "download", { kind: "none" })).phase).toBe("ready");
    } finally { h.controller.dispose(); }
  });

  it("treats a reference's original request as reader-owned even when its effective intent is download", async () => {
    const h = harness();
    const view = publishedFilesView(h.controller, h.controller.snapshot(), true);
    const source = { reference: { event_id: "reply", block_index: 0, offset: 4 } };
    const key = fileKey(source);
    try {
      const pending = view.refreshReference!(source, "view");
      expect(view.refreshReference!(source, "download")).toBe(pending);
      expect([view.activeKey, view.activeIntent]).toEqual([key, "download"]);
      view.cancel(key, "card");
      expect(view.active).toBe(true);
      await drain();
      const late = h.referenceOpened();
      view.cancel(key, "reader");
      expect(view.getState(key)).toMatchObject({ phase: "error", error: "cancelled" });
      expect(h.controller.receive(late)).toBe(true);
      await pending;
      expect(h.frames.map(frame => frame.type)).toEqual(["file_reference_open", "file_close"]);
    } finally { h.controller.dispose(); }
  });

  it("allows ready saves but does not preempt an explicit download with another view", async () => {
    const h = harness();
    const view = publishedFilesView(h.controller, h.controller.snapshot(), true);
    try {
      await h.acquire("ready");
      const auto = view.open(descriptor("auto"), "auto");
      const first = view.open(descriptor("first"), "download");
      await auto;
      expect(view.getState("auto")?.error).toBe("cancelled");
      await drain();
      const old = h.opened();
      const count = h.frames.length;
      await view.open(descriptor("ready"), "download");
      await view.open(descriptor("blocked"), "download");
      await view.retry!(descriptor("ready"), "download");
      await view.open(descriptor("queued-auto"), "auto");
      expect(view.getState("ready")?.phase).toBe("ready");
      expect(view.getState("blocked")).toBeUndefined();
      expect(view.getState("queued-auto")).toBeUndefined();
      expect(view.activeKey).toBe("first");
      expect(h.frames).toHaveLength(count);

      await view.open(descriptor("next"), "view");
      expect(view.activeKey).toBe("first");
      expect(view.getState("next")).toBeUndefined();
      view.cancel("first", "card");
      await first;
      expect(view.getState("first")?.error).toBe("cancelled");
      const next = view.open(descriptor("next"), "view");
      await drain();
      expect([view.activeKey, view.activeIntent]).toEqual(["next", "view"]);
      expect(h.controller.receive(old)).toBe(true);
      expect(h.last("file_close").transfer_id).toBe(old.transfer_id);
      expect(h.controller.receive(h.opened())).toBe(true);
      await drain();
      h.deliver();
      await next;
      const idleAuto = view.open(descriptor("queued-auto"), "auto");
      expect([view.activeKey, view.activeIntent]).toEqual(["queued-auto", "auto"]);
      view.cancel();
      await idleAuto;
      expect(view.active).toBe(false);
    } finally { h.controller.dispose(); }
  });

  it("preserves every byte value across a full block and a short final block", async () => {
    const h = harness();
    const data = new Uint8Array(FILE_BLOCK_BYTES + 2);
    for (let i = 0; i < data.length; i += 1) data[i] = i % 256;
    try {
      const { result } = await h.acquire("binary", data, "download", { kind: "none" });
      expect(result?.sha256).toBe(digest(data));
      expect(Buffer.from(await result!.blob.arrayBuffer()).equals(data)).toBe(true);
    } finally { h.controller.dispose(); }
  });

  it("reads consecutive large originals within the production budget and evicts the unpinned previous URL", async () => {
    const h = harness();
    const data = new Uint8Array(33 * 1024 * 1024).fill(65);
    try {
      const first = await h.acquire("first-large", data, "download", { kind: "none" });
      expect(first.result?.blob.size).toBe(data.length);
      const second = await h.acquire("second-large", data, "download", { kind: "none" });
      expect(h.controller.snapshot().files.get("first-large")).toMatchObject({ phase: "idle", result: undefined });
      expect(second.result).toMatchObject({ blob: expect.objectContaining({ size: data.length }), sha256: digest(data) });
      expect(h.revoke).toHaveBeenCalledExactlyOnceWith(first.result!.url);
    } finally { h.controller.dispose(); }
  }, 15_000);
});

describe("FileTransferController attachment sources", () => {
  const ATTACHMENT_ID = "attachment-1";
  const attachment = (patch: Partial<AttachmentFileDescriptor> = {}): AttachmentFileDescriptor => ({
    attachment_id: ATTACHMENT_ID, file_name: "截图.png", mime_type: "image/png", byte_length: bytes.byteLength, sha256: digest(bytes), ...patch,
  });
  function attachmentOpened(h: ReturnType<typeof harness>, patch: Record<string, unknown> = {}): ServerFrame {
    const request = h.last("file_attachment_open");
    return {
      protocol_version: 3, type: "file_opened", in_reply_to: request.id, target_channel_id: request.channel_id,
      session_id: request.session_id, attachment_id: request.attachment_id, transfer_id: `transfer-${request.id}`,
      file_version: fileVersion, resume_anchor: resumeAnchor,
      file_name: "截图.png", mime_type: "image/png", byte_length: bytes.byteLength, preview: { kind: "image", width: 1, height: 1 }, ...patch,
    } as ServerFrame;
  }

  it("opens by attachment_id, keys state apart from publications and reaches ready", async () => {
    const h = harness();
    const promise = h.controller.open(attachment(), "view");
    await drain();
    expect(h.last("file_attachment_open")).toMatchObject({ attachment_id: ATTACHMENT_ID });
    expect(h.frames.some((frame) => frame.type === "file_open")).toBe(false);
    expect(h.controller.receive(attachmentOpened(h, { attachment_id: undefined, publication_id: ATTACHMENT_ID }))).toBe(false);
    expect(h.controller.receive(attachmentOpened(h))).toBe(true);
    await drain();
    h.deliver();
    await promise;
    expect(h.controller.snapshot().files.get(fileKey(attachment()))).toMatchObject({ phase: "ready", result: { url: "blob:test-1" } });
    expect(h.controller.snapshot().files.has(ATTACHMENT_ID)).toBe(false);
  });

  it("rejects originals whose size or digest differs from the upload record", async () => {
    const sized = harness();
    const first = sized.controller.open(attachment(), "view");
    await drain();
    expect(sized.controller.receive(attachmentOpened(sized, { byte_length: bytes.byteLength + 1 }))).toBe(true);
    await first;
    expect(sized.controller.snapshot().files.get(fileKey(attachment()))).toMatchObject({ phase: "error", error: "integrity_mismatch" });
    expect(sized.last("file_close")).toMatchObject({ transfer_id: expect.stringMatching(/^transfer-/) });

    const hashed = harness();
    const second = hashed.controller.open(attachment({ sha256: "0".repeat(64) }), "view");
    await drain();
    expect(hashed.controller.receive(attachmentOpened(hashed))).toBe(true);
    await drain();
    hashed.deliver();
    await second;
    expect(hashed.controller.snapshot().files.get(fileKey(attachment()))).toMatchObject({ phase: "error", error: "integrity_mismatch" });
    expect(hashed.readBlock).not.toHaveBeenCalled();
    expect(hashed.create).not.toHaveBeenCalled();
  });

  it("treats an old extension's upgrade reply as unsupported only for attachment opens", async () => {
    const h = harness();
    const promise = h.controller.open(attachment(), "view");
    await drain();
    const request = h.last("file_attachment_open");
    expect(h.controller.receive({ protocol_version: 3, type: "protocol_error", target_channel_id: request.channel_id,
      in_reply_to: request.id, code: "protocol_upgrade_required", message: "Protocol v2 is required" })).toBe(true);
    await promise;
    expect(h.controller.snapshot().files.get(fileKey(attachment()))).toMatchObject({ phase: "error", error: "unsupported" });

    const published = h.controller.open(descriptor(), "view");
    await drain();
    const open = h.last("file_open");
    expect(h.controller.receive({ protocol_version: 3, type: "protocol_error", target_channel_id: open.channel_id,
      in_reply_to: open.id, code: "protocol_upgrade_required", message: "Protocol v2 is required" })).toBe(false);
    h.controller.cancel();
    await published;
  });
});
