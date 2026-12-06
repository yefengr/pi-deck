import { constants, closeSync, fstatSync, lstatSync, openSync, realpathSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DeckError } from './store.js';

// Darwin 的 O_NOFOLLOW_ANY 不可与 O_DIRECTORY / O_NOFOLLOW 组合；类型由 fstat 核对。
const DARWIN_NOFOLLOW_ANY = 0x20000000;
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | (process.platform === 'darwin' ? DARWIN_NOFOLLOW_ANY :
  constants.O_NOFOLLOW | constants.O_DIRECTORY);
const MAX_ROOT_SEGMENTS = 128;
const CODE = 'project_unavailable';

type Anchor = { path: string; fd: number; stat: BigIntStats };
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;

/** 固定已授权项目的身份与祖先句柄；SDK 负责项目内资源解析，不在这里扫描配置。 */
export class LaunchDirectory {
  private closed = false;
  private constructor(private readonly anchors: Anchor[], private readonly alias: string) {}

  get path(): string { return this.anchors.at(-1)!.path; }
  get identity(): { dev: string; ino: string } {
    const stat = this.anchors.at(-1)!.stat;
    return { dev: String(stat.dev), ino: String(stat.ino) };
  }

  static open(alias: string): LaunchDirectory {
    if (!isAbsolute(alias) || resolve(alias) !== alias) throw new DeckError(CODE);
    const anchors: Anchor[] = [];
    try {
      const names = realpathSync.native(alias).split('/').filter(Boolean);
      if (names.length > MAX_ROOT_SEGMENTS) throw new DeckError(CODE);
      let current = '/';
      for (const name of ['', ...names]) {
        if (name === '.' || name === '..' || /[\\\0]/.test(name)) throw new DeckError(CODE);
        if (name) current = join(current, name);
        const parent = anchors.at(-1);
        const target = process.platform === 'linux' && parent ? `/proc/self/fd/${parent.fd}/${name}` : current;
        const entry = lstatSync(target, { bigint: true });
        if (!entry.isDirectory()) throw new DeckError(CODE);
        const fd = openSync(target, READ_FLAGS);
        try {
          const opened = fstatSync(fd, { bigint: true });
          if (!opened.isDirectory() || !same(entry, opened)) throw new DeckError(CODE);
          anchors.push({ path: current, fd, stat: opened });
        } catch { closeSync(fd); throw new DeckError(CODE); }
      }
      const directory = new LaunchDirectory(anchors, alias);
      directory.check();
      return directory;
    } catch {
      for (const anchor of anchors.reverse()) closeSync(anchor.fd);
      throw new DeckError(CODE);
    }
  }

  check(): void {
    if (this.closed) throw new DeckError(CODE);
    try {
      if (realpathSync.native(this.alias) !== this.path) throw new DeckError(CODE);
      for (const anchor of this.anchors) {
        const current = lstatSync(anchor.path, { bigint: true });
        const opened = fstatSync(anchor.fd, { bigint: true });
        if (!current.isDirectory() || !same(current, anchor.stat) || !same(opened, anchor.stat)) throw new DeckError(CODE);
      }
    } catch { throw new DeckError(CODE); }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const anchor of this.anchors.reverse()) closeSync(anchor.fd);
  }
}
