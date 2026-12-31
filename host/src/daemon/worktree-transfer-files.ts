import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync,
  readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fsyncDirectory } from './store-files.js';
import { AirError } from './store-types.js';

export const MAX_FILE = 8 * 1024 * 1024;
export const MAX_BATCH = 32 * 1024 * 1024;
export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw new AirError('worktree_unsafe');
}

// 与 Pi 的项目指令、资源发现、包加载和 Git 自身控制文件隔离。对大小写和 Unicode 别名同样处理。
const reserved = new Set(['.git', '.gitmodules', '.gitattributes', '.gitignore', '.pi', '.agents', 'node_modules',
  'agents.md', 'agents.override.md', 'claude.md', 'package.json', '.npmrc']);
export function selectionKey(path: string): string {
  requireSafe(path && Buffer.byteLength(path) <= 1024 && !/[\p{Cc}\p{Cf}\p{Cs}\\:]/u.test(path));
  const key = path.normalize('NFKC').toLowerCase();
  requireSafe(key.split('/').length === path.split('/').length && key.split('/').every(part => part &&
    !/[. ]$/.test(part) && !reserved.has(part) && !part.startsWith('.pi-air-transfer-')));
  return key;
}

export type Image = { bytes: Buffer; mode: number; hash: string; identity: string };
const identity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });

// 受信入口也可能通过链接或项目配置指向看似普通的文件。只检查启动资源，不扫描业务目录。
export function checkTrust(root: string, files: string[]) {
  const fold = (path: string) => path.normalize('NFKC').toLowerCase();
  const selected = files.map(fold);
  const exclude = (path: string) => {
    const key = fold(path);
    requireSafe(!selected.some(item => item === key || item.startsWith(`${key}/`)));
  };
  const checkLink = (path: string) => {
    if (!stat(path)?.isSymbolicLink()) return;
    exclude(resolve(dirname(path), readlinkSync(path)));
    exclude(realpathSync.native(path));
  };
  for (const name of ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD', '.agents', '.agents/skills']) {
    checkLink(join(root, name));
  }
  const pi = join(root, '.pi');
  if (!stat(pi)) return;
  requireSafe(stat(pi)?.isDirectory());
  for (const name of ['worktree', 'worktree/setup.sh', 'SYSTEM.md', 'APPEND_SYSTEM.md', 'skills', 'extensions']) {
    checkLink(join(pi, name));
  }
  const extensions = join(pi, 'extensions');
  if (stat(extensions)?.isDirectory()) {
    const entries = readdirSync(extensions);
    requireSafe(entries.length <= 1024);
    for (const name of entries) {
      const entry = join(extensions, name);
      checkLink(entry);
      if (stat(entry)?.isDirectory()) for (const index of ['index.ts', 'index.js']) checkLink(join(entry, index));
    }
  }
  const settings = image(join(pi, 'settings.json'));
  if (!settings) return;
  const config = JSON.parse(settings.bytes.toString('utf8'));
  for (const entry of [...config.extensions ?? [], ...config.packages ?? [], ...config.skills ?? []]) {
    const value = typeof entry === 'string' ? entry : entry.source;
    if (typeof value !== 'string' || /^(npm:|git:|https?:)/.test(value)) continue;
    const resource = resolve(pi, value);
    exclude(resource);
    if (stat(resource)) exclude(realpathSync.native(resource));
  }
}

export function directoryId(path: string): string {
  const entry = stat(path);
  requireSafe(entry && entry.isDirectory() && realpathSync.native(path) === path);
  return identity(entry);
}

// path 是经过 selectionKey 校验的仓库相对路径。中间目录不得跨过链接、嵌套仓库或替换后的父目录。
export class FileSite {
  readonly path: string;
  private readonly parents = new Map<string, string>();
  constructor(readonly root: string, readonly relative: string) {
    this.path = join(root, relative);
    this.check();
  }

  check(create = false) {
    let dir = this.root;
    this.pin(dir);
    for (const part of this.relative.split('/').slice(0, -1)) {
      dir = join(dir, part);
      if (!stat(dir)) {
        requireSafe(!this.parents.has(dir));
        if (!create) return;
        mkdirSync(dir, { mode: 0o755 });
        fsyncDirectory(dirname(dir));
      }
      this.pin(dir);
      requireSafe(!stat(join(dir, '.git')));
    }
  }

  private pin(dir: string) {
    const id = directoryId(dir);
    requireSafe(!this.parents.has(dir) || this.parents.get(dir) === id);
    this.parents.set(dir, id);
  }

