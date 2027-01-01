import clip from "@/test/fixtures/320x180.mp4?url";
import { createRef, useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { FILE_BLOCK_BYTES } from "@pi-air/protocol/outer";
import { PUBLISHED_FILE_TYPE, type ClientFrame, type ServerFrame } from "@pi-air/protocol/session";
import { MessageList } from "@/components/pwa/message-list";
import { ReaderLayoutContext } from "@/components/pwa/reader-layout";
import { PublishedFilesProvider } from "@/components/pwa/published-files-context";
import { publishedFilesView } from "@/components/pwa/published-files-bridge";
import { renderPwa } from "@/test/browser/render";
import { writeOriginal } from "./original-cache";
import { makePwaDeviceId, openPwaDatabase, removePwaDeviceData } from "./db";
import { FileTransferController } from "./file-transfer";
import { fileKey, type FileSource } from "./file-source";
import { loadOriginal, originalKey, rememberUpload } from "./transfer-original";
import { FILE_TEXT_RENDER_CHARACTERS } from "./file-preview";

const scope = { deviceId: "original-test", endpointId: "slot", sessionId: "session", selfSenderRef: "sender", runtimeInstanceId: "instance", channelId: "channel", leafId: null };
const device = { id: makePwaDeviceId(scope.deviceId), deviceId: scope.deviceId, relayUrl: "ws://127.0.0.1", pairedAt: "2026-12-20T00:00:00Z" };
const metadata = { file_name: "notes.txt", mime_type: "text/plain" };
const publication = { ...metadata, publication_id: "notes", tool_call_id: "publish", byte_length: 5 };
const controllers: FileTransferController[] = [];
const frames: ClientFrame[] = [];
const blocks: Array<{ offset: number; length: number }> = [];
const fileVersion = "a".repeat(64);
const resumeAnchor = "12345678-1234-4234-8234-123456789abc";
const transferId = "transfer";
const clear = () => removePwaDeviceData(device.deviceId, device.id);
beforeEach(async () => { await clear(); await (await openPwaDatabase()).devices.put(device); });
afterEach(async () => {
  controllers.splice(0).forEach(controller => controller.dispose());
  frames.length = 0;
  blocks.length = 0;
  await clear();
});

async function payload(text: string) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return { bytes, sha256: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("") };
}

async function connect(text: string, target = scope, version: string | null = fileVersion) {
  const { bytes, sha256 } = await payload(text);
  const controller = new FileTransferController();
  controllers.push(controller);
  controller.connect(target, frame => {
    frames.push(frame);
    const base = { protocol_version: 3, in_reply_to: frame.id, target_channel_id: target.channelId, session_id: target.sessionId, transfer_id: transferId } as const;
    const reply = (message: ServerFrame) => queueMicrotask(() => controller.receive(message));
    const opened = { ...base, ...metadata, type: "file_opened", file_version: version ?? fileVersion,
      resume_anchor: resumeAnchor, byte_length: bytes.length, preview: { kind: "text" } } as const;
    if (frame.type === "file_open" || frame.type === "file_attachment_open") {
      const source = frame.type === "file_open" ? { publication_id: frame.publication_id } : { attachment_id: frame.attachment_id };
      reply({ ...opened, ...source });
    }
    if (frame.type === "file_reference_open") {
      if (!version) reply({ protocol_version: 3, in_reply_to: frame.id, target_channel_id: target.channelId, session_id: target.sessionId, type: "file_error", code: "not_available" });
      else reply({ ...opened, reference: frame.reference });
    }
    if (frame.type === "file_digest") {
      reply({ ...base, type: "file_digest_result", file_version: opened.file_version, byte_length: bytes.length, sha256 });
    }
  }, device.pairedAt, async (id, offset, length, signal) => {
    blocks.push({ offset, length });
    signal.throwIfAborted();
    expect(id).toBe(transferId);
    return bytes.subarray(offset, offset + length);
  });
  return controller;
}

async function preview(controller: FileTransferController, source: FileSource) {
  await controller.open(source, "view");
  const entry = controller.snapshot().files.get(fileKey(source));
  expect(entry?.phase).toBe("ready");
  const response = await fetch(entry!.result!.url);
  return { text: entry!.result!.text, saved: await response.text() };
}

const reads = () => blocks.length;
const digests = () => frames.filter(frame => frame.type === "file_digest").length;

