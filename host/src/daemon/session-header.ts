import { readSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

const MAX_HEADER_BYTES = 64 * 1024;
const HEADER_READ_CHUNK_BYTES = 4096;

function* headerReads(size: bigint): Generator<{ buffer: Buffer; offset: number; length: number }, Buffer | undefined, number> {
  const length = size > BigInt(MAX_HEADER_BYTES) ? MAX_HEADER_BYTES : Number(size);
  const buffer = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    const count = yield { buffer, offset, length: Math.min(HEADER_READ_CHUNK_BYTES, length - offset) };
    if (!count) return undefined;
    const newline = buffer.subarray(offset, offset + count).indexOf(0x0a);
    if (newline !== -1) return buffer.subarray(0, offset + newline);
    offset += count;
  }
  // 只有确实到达文件末尾才接受没有换行的完整 JSON。
  return size === BigInt(length) ? buffer : undefined;
}

export function firstLine(fd: number, size: bigint): Buffer | undefined {
  const reads = headerReads(size);
  let chunk = reads.next();
  while (!chunk.done) {
    const { buffer, offset, length } = chunk.value;
    chunk = reads.next(readSync(fd, buffer, offset, length, offset));
  }
  return chunk.value;
}

export async function firstLineAsync(file: FileHandle, size: bigint, canRead: () => boolean): Promise<Buffer | undefined> {
  const reads = headerReads(size);
  let chunk = reads.next();
  while (!chunk.done) {
    if (!canRead()) return undefined;
    const { buffer, offset, length } = chunk.value;
    chunk = reads.next((await file.read(buffer, offset, length, offset)).bytesRead);
  }
  return chunk.value;
}

export function parseSessionCreatedAt(timestamp: unknown): number | undefined {
  if (typeof timestamp !== 'string') return undefined;
  const milliseconds = Date.parse(timestamp);
  // Pi 的原生头使用 toISOString；不接受 Date.parse 对非日期或模糊日期的宽松解释。
  if (Number.isSafeInteger(milliseconds) && milliseconds >= 0 && new Date(milliseconds).toISOString() === timestamp) return milliseconds;
  return undefined;
}
