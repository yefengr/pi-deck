import { constants, lstatSync, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { TIMELINE_MARKER_NAME } from './timeline/marker.js';

const MAX_HEADER_BYTES = 64 * 1024;
const MAX_PROOF_TAIL_BYTES = 8 * 1024 * 1024;

type NativeRecord = { type?: string; customType?: string; id?: string; parentId?: string | null; message?: { role?: string } };

function record(line: string): NativeRecord | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as NativeRecord : undefined;
  } catch { return undefined; }
}

function readAt(fd: number, length: number, position: number): Buffer {
  const out = Buffer.allocUnsafe(length);
  for (let count = 0; count < length;) {
    const read = readSync(fd, out, count, length - count, position + count);
    if (!read) throw new Error('native proof changed');
    count += read;
  }
  return out;
}

/** 重读已租用文件的完整记录，不调用可能迁移或写回 JSONL 的 SDK open()。 */
export function confirmsNativeUser(manager: SessionManager, message: object, markerId: string): boolean {
  const path = manager.getSessionFile();
  const branch = manager.getBranch();
  const index = branch.findIndex((entry) => entry.id === markerId && entry.type === 'custom' && entry.customType === TIMELINE_MARKER_NAME);
  if (!path || index < 0) return false;
  // 与恢复投影一致：只跨过透明 custom 和模型切换记录，禁止近似匹配。
  const entry = branch.slice(index + 1).find((item) =>
    item.type !== 'model_change' && (item.type !== 'custom' || item.customType === TIMELINE_MARKER_NAME));
  if (entry?.type !== 'message' || entry.message.role !== 'user' || entry.message !== message) return false;
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd);
    if (!before.isFile() || before.size <= 0) return false;
    const header = readAt(fd, Math.min(before.size, MAX_HEADER_BYTES), 0).toString('utf8').split('\n', 1)[0]!;
    const parsedHeader = record(header);
    if (parsedHeader?.type !== 'session' || parsedHeader.id !== manager.getSessionId()) return false;
    const start = Math.max(0, before.size - MAX_PROOF_TAIL_BYTES);
    const lines = readAt(fd, before.size - start, start).toString('utf8').split('\n');
    if (start > 0) lines.shift();
    lines.pop(); // 忽略尚未完成的末尾行。
    const byId = new Map<string, NativeRecord>();
    for (const line of lines) {
      const parsed = record(line);
      if (parsed?.id) {
        if (byId.has(parsed.id)) return false;
        byId.set(parsed.id, parsed);
      }
    }
    const user = byId.get(entry.id);
    const marker = byId.get(markerId);
    if (user?.type !== 'message' || user.message?.role !== 'user' || marker?.type !== 'custom' || marker.customType !== TIMELINE_MARKER_NAME) return false;
    const expected = branch.slice(index, branch.findIndex((item) => item.id === entry.id) + 1);
    if (expected.some((item, i) => byId.get(item.id)?.parentId !== (i === 0 ? item.parentId : expected[i - 1]!.id))) return false;
    const after = lstatSync(path);
    return after.isFile() && before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs;
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}
