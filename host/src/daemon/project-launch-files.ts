import {
  constants, closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync,
  type BigIntStats,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DeckError } from './store.js';

// Darwin 的 O_NOFOLLOW_ANY 不可与 O_DIRECTORY / O_NOFOLLOW 组合；类型由 fstat 核对。
const DARWIN_NOFOLLOW_ANY = 0x20000000;
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK;
const MAX_ROOT_SEGMENTS = 128;
const MAX_DIRECTORY_ENTRIES = 4096;
const CODE = 'project_unavailable';

type Anchor = { path: string; fd: number; stat: BigIntStats };
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;

function statOrMissing(path: string): BigIntStats | undefined {
  try { return lstatSync(path, { bigint: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new DeckError(CODE);
  }
}

function openRead(path: string, directory: boolean): number {
  const flags = READ_FLAGS | (process.platform === 'darwin' ? DARWIN_NOFOLLOW_ANY :
    constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0));
  try { return openSync(path, flags); } catch { throw new DeckError(CODE); }
}

function segment(name: string): void {
  if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw new DeckError(CODE);
}

/**
 * 每一级保留目录句柄与身份。Linux 以父 fd 解析子项；Darwin 以核验的身份链
 * 加内核 O_NOFOLLOW_ANY 拒绝所有中间链接，打开前后均复核整条链，绝不盲读路径。
 */
export class LaunchDirectory {
  private closed = false;
  private constructor(private readonly anchors: Anchor[], private readonly ownedFrom: number) {}

  get path(): string { return this.anchors.at(-1)!.path; }
  get identity(): { dev: string; ino: string } {
    const stat = this.anchors.at(-1)!.stat;
    return { dev: String(stat.dev), ino: String(stat.ino) };
  }

  static open(path: string): LaunchDirectory {
    if (!isAbsolute(path) || resolve(path) !== path) throw new DeckError(CODE);
    const names = path.split('/').filter(Boolean);
    if (names.length > MAX_ROOT_SEGMENTS) throw new DeckError(CODE);
    const anchors: Anchor[] = [];
    try {
      let current = '/';
      for (const name of ['', ...names]) {
        if (name) { segment(name); current = join(current, name); }
        const parent = anchors.at(-1);
        const target = process.platform === 'linux' && parent ? `/proc/self/fd/${parent.fd}/${name}` : current;
        const entry = statOrMissing(target);
        if (!entry?.isDirectory() || entry.isSymbolicLink()) throw new DeckError(CODE);
        const fd = openRead(target, true);
        try {
          const opened = fstatSync(fd, { bigint: true });
          if (!opened.isDirectory() || !same(entry, opened)) throw new DeckError(CODE);
          anchors.push({ path: current, fd, stat: opened });
        } catch { closeSync(fd); throw new DeckError(CODE); }
      }
      const directory = new LaunchDirectory(anchors, 0);
      directory.check();
      return directory;
    } catch {
      for (const anchor of anchors.reverse()) closeSync(anchor.fd);
      throw new DeckError(CODE);
    }
  }

  check(): void {
    if (this.closed) throw new DeckError(CODE);
    for (const anchor of this.anchors) {
      const current = statOrMissing(anchor.path);
      const opened = fstatSync(anchor.fd, { bigint: true });
      if (!current?.isDirectory() || current.isSymbolicLink() || !same(current, anchor.stat) || !same(opened, anchor.stat)) {
        throw new DeckError(CODE);
      }
    }
  }

  private childPath(name: string): string {
    segment(name);
    this.check();
    const parent = this.anchors.at(-1)!;
    return process.platform === 'linux' ? `/proc/self/fd/${parent.fd}/${name}` : join(parent.path, name);
  }

  directory(name: string): LaunchDirectory | undefined {
    const target = this.childPath(name);
    const entry = statOrMissing(target);
    if (!entry) { this.check(); return undefined; }
    if (entry.isFile()) { this.check(); return undefined; }
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new DeckError(CODE);
    const fd = openRead(target, true);
    try {
      const opened = fstatSync(fd, { bigint: true });
      this.check();
      if (!opened.isDirectory() || !same(entry, opened) || opened.dev !== this.anchors.at(-1)!.stat.dev) throw new DeckError(CODE);
      const result = new LaunchDirectory([...this.anchors, { path: join(this.path, name), fd, stat: opened }], this.anchors.length);
      result.check();
      return result;
    } catch { closeSync(fd); throw new DeckError(CODE); }
  }

  entries(limit = MAX_DIRECTORY_ENTRIES): { names: string[]; truncated: boolean } {
    this.check();
    const parent = this.anchors.at(-1)!;
    const path = process.platform === 'linux' ? `/proc/self/fd/${parent.fd}` : this.path;
    const dir = opendirSync(path);
    const names: string[] = [];
    let truncated = false;
    try {
      while (true) {
        const entry = dir.readSync();
        if (!entry) break;
        if (names.length >= Math.min(limit, MAX_DIRECTORY_ENTRIES)) { truncated = true; break; }
        names.push(entry.name);
      }
      this.check();
      return { names: names.sort(), truncated };
    } finally { dir.closeSync(); }
  }

  read(name: string, maxBytes: number, requirePrivate = false): string | undefined {
    const target = this.childPath(name);
    const entry = statOrMissing(target);
    if (!entry) { this.check(); return undefined; }
    if (!entry.isFile() || entry.isSymbolicLink()) throw new DeckError(CODE);
    const fd = openRead(target, false);
    try {
      const before = fstatSync(fd, { bigint: true });
      this.check();
      if (!before.isFile() || !same(entry, before) || before.dev !== this.anchors.at(-1)!.stat.dev || before.size > BigInt(maxBytes) ||
          before.nlink !== 1n || (requirePrivate && ((before.mode & 0o7777n) !== 0o600n || before.uid !== BigInt(process.getuid?.() ?? -1)))) {
        throw new DeckError(CODE);
      }
      // 不用 readFile：文件在 fstat 后增长时仍最多读 maxBytes + 1 字节。
      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length <= maxBytes) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (!count) break;
        length += count;
      }
      const after = fstatSync(fd, { bigint: true });
      this.check();
      const latest = statOrMissing(target);
      if (length > maxBytes || !latest || !same(before, after) || !same(after, latest) || after.size !== before.size ||
          after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw new DeckError(CODE);
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
    } finally { closeSync(fd); }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (let index = this.anchors.length - 1; index >= this.ownedFrom; index--) closeSync(this.anchors[index]!.fd);
  }
}

export function withLaunchDirectory<T>(path: string, read: (directory: LaunchDirectory) => T): T {
  const directory = LaunchDirectory.open(path);
  try { return read(directory); } finally { directory.close(); }
}
