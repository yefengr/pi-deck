import { readSync } from 'node:fs';

const MAX_HEADER_BYTES = 64 * 1024;
const HEADER_READ_CHUNK_BYTES = 4096;

export function firstLine(fd: number, size: bigint): Buffer | undefined {
  const length = size > BigInt(MAX_HEADER_BYTES) ? MAX_HEADER_BYTES : Number(size);
  const buffer = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    const count = readSync(fd, buffer, offset, Math.min(HEADER_READ_CHUNK_BYTES, length - offset), offset);
    if (!count) return undefined;
    const newline = buffer.subarray(offset, offset + count).indexOf(0x0a);
    if (newline !== -1) return buffer.subarray(0, offset + newline);
    offset += count;
  }
  // 只有确实到达文件末尾才接受没有换行的完整 JSON。
  return size === BigInt(length) ? buffer : undefined;
}
