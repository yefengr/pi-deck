import { afterEach, beforeEach, expect, test } from "vitest";
import { FILE_CHUNK_BYTES, type ClientFrame, type ServerFrame } from "@pi-deck/protocol/session";
import { makePwaDeviceId, openPwaDatabase, removePwaDeviceData } from "./db";
import { FileTransferController } from "./file-transfer";
import { fileKey, type FileSource } from "./file-source";
import { attachmentBytesToBase64 } from "./attachment-upload-prepare";
import { loadOriginal, rememberUpload } from "./transfer-original";
import { FILE_TEXT_RENDER_CHARACTERS } from "./file-preview";

const scope = { deviceId: "original-test", endpointId: "slot", sessionId: "session", selfSenderRef: "sender", runtimeInstanceId: "instance", channelId: "channel", leafId: null };
const device = { id: makePwaDeviceId(scope.deviceId), deviceId: scope.deviceId, relayUrl: "ws://127.0.0.1", pairedAt: "2026-12-20T00:00:00Z" };
const metadata = { file_name: "notes.txt", mime_type: "text/plain" };
const publication = { ...metadata, publication_id: "notes", tool_call_id: "publish", byte_length: 5 };
const controllers: FileTransferController[] = [];
const frames: ClientFrame[] = [];
const clear = () => removePwaDeviceData(device.deviceId, device.id);
beforeEach(async () => { await clear(); await (await openPwaDatabase()).devices.put(device); });
afterEach(async () => {
  controllers.splice(0).forEach(controller => controller.dispose());
  frames.length = 0;
  await clear();
});

async function payload(text: string) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return { bytes, sha256: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("") };
}

async function connect(text: string, target = scope, version: string | null = "a".repeat(64)) {
  const { bytes, sha256 } = await payload(text);
  const controller = new FileTransferController();
  controllers.push(controller);
  controller.connect(target, frame => {
    frames.push(frame);
    const base = { protocol_version: 2, in_reply_to: frame.id, target_channel_id: target.channelId, session_id: target.sessionId, transfer_id: "transfer" } as const;
    const reply = (message: ServerFrame) => queueMicrotask(() => controller.receive(message));
    if (frame.type === "file_open" || frame.type === "file_attachment_open") {
      const source = frame.type === "file_open" ? { publication_id: frame.publication_id } : { attachment_id: frame.attachment_id };
      reply({ ...base, ...source, ...metadata, type: "file_opened", byte_length: bytes.length, preview: { kind: "text" } });
    }
    if (frame.type === "file_reference_open") {
      if (!version) reply({ protocol_version: 2, in_reply_to: frame.id, target_channel_id: target.channelId, session_id: target.sessionId, type: "file_error", code: "not_available" });
      else reply({ ...base, ...metadata, type: "file_opened", reference: frame.reference, file_version: version, byte_length: bytes.length, preview: { kind: "text" } });
    }
    if (frame.type !== "file_read") return;
    const chunk = bytes.subarray(frame.offset, frame.offset + FILE_CHUNK_BYTES);
    reply({ ...base, type: "file_chunk", offset: frame.offset, data_base64: attachmentBytesToBase64(chunk),
      ...(frame.offset + chunk.length === bytes.length ? { final: true, total_bytes: bytes.length, sha256 } : { final: false }) });
  }, device.pairedAt);
  return controller;
}

async function preview(controller: FileTransferController, source: FileSource) {
  await controller.open(source, "view");
  const entry = controller.snapshot().files.get(fileKey(source));
  expect(entry?.phase).toBe("ready");
  const response = await fetch(entry!.result!.url);
  return { text: entry!.result!.text, saved: await response.text() };
}

const reads = () => frames.filter(frame => frame.type === "file_read").length;

test("a reference always reopens, closes cache hits, and never falls back after a rejected open", async () => {
  const source = { reference: { event_id: "assistant", block_index: 0, offset: 10 } };
  const first = await connect("first");
  await preview(first, source);
  await preview(first, source);
  await preview(await connect("first"), source);
  expect(frames.filter(frame => frame.type === "file_reference_open")).toHaveLength(3);
  expect(frames.filter(frame => frame.type === "file_close")).toHaveLength(3);
  expect(reads()).toBe(1);
  const newer = await connect("other", scope, "b".repeat(64));
  expect((await preview(newer, source)).saved).toBe("other");
  await preview(newer, { reference: { ...source.reference, offset: 20 } });
  expect(reads()).toBe(3);
  const denied = await connect("other", scope, null);
  await denied.open(source, "view");
  expect(denied.snapshot().files.get(fileKey(source))?.phase).toBe("error");
  expect(denied.snapshot().files.get(fileKey(source))?.result).toBeUndefined();
});

test("a publication pins the first complete original across controllers, including the unrendered tail", async () => {
  const original = "a".repeat(FILE_TEXT_RENDER_CHARACTERS + 100);
  const first = await connect(original);
  expect(await preview(first, publication)).toEqual({ text: original.slice(0, FILE_TEXT_RENDER_CHARACTERS), saved: original });
  expect(reads()).toBe(2);
  first.dispose();
  const reopened = await connect("b".repeat(original.length), { ...scope, channelId: "other", runtimeInstanceId: "reopened" });
  expect((await preview(reopened, publication)).saved).toBe(original);
  expect(frames.filter(frame => frame.type === "file_open")).toHaveLength(1);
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
  expect(reads()).toBe(1);
  await reopened.open({ ...foreign, sha256: "a".repeat(64) }, "view");
  expect(reopened.snapshot().files.get(fileKey(foreign))?.error).toBe("integrity_mismatch");
  expect(reads()).toBe(2);
});
