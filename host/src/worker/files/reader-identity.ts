import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, realpath, type FileHandle } from 'node:fs/promises';
import { dirname, parse } from 'node:path';
import { FileAccessError } from './safe-open.js';

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs && a.mode === b.mode && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export function fileVersion(stat: BigIntStats): string {
  // 与 sameFile 使用同一组身份和变化证据，不传路径、原属性或额外读取内容。
  const identity = [stat.dev, stat.ino, stat.birthtimeNs, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  return createHash('sha256').update(identity).digest('hex');
}

export function currentFilePath(path: string, original: BigIntStats): boolean {
  try {
    const current = lstatSync(path, { bigint: true });
    return current.isFile() && sameFile(original, current) && realpathSync.native(path) === path;
  } catch { return false; }
}

export async function verifyFile(handle: FileHandle, path: string, original: BigIntStats,
  checked: <T>(operation: () => Promise<T>) => Promise<T>): Promise<void> {
  try {
    const current = await checked(() => handle.stat({ bigint: true }));
    if (!sameFile(original, current)) throw new FileAccessError('file_changed');
    // 同一句柄属性检查不能替代路径身份检查；拒绝后来引入的父路径链接。
    let parent = dirname(path);
    const root = parse(parent).root;
    while (true) {
      const stat = await checked(() => lstat(parent, { bigint: true }));
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new FileAccessError('file_changed');
      if (parent === root) break;
      parent = dirname(parent);
    }
    const atPath = await checked(() => lstat(path, { bigint: true }));
    if (atPath.isSymbolicLink() || !sameFile(original, atPath)) throw new FileAccessError('file_changed');
    if (await checked(() => realpath(path)) !== path) throw new FileAccessError('file_changed');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(String(error.code))) {
      throw new FileAccessError('file_changed');
    }
    throw error;
  }
}