test("validated empty-MIME upload without a cover opens locally as MP4, including after reload", async () => {
  const original = new File([await (await fetch(clip)).blob()], "clip.mp4");
  const digest = await crypto.subtle.digest("SHA-256", await original.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  const attachment = { attachment_id: "movie", file_name: original.name, mime_type: "application/octet-stream", byte_length: original.size, sha256 };
  const first = await connect("wrong");
  first.uploaded(scope, original, attachment);
  for (const controller of [first, await connect("other")]) {
    await controller.open(attachment, "view");
    const entry = controller.snapshot().files.get(fileKey(attachment));
    expect(entry?.current).toMatchObject({ mime_type: "video/mp4", preview: { kind: "video" } });
    expect(entry?.result?.blob.type).toBe("video/mp4");
    expect(await entry?.result?.blob.arrayBuffer()).toEqual(await original.arrayBuffer());
  }
  expect(attachment.mime_type).toBe("application/octet-stream");
  expect(frames).toEqual([]);
});

test("two cached 40 MiB movies hand off the reader pin before switching or immediately downloading", async () => {
  const controller = await connect("wrong");
  const target = document.createElement("div");
  document.body.append(target);
  const byte_length = 40 * 1024 * 1024;
  const sources = ["first", "second"].map(publication_id => ({ ...publication, publication_id,
    file_name: `${publication_id}.mp4`, byte_length, mime_type: "video/mp4" }));
  const bytes = new Uint8Array(byte_length);
  const sample = new Uint8Array(await (await fetch(clip)).arrayBuffer());
  bytes.set(sample);
  // MP4 末尾的合法 free box 补足真实预算，仍由浏览器解码原有画面。
  new DataView(bytes.buffer).setUint32(sample.length, byte_length - sample.length);
  bytes.set(new TextEncoder().encode("free"), sample.length + 4);
  const items = sources.map(({ publication_id, ...data }) => ({ kind: "event" as const, event: {
    session_id: scope.sessionId, leaf_id: "leaf", group_id: "group", timestamp: 10, kind: "custom" as const,
    event_id: publication_id, truncated: false, payload: { custom_type: PUBLISHED_FILE_TYPE, data },
  } }));
  function Timeline() {
    const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
    return <ReaderLayoutContext.Provider value={{ target, split: true, setActive: () => {} }}>
      <PublishedFilesProvider value={publishedFilesView(controller, state, true)}>
        <MessageList items={items} hasEarlier={false} listRef={createRef()} bottomSentinelRef={createRef()} onScroll={() => {}} isLive />
      </PublishedFilesProvider>
    </ReaderLayoutContext.Provider>;
  }
  try {
    for (const [i, file] of sources.entries()) {
      bytes[byte_length - 1] = i;
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const sha256 = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
      const saved = await writeOriginal({ ...scope, pairedAt: device.pairedAt }, originalKey(file), {
        blob: new Blob([bytes]), byte_length, sha256, file_name: file.file_name, mime_type: file.mime_type, preview: { kind: "video" },
      });
      expect(saved?.sha256).toBe(sha256);
    }
    const screen = await renderPwa(<Timeline />);
    for (const file of sources) {
      await screen.getByRole("button", { name: `Play video ${file.file_name}` }).click();
      await expect.poll(() => target.querySelector<HTMLVideoElement>(`video[aria-label="${file.file_name}"]`)?.videoWidth).toBe(320);
      expect(target.querySelectorAll("video")).toHaveLength(1);
    }
    const last = target.querySelector("video")!;
    target.querySelector<HTMLButtonElement>(".pwa-tool-reader-close")!.click();
    await controller.open(sources[0], "download");
    expect(last.paused && !last.hasAttribute("src")).toBe(true);
    expect(controller.snapshot().files.get("first")).toMatchObject({ phase: "ready", receivedBytes: byte_length });
    expect(frames).toEqual([]);
    await screen.unmount();
  } finally { target.remove(); }
});

test("a reference always reopens, closes cache hits, and never falls back after a rejected open", async () => {
  const source = { reference: { event_id: "assistant", block_index: 0, offset: 10 } };
  const first = await connect("first");
  await preview(first, source);
  await preview(first, source);
  await preview(await connect("first"), source);
  expect(frames.filter(frame => frame.type === "file_reference_open")).toHaveLength(3);
  expect(frames.filter(frame => frame.type === "file_close")).toHaveLength(3);
  expect(digests()).toBe(1);
  expect(reads()).toBe(1);
  const newer = await connect("other", scope, "b".repeat(64));
  expect((await preview(newer, source)).saved).toBe("other");
  await preview(newer, { reference: { ...source.reference, offset: 20 } });
  expect(reads()).toBe(3);
  const denied = await connect("other", scope, null);
  await denied.open(source, "view");
  expect(denied.snapshot().files.get(fileKey(source))?.phase).toBe("error");
  expect(denied.snapshot().files.get(fileKey(source))?.result).toBeUndefined();
  expect(digests()).toBe(3);
  expect(reads()).toBe(3);
});

test.each([64, 5])('cached audio gets its own playback lease alongside a pending download (budget %i)', async cacheBytes => {
  const sample = await payload('voice');
  const file = { ...publication, publication_id: 'audio', file_name: 'clip.wav', mime_type: 'audio/wav' };
  const stored = await writeOriginal({ ...scope, pairedAt: device.pairedAt }, originalKey(file), {
    ...file, blob: new Blob([sample.bytes]), sha256: sample.sha256, preview: { kind: 'audio' },
  });
  expect(stored).toBeDefined();
  const controller = new FileTransferController({ cacheBytes });
  controllers.push(controller);
  const sent: ClientFrame[] = [];
  controller.connect(scope, frame => { sent.push(frame); }, device.pairedAt, async () => new Uint8Array(0));
  const pending = controller.open(publication, 'download');
  await expect.poll(() => sent[0]?.type).toBe('file_open');
  controller.receive({ type: 'file_opened', protocol_version: 3, target_channel_id: scope.channelId, in_reply_to: sent[0].id,
    session_id: scope.sessionId, publication_id: publication.publication_id, transfer_id: transferId, file_version: fileVersion,
    resume_anchor: resumeAnchor, ...metadata, byte_length: 5, preview: { kind: 'text' } });
  await expect.poll(() => sent[1]?.type).toBe('file_digest');
  controller.listen(file);
  await expect.poll(() => controller.playback(file.publication_id)?.localUrl).toMatch(/^blob:/);
  const url = controller.playback(file.publication_id)!.localUrl!;
  expect(await (await fetch(url)).text()).toBe('voice');
  expect(controller.snapshot().activeKey).toBe(publication.publication_id);
  expect(sent.map(f => f.type)).toEqual(['file_open', 'file_digest']);
  controller.stopMedia();
  expect(controller.snapshot().active).toBe(true);
  controller.cancel(publication.publication_id, 'card');
  await pending;
  expect(sent.map(f => f.type)).toEqual(['file_open', 'file_digest', 'file_close']);
});

test("a publication pins the first complete original across controllers, including the unrendered tail", async () => {
  const original = "a".repeat(FILE_BLOCK_BYTES + 100);
  const first = await connect(original);
  expect(await preview(first, publication)).toEqual({ text: original.slice(0, FILE_TEXT_RENDER_CHARACTERS), saved: original });
  expect(blocks).toEqual([{ offset: 0, length: FILE_BLOCK_BYTES }, { offset: FILE_BLOCK_BYTES, length: 100 }]);
  first.dispose();
  const reopened = await connect("b".repeat(original.length), { ...scope, channelId: "other", runtimeInstanceId: "reopened" });
  expect((await preview(reopened, publication)).saved).toBe(original);
  expect(frames.filter(frame => frame.type === "file_open")).toHaveLength(1);
  expect(digests()).toBe(1);
  expect(reads()).toBe(2);
  const otherSession = await connect("other", { ...scope, sessionId: "different" });
  expect((await preview(otherSession, publication)).saved).toBe("other");
  expect(reads()).toBe(3);
  await clear();
  await (await openPwaDatabase()).devices.put(device);
  expect((await preview(await connect("again"), publication)).saved).toBe("again");
  expect(reads()).toBe(4);
});

test("cached originals keep the auto and manual preview gates and cannot win a concurrent unpair", async () => {
  const { bytes, sha256 } = await payload("bytes");
  const attachment = { ...metadata, mime_type: "application/octet-stream", attachment_id: "data", sha256, byte_length: bytes.length };
  const file = new File([bytes], metadata.file_name, { type: attachment.mime_type });
  const first = await connect("bytes");
  first.uploaded(scope, file, attachment);
  await first.open(attachment, "view");
  expect(first.snapshot().files.get(fileKey(attachment))?.phase).toBe("manual");
  await first.open(attachment, "download");
  expect(first.snapshot().files.get(fileKey(attachment))?.phase).toBe("ready");
  expect(frames).toHaveLength(0);
  await preview(first, publication);
  const next = await connect("other");
  await next.open(publication, "auto");
  expect(next.snapshot().files.get(fileKey(publication))?.phase).toBe("manual");
  expect(reads()).toBe(1);
  const pair = { ...scope, pairedAt: device.pairedAt };
  const removal = clear();
  rememberUpload(pair, file, attachment);
  const pending = loadOriginal(pair, attachment);
  await removal;
  expect(await pending).toBeUndefined();
});

test("verified upload originals skip the first fetch; another attachment needs one read and a matching digest", async () => {
  const { bytes, sha256 } = await payload("local");
  const attachment = { ...metadata, attachment_id: "attached", sha256, byte_length: bytes.length };
  const source = await connect("other");
  source.uploaded(scope, new File([bytes], metadata.file_name, { type: metadata.mime_type }), attachment);
  expect((await preview(source, attachment)).saved).toBe("local");
  source.dispose();
  const reopened = await connect("local");
  expect((await preview(reopened, attachment)).saved).toBe("local");
  expect(frames).toHaveLength(0);
  const foreign = { ...attachment, attachment_id: "other" };
  expect((await preview(reopened, foreign)).saved).toBe("local");
  expect((await preview(await connect("wrong"), foreign)).saved).toBe("local");
  expect(digests()).toBe(1);
  expect(reads()).toBe(1);
  await reopened.open({ ...foreign, sha256: "a".repeat(64) }, "view");
  expect(reopened.snapshot().files.get(fileKey(foreign))?.error).toBe("integrity_mismatch");
  expect(digests()).toBe(2);
  expect(reads()).toBe(1);
});
