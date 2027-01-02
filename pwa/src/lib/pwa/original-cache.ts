import {
  FILE_PREVIEW_MAX_BYTES, fileByteLengthSchema, fileFileNameSchema, fileMimeSchema, filePreviewSchema, fileSha256Schema,
  isPublishedAudioMime, type FilePreview,
} from "@pi-air/protocol/session";
import { hashFile } from "./file-storage";
import { makePwaDeviceId, openPwaDatabase, type PwaDatabase } from "./db";
import type { TimelineScope } from "./timeline-runtime";

const MAX_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 256;
const MAX_WRITE_ATTEMPTS = 3;

export type OriginalScope = Pick<TimelineScope, "deviceId" | "endpointId" | "sessionId" | "selfSenderRef"> & { pairedAt: string };
export type OriginalFile = {
  blob: Blob;
  sha256: string;
  file_name: string;
  mime_type: string;
  byte_length: number;
  preview: FilePreview;
  version?: string;
};

type OriginalMetadata = Omit<OriginalFile, "blob">;
export type PwaOriginalRecord = OriginalMetadata & { id: string; deviceId: string; usedAt: number; revision: string };
export type PwaOriginalBlobRecord = { id: string; deviceId: string; blob: Blob };
type Address = Pick<OriginalScope, "deviceId" | "pairedAt"> & { id: string; key: string };

export function publicationOriginalKey(publicationId: string): string {
  return JSON.stringify(["publication", publicationId]);
}

function isPublicationKey(key: string): boolean {
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && typeof parts[1] === "string" && parts[1].length > 0 && key === publicationOriginalKey(parts[1]);
  } catch { return false; }
}

function address({ deviceId, pairedAt, endpointId, sessionId, selfSenderRef }: OriginalScope, key: string): Address {
  return { deviceId, pairedAt, key, id: JSON.stringify([deviceId, pairedAt, endpointId, sessionId, selfSenderRef, key]) };
}

async function isPaired(db: PwaDatabase, { deviceId, pairedAt }: Address): Promise<boolean> {
  const device = await db.devices.get(makePwaDeviceId(deviceId));
  return device?.deviceId === deviceId && device.pairedAt === pairedAt;
}

function validatedMetadata({ sha256, file_name, mime_type, byte_length, preview, version }: OriginalMetadata, key: string): OriginalMetadata | undefined {
  if (!fileSha256Schema.safeParse(sha256).success || !fileFileNameSchema.safeParse(file_name).success
    || !fileMimeSchema.safeParse(mime_type).success || !fileByteLengthSchema.safeParse(byte_length).success
    || byte_length > FILE_PREVIEW_MAX_BYTES || (version !== undefined && typeof version !== "string")) return;
  const parsed = filePreviewSchema.safeParse(preview);
  if (!parsed.success || parsed.data.kind === "video" && mime_type !== "video/mp4") return;
  // MIME 或 Blob 类型不单独授予资格；音频只接受发布键下已确认的预览元数据。
  if (parsed.data.kind === "audio" && (!isPublicationKey(key) || !isPublishedAudioMime(mime_type))) return;
  return { sha256, file_name, mime_type, byte_length, preview: parsed.data, ...(version === undefined ? {} : { version }) };
}

function hasFullBlob(blob: unknown, byteLength: number): blob is Blob {
  return blob instanceof Blob && blob.size === byteLength;
}

async function verifiedOriginal(metadata: OriginalMetadata | undefined, blob: unknown): Promise<OriginalFile | undefined> {
  if (!metadata || !hasFullBlob(blob, metadata.byte_length)) return;
  const sha256 = await hashFile(blob);
  if (sha256 === metadata.sha256) return { ...metadata, blob };
}

async function inspect(db: PwaDatabase, target: Address, version: string | undefined) {
  return db.transaction("r", [db.devices, db.originals, db.originalBlobs], async () => {
    if (!await isPaired(db, target)) return;
    const record = await db.originals.get(target.id);
    const metadata = record?.deviceId === target.deviceId ? validatedMetadata(record, target.key) : undefined;
    const matched = metadata && metadata.version === version ? metadata : undefined;
    const saved = matched ? await db.originalBlobs.get(target.id) : undefined;
    const blob = saved?.deviceId === target.deviceId ? saved.blob : undefined;
    return { record, metadata, matched, blob };
  });
}

function sameRevision(left: PwaOriginalRecord | undefined, right: PwaOriginalRecord | undefined): boolean {
  return left && right ? left.revision === right.revision : left === right;
}

