import { FILE_PREVIEW_MAX_BYTES } from "@pi-air/protocol/session";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { clearPwaData, getPwaDatabase, makePwaDeviceId, openPwaDatabase, removePwaDeviceData } from "./db";
import { readOriginal, touchOriginal, writeOriginal, type OriginalFile, type OriginalScope } from "./original-cache";
import { loadOriginal, originalKey } from "./transfer-original";

const scope: OriginalScope = {
  deviceId: "originals/device", pairedAt: "2026-12-01T00:00:00.000Z", endpointId: "endpoint", sessionId: "session", selfSenderRef: "owner",
};
const key = JSON.stringify(["attachment", "att-1"]);
const publication = { publication_id: "audio", tool_call_id: "publish", file_name: "delivered.bin", mime_type: "application/octet-stream", byte_length: 5 };
const publicationKey = originalKey(publication);
const byteBudget = 256 * 1024 * 1024;
const entryBudget = 256;

function pair({ deviceId, pairedAt }: OriginalScope) {
  return getPwaDatabase().devices.put({ id: makePwaDeviceId(deviceId), deviceId, pairedAt, relayUrl: "ws://127.0.0.1:9" });
}

async function original(content: string, version?: string): Promise<OriginalFile> {
  const blob = new Blob([content], { type: "application/octet-stream" });
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return { blob, sha256, byte_length: blob.size, mime_type: "text/plain", file_name: "test.txt", preview: { kind: "text" }, version };
}

function holdNextHash() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const post = Worker.prototype.postMessage;
  vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(function (this: Worker, message: unknown) {
    entered.resolve();
    void release.promise.then(() => post.call(this, message));
  });
  return { entered: entered.promise, release: release.resolve };
}

beforeEach(async () => {
  await openPwaDatabase();
  await clearPwaData();
  await pair(scope);
});
afterEach(() => vi.restoreAllMocks());

test("tracks the first valid unversioned original across concurrent writes", async () => {
  const inputs = await Promise.all([original("one"), original("two"), original("three")]);
  const results = await Promise.all(inputs.map(file => writeOriginal(scope, key, file)));
  const winner = await readOriginal(scope, key);
  expect(inputs.map(file => file.sha256)).toContain(winner?.sha256);
  for (const result of results) expect(result?.sha256).toBe(winner?.sha256);
  const keptInput = inputs.find(file => file.sha256 === winner?.sha256);
  expect(await winner?.blob.text()).toBe(await keptInput?.blob.text());
  expect(await writeOriginal(scope, key, await original("later"))).toMatchObject({ sha256: winner?.sha256 });
  expect(await getPwaDatabase().originalBlobs.count()).toBe(1);
});

test.each(["audio/mpeg", "audio/wav", "audio/mp4"])("reloads the first verified publication original as %s", async (mime_type) => {
  const file = { ...await original("first"), mime_type, preview: { kind: "audio" } as const };
  const later = { ...await original("later"), mime_type: "text/plain" };
  expect(await writeOriginal(scope, publicationKey, file)).toMatchObject({ sha256: file.sha256 });
  expect(await writeOriginal(scope, publicationKey, later)).toMatchObject({ sha256: file.sha256, mime_type, preview: { kind: "audio" } });
  const loaded = await loadOriginal(scope, publication);
  expect(loaded).toMatchObject({ sha256: file.sha256, mime_type, preview: { kind: "audio" } });
  expect(await loaded?.blob.text()).toBe("first");
});

test("does not give an older download-only original eligibility based on candidate or Blob MIME", async () => {
  const verified = await original("first");
  const plain = { ...verified, mime_type: "audio/wav", preview: { kind: "none" } as const,
    blob: verified.blob.slice(0, verified.byte_length, "audio/wav") };
  await writeOriginal(scope, publicationKey, plain);
  expect(await writeOriginal(scope, publicationKey, { ...plain, preview: { kind: "audio" } })).toMatchObject({ preview: { kind: "none" } });
  expect(await loadOriginal(scope, { ...publication, mime_type: "audio/wav" })).toMatchObject({ preview: { kind: "none" } });
});

test.each([
  [key, "audio/mpeg"],
  [originalKey({ reference: { event_id: "event", block_index: 0, offset: 0 } }), "audio/wav"],
  [JSON.stringify(["publication", "audio", "extra"]), "audio/mp4"],
  [publicationKey, "audio/x-wav"],
  [publicationKey, "Audio/mpeg"],
  [publicationKey, "audio/mp4; codecs=mp4a"],
  [publicationKey, "video/mp4"],
])("rejects audio metadata on both cache writes and reads: %s / %s", async (sourceKey, mime_type) => {
  const db = getPwaDatabase();
  const file = await original("valid bytes");
  const preview = { kind: "audio" } as const;
  expect(await writeOriginal(scope, sourceKey, { ...file, mime_type, preview })).toBeUndefined();
  expect(await db.originalBlobs.count()).toBe(0);
  expect(await writeOriginal(scope, sourceKey, file)).toBeDefined();
  const [id] = await db.originals.toCollection().primaryKeys();
  await db.originals.update(id!, { mime_type, preview });
  expect(await readOriginal(scope, sourceKey)).toBeUndefined();
  expect(await db.originals.count()).toBe(0);
  expect(await db.originalBlobs.count()).toBe(0);
});