  read() { this.check(); return image(this.path); }

  exists() {
    this.check();
    const entry = stat(this.path);
    requireSafe(entry?.isFile() && entry.nlink === 1n && !(Number(entry.mode) & 0o7000) && realpathSync.native(this.path) === this.path);
  }
}

export function image(path: string, links = 1): Image | undefined {
  const entry = stat(path);
  if (!entry) return;
  requireSafe(entry.isFile() && entry.nlink === BigInt(links) && entry.size <= MAX_FILE && !(Number(entry.mode) & 0o7000) &&
    realpathSync.native(path) === path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const check = () => {
      const current = fstatSync(fd, { bigint: true });
      requireSafe(identity(current) === identity(entry) && current.ctimeNs === entry.ctimeNs && current.size === entry.size);
    };
    check();
    const bytes = Buffer.alloc(Number(entry.size));
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      requireSafe(n > 0);
      offset += n;
    }
    check();
    const live = stat(path);
    requireSafe(live && live.ctimeNs === entry.ctimeNs && identity(live) === identity(entry));
    return { bytes, mode: Number(entry.mode) & 0o777, identity: identity(entry), hash: digest(bytes) };
  } finally { closeSync(fd); }
}

export function verify(actual: Image | undefined, expected: Image | undefined, sameInode = true) {
  if (!expected) return requireSafe(!actual);
  requireSafe(actual && (!sameInode || actual.identity === expected.identity) && actual.mode === expected.mode &&
    actual.bytes.equals(expected.bytes));
}

// 活路径只允许移入刚创建的私有空目录或 link 到空位；绝不以 rename 覆盖活路径，也不 unlink 活路径。
export class Replacement {
  readonly name = `.pi-air-transfer-${randomUUID()}`;
  private readonly stage: string;
  private readonly old: string;
  private stageId?: string;
  private installed?: Image;
  private captured = false;

  constructor(readonly site: FileSite, private readonly before: Image | undefined, private readonly after?: Image) {
    this.stage = join(dirname(site.path), this.name);
    this.old = join(this.stage, 'old');
  }

  private guard() {
    this.site.check();
    requireSafe(this.stageId === directoryId(this.stage));
  }

  private sync() {
    fsyncDirectory(this.stage);
    fsyncDirectory(dirname(this.stage));
  }

  apply() {
    this.site.check(true);
    mkdirSync(this.stage, { mode: 0o700 });
    this.stageId = directoryId(this.stage);
    const next = join(this.stage, 'next');
    if (this.after) {
      const fd = openSync(next, 'wx', 0o600);
      try {
        writeFileSync(fd, this.after.bytes);
        fchmodSync(fd, this.after.mode);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      this.installed = image(next);
      verify(this.installed, this.after, false);
    }
    this.sync();
    verify(this.site.read(), this.before);
    if (this.before) {
      this.capture(this.old, this.before);
      this.captured = true;
    }
    if (this.installed) this.place(next, this.installed);
    this.sync();
    this.verify();
  }

  private capture(to: string, expected: Image) {
    this.guard();
    requireSafe(!stat(to));
    renameSync(this.site.path, to);
    try {
      this.guard();
      verify(image(to), expected);
    } catch (error) {
      // 可能捕获了并发替换的文件。只在原位置仍为空时把实际捕获物挂回；保留现场供核对。
      this.guard();
      if (stat(to)?.isFile()) linkSync(to, this.site.path);
      throw error;
    }
  }

  private place(from: string, expected: Image) {
    this.guard();
    verify(image(from), expected);
    linkSync(from, this.site.path);
    this.guard();
    verify(image(this.site.path, 2), expected);
    verify(image(from, 2), expected);
    unlinkSync(from);
  }

  verify() {
    this.guard();
    verify(this.site.read(), this.installed);
    if (this.captured) verify(image(this.old), this.before);
  }

  // 仅在仍能辨认自己安装的基线时挪走它。任何不确定状态交给本机用户按清单核对。
  restore() {
    if (!this.captured || !this.before) return;
    this.guard();
    verify(image(this.old), this.before);
    const live = this.site.read();
    if (live) {
      requireSafe(this.installed);
      verify(live, this.installed);
      this.capture(join(this.stage, 'baseline'), this.installed);
    }
    this.place(this.old, this.before);
    this.captured = false;
    this.sync();
    verify(this.site.read(), this.before);
  }

  release() {
    this.verify();
    if (this.captured) unlinkSync(this.old);
    rmdirSync(this.stage);
    fsyncDirectory(dirname(this.stage));
  }
}