async function nextUsedAt(db: PwaDatabase): Promise<number> {
  const latest = await db.originals.where("usedAt").between(0, Number.MAX_SAFE_INTEGER, true, false).last();
  // 在同一事务中产生递增顺序，避免两次使用发生在同一毫秒或系统时钟回拨时排错。
  return Math.max(Date.now(), (latest?.usedAt ?? 0) + 1);
}

async function markUsed(db: PwaDatabase, id: string) {
  await db.originals.update(id, { usedAt: await nextUsedAt(db) });
}

async function deleteOriginals(db: PwaDatabase, ids: string[]) {
  if (ids.length) await Promise.all([db.originals.bulkDelete(ids), db.originalBlobs.bulkDelete(ids)]);
}

async function storeOriginal(db: PwaDatabase, { id, deviceId }: Address, { blob, ...metadata }: OriginalFile) {
  const usedAt = await nextUsedAt(db);
  await Promise.all([
    db.originals.put({ ...metadata, id, deviceId, usedAt, revision: crypto.randomUUID() }),
    db.originalBlobs.put({ id, deviceId, blob }),
  ]);
  // 配额只扫描有界元数据，不读取原件，也不因 touch 重写 Blob。
  const records: PwaOriginalRecord[] = [];
  const remove: string[] = [];
  let bytes = 0;
  for (const record of await db.originals.toArray()) {
    if (!fileByteLengthSchema.safeParse(record.byte_length).success || record.byte_length > FILE_PREVIEW_MAX_BYTES || !Number.isSafeInteger(record.usedAt)) {
      remove.push(record.id);
      continue;
    }
    bytes += record.byte_length;
    records.push(record);
  }
  let count = records.length;
  for (const record of records.sort((left, right) => left.usedAt - right.usedAt)) {
    if (count <= MAX_CACHE_ENTRIES && bytes <= MAX_CACHE_BYTES) break;
    count--;
    bytes -= record.byte_length;
    remove.push(record.id);
  }
  await deleteOriginals(db, remove);
}

export async function readOriginal(scope: OriginalScope, key: string, version?: string): Promise<OriginalFile | undefined> {
  try {
    const target = address(scope, key);
    const db = await openPwaDatabase();
    const snapshot = await inspect(db, target, version);
    if (!snapshot?.record || (snapshot.metadata && !snapshot.matched)) return;
    // 哈希不持有 IndexedDB 写锁；回提交前重新核对配对和记录，不能删掉并发替换的新版本。
    const file = await verifiedOriginal(snapshot.matched, snapshot.blob);
    return await db.transaction("rw", [db.devices, db.originals, db.originalBlobs], async () => {
      if (!await isPaired(db, target) || !sameRevision(snapshot.record, await db.originals.get(target.id))) return;
      if (file) await markUsed(db, target.id);
      else await deleteOriginals(db, [target.id]);
      return file;
    });
  } catch { return undefined; /* 原件缓存是可选能力。 */ }
}

export async function writeOriginal(scope: OriginalScope, key: string, file: OriginalFile): Promise<OriginalFile | undefined> {
  try {
    const metadata = validatedMetadata(file, key);
    if (!metadata || !hasFullBlob(file.blob, metadata.byte_length)) return;
    // 调用方已校验新原件的摘要；这里只对已有的候选赢家重新做完整校验。
    const proposed = { ...metadata, blob: file.blob };
    const target = address(scope, key);
    const db = await openPwaDatabase();
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const snapshot = await inspect(db, target, proposed.version);
      if (!snapshot) return;
      const winner = await verifiedOriginal(snapshot.matched, snapshot.blob);
      const result = await db.transaction("rw", [db.devices, db.originals, db.originalBlobs], async () => {
        if (!await isPaired(db, target)) return undefined;
        if (!sameRevision(snapshot.record, await db.originals.get(target.id))) return { retry: true } as const;
        if (winner) await markUsed(db, target.id);
        else await storeOriginal(db, target, proposed);
        return { file: winner ?? proposed };
      });
      if (!result || !("retry" in result)) return result?.file;
    }
  } catch { return undefined; /* 磁盘或配额故障不影响已传输的原件。 */ }
}

export async function touchOriginal(scope: OriginalScope, key: string): Promise<void> {
  try {
    const target = address(scope, key);
    const db = await openPwaDatabase();
    await db.transaction("rw", [db.devices, db.originals], async () => {
      if (await isPaired(db, target) && await db.originals.get(target.id)) await markUsed(db, target.id);
    });
  } catch { /* LRU 更新时间是尽力而为。 */ }
}