test("only persists publication audio originals up to 50 MiB inclusive", async () => {
  const db = getPwaDatabase();
  const block = new Uint8Array(1024 * 1024);
  const blob = new Blob(Array.from({ length: FILE_PREVIEW_MAX_BYTES / block.length }, () => block));
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  const exact: OriginalFile = { blob, sha256, byte_length: blob.size, preview: { kind: "audio" }, mime_type: "audio/mpeg", file_name: "boundary.mp3" };
  const over = { ...exact, blob: new Blob([blob, new Uint8Array(1)]), byte_length: blob.size + 1 };
  expect(await writeOriginal(scope, publicationKey, over)).toBeUndefined();
  expect(await db.originals.count()).toBe(0);
  expect(await writeOriginal(scope, publicationKey, exact)).toBeDefined();
  expect(await readOriginal(scope, publicationKey)).toMatchObject({ byte_length: FILE_PREVIEW_MAX_BYTES, sha256 });
  const [id] = await db.originals.toCollection().primaryKeys();
  await db.originals.update(id!, { byte_length: over.byte_length });
  await db.originalBlobs.update(id!, { blob: over.blob });
  const workerRequest = vi.spyOn(Worker.prototype, "postMessage");
  expect(await readOriginal(scope, publicationKey)).toBeUndefined();
  expect(workerRequest).not.toHaveBeenCalled();
  expect(await db.originals.count()).toBe(0);
  expect(await db.originalBlobs.count()).toBe(0);
});

test("isolates device, endpoint, session, owner, pairing and source key", async () => {
  const file = await original("scope-local");
  expect(await writeOriginal(scope, key, file)).toBeDefined();
  const otherDevice = { ...scope, deviceId: "other" };
  const rePaired = { ...scope, pairedAt: "2026-12-02T00:00:00.000Z" };
  await pair(otherDevice);
  for (const other of [otherDevice, { ...scope, endpointId: "other" }, { ...scope, sessionId: "other" }, { ...scope, selfSenderRef: "other" }, rePaired]) {
    expect(await readOriginal(other, key)).toBeUndefined();
  }
  expect(await readOriginal(scope, JSON.stringify(["publication", "att-1"]))).toBeUndefined();
  expect(await writeOriginal(rePaired, key, file)).toBeUndefined();
  expect(await readOriginal(scope, key)).toMatchObject({ sha256: file.sha256 });
  // 验证不能仅因为主键看起来有效就承认配对。
  const db = getPwaDatabase();
  await db.devices.update(makePwaDeviceId(scope.deviceId), { deviceId: otherDevice.deviceId });
  expect(await readOriginal(scope, key)).toBeUndefined();
  expect(await writeOriginal(scope, key, file)).toBeUndefined();
});

test("matches only the requested version and replaces it without deleting a concurrent newer version", async () => {
  const first = await original("version one", "v1");
  const next = await original("version two", "v2");
  await writeOriginal(scope, key, first);
  expect(await readOriginal(scope, key)).toBeUndefined();
  expect(await readOriginal(scope, key, "v2")).toBeUndefined();
  expect(await readOriginal(scope, key, "v1")).toMatchObject({ sha256: first.sha256 });
  const hold = holdNextHash();
  const reading = readOriginal(scope, key, "v1");
  try {
    await hold.entered;
    expect(await writeOriginal(scope, key, next)).toMatchObject({ sha256: next.sha256 });
  } finally { hold.release(); }
  expect(await reading).toBeUndefined();
  expect(await readOriginal(scope, key, "v1")).toBeUndefined();
  expect(await readOriginal(scope, key, "v2")).toMatchObject({ sha256: next.sha256 });
  expect(await getPwaDatabase().originalBlobs.count()).toBe(1);
});

test.each(["length", "metadata", "sha256"] as const)("deletes originals with corrupt %s instead of returning them", async (corruption) => {
  const file = await original("good");
  const db = getPwaDatabase();
  await writeOriginal(scope, key, file);
  const [id] = await db.originals.toCollection().primaryKeys();
  if (corruption === "length") await db.originals.update(id!, { byte_length: file.byte_length + 1 });
  else if (corruption === "metadata") await db.originals.update(id!, { file_name: "bad\0name" });
  else await db.originalBlobs.update(id!, { blob: new Blob(["oops"]) });

  expect(await readOriginal(scope, key)).toBeUndefined();
  expect(await db.originals.count()).toBe(0);
  expect(await db.originalBlobs.count()).toBe(0);
  expect(await writeOriginal(scope, key, file)).toMatchObject({ sha256: file.sha256 });
});

test("replaces a corrupt immutable entry even when a new write discovers the corruption first", async () => {
  const first = await original("one");
  const next = await original("two");
  const db = getPwaDatabase();
  await writeOriginal(scope, key, first);
  const [id] = await db.originals.toCollection().primaryKeys();
  await db.originalBlobs.update(id!, { blob: new Blob(["bad"]) });
  expect(await writeOriginal(scope, key, next)).toMatchObject({ sha256: next.sha256 });
  expect(await readOriginal(scope, key)).toMatchObject({ sha256: next.sha256 });
});

test.each(["unlink", "clear"] as const)("%s atomically clears the cache and prevents a late write", async (action) => {
  const file = await original("private original");
  const other = { ...scope, deviceId: "other" };
  const rePaired = { ...scope, pairedAt: "2026-12-02T00:00:00.000Z" };
  const db = getPwaDatabase();
  await pair(other);
  await writeOriginal(other, key, file);
  await writeOriginal(scope, key, file);

  const hold = holdNextHash();
  const writing = writeOriginal(scope, key, file);
  try {
    await hold.entered;
    if (action === "unlink") await removePwaDeviceData(scope.deviceId, makePwaDeviceId(scope.deviceId));
    else await clearPwaData();
    await pair(rePaired);
  } finally { hold.release(); }
  expect(await writing).toBeUndefined();
  expect(await writeOriginal(scope, key, file)).toBeUndefined();
  expect(await readOriginal(rePaired, key)).toBeUndefined();
  const kept = action === "unlink" ? 1 : 0;
  expect(await db.originals.count()).toBe(kept);
  expect(await db.originalBlobs.count()).toBe(kept);
  if (kept) expect(await readOriginal(other, key)).toMatchObject({ sha256: file.sha256 });
});

test("evicts least-recently-used original pairs by entry count, including read and explicit touch", async () => {
  const db = getPwaDatabase();
  const file = await original("small");
  const keyAt = (index: number) => JSON.stringify(["attachment", index]);
  const rows = Array.from({ length: entryBudget }, (_, index) => ({
    id: JSON.stringify([scope.deviceId, scope.pairedAt, scope.endpointId, scope.sessionId, scope.selfSenderRef, keyAt(index)]),
    deviceId: scope.deviceId, usedAt: index, revision: `${index}`,
  }));
  const { blob, ...metadata } = file;
  await db.originals.bulkPut(rows.map(row => ({ ...row, ...metadata })));
  await db.originalBlobs.bulkPut(rows.map(({ id, deviceId }) => ({ id, deviceId, blob })));
  await touchOriginal(scope, keyAt(0));
  expect(await readOriginal(scope, keyAt(1))).toMatchObject({ sha256: file.sha256 });
  expect(await writeOriginal(scope, keyAt(entryBudget), file)).toBeDefined();
  expect(await db.originals.count()).toBe(entryBudget);
  expect(await db.originalBlobs.count()).toBe(entryBudget);
  expect(await readOriginal(scope, keyAt(2))).toBeUndefined();
  expect(await db.originalBlobs.get(rows[2]!.id)).toBeUndefined();
  for (const index of [0, 1, entryBudget]) expect(await readOriginal(scope, keyAt(index))).toBeDefined();
});

test("also evicts on summed byte length independently of the entry limit", async () => {
  const db = getPwaDatabase();
  const { blob, ...metadata } = await original("small");
  // 直接模拟已用配额，不为测试预算实际分配 256 MiB 原件。
  const rows = Array.from({ length: Math.ceil(byteBudget / FILE_PREVIEW_MAX_BYTES) }, (_, index) => ({
    ...metadata, id: `budget-${index}`, deviceId: scope.deviceId, usedAt: index, revision: `${index}`,
    byte_length: Math.min(FILE_PREVIEW_MAX_BYTES, byteBudget - index * FILE_PREVIEW_MAX_BYTES),
  }));
  await db.originals.bulkPut(rows);
  await db.originalBlobs.bulkPut(rows.map(({ id, deviceId }) => ({ id, deviceId, blob })));
  expect(await writeOriginal(scope, key, { ...metadata, blob })).toBeDefined();
  expect(await db.originals.count()).toBe(rows.length);
  expect(await db.originalBlobs.count()).toBe(rows.length);
  expect(await db.originals.get(rows[0]!.id)).toBeUndefined();
  expect(await db.originalBlobs.get(rows[0]!.id)).toBeUndefined();
  expect(await readOriginal(scope, key)).toMatchObject({ sha256: metadata.sha256 });
});

test("rejects incomplete writes and rolls back both stores on storage failure", async () => {
  const db = getPwaDatabase();
  const first = await original("kept", "v1");
  const next = await original("replacement", "v2");
  expect(await writeOriginal(scope, key, { ...first, byte_length: first.byte_length + 1 })).toBeUndefined();
  expect(await db.originals.count()).toBe(0);
  expect(await writeOriginal(scope, key, first)).toBeDefined();
  vi.spyOn(db.originalBlobs, "put").mockRejectedValueOnce(new DOMException("test quota", "QuotaExceededError"));
  expect(await writeOriginal(scope, key, next)).toBeUndefined();
  expect(await db.originals.count()).toBe(1);
  expect(await db.originalBlobs.count()).toBe(1);
  expect(await readOriginal(scope, key, "v1")).toMatchObject({ sha256: first.sha256 });
  expect(await readOriginal(scope, key, "v2")).toBeUndefined();
});
