// 会话路径与 inode 身份的唯一化工具。
// 监督器只持有 canonical 绝对路径和 dev:ino 身份；任何不合法类型或悬空符号链接
// 都按调用方给定的保守错误码 fail closed，不回显路径。

import { constants, lstatSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { firstLineAsync, parseSessionCreatedAt } from './session-header.js';
import { DeckError, type Project, type Slot } from './store.js';

export type DirectoryIdentity = {
  /** realpath 解析后的目录绝对路径。 */
  path: string;
  /** 稳定目录 inode 的设备号，十进制字符串。 */
  dev: string;
  /** 稳定目录 inode 编号，十进制字符串。 */
  ino: string;
};

export type SessionFile = {
  /** 规范化后的会话文件绝对路径（已校验位于控制子树内）。 */
  path: string;
  /** 文件已存在时的 dev:ino；新建且尚未落盘时缺省。 */
  identity?: string;
};

const MAX_PATH_CHARS = 4096;
const MAX_MISSING_SEGMENTS = 64;

function identityOf(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
}

/** 只读探测 lstat，ENOENT 返回 null，其余错误统一码。 */
function lstatOrNull(target: string, code: string): BigIntStats | null {
  try {
    return lstatSync(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new DeckError(code);
  }
}

function statOrNull(target: string, code: string): BigIntStats | null {
  try {
    return statSync(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new DeckError(code);
  }
}

function readDirectoryStat(dir: string, code: string): { path: string; stat: BigIntStats } {
  let path: string;
  try {
    path = realpathSync.native(dir);
  } catch {
    throw new DeckError(code);
  }
  const stat = lstatOrNull(path, code);
  if (!stat || !stat.isDirectory()) throw new DeckError(code);
  return { path, stat };
}

/** 目录身份按实际路径与 inode 比较，与 Worker 的 cwd 一致。 */
export function readDirectoryIdentity(dir: string, code: string): DirectoryIdentity {
  const { path, stat } = readDirectoryStat(dir, code);
  return { path, dev: String(stat.dev), ino: String(stat.ino) };
}

/** 仅用于列表创建时间的元数据预检，不代替租约所需的查卷。 */
export function isRegisteredProjectDirectory(project: Project): boolean {
  try {
    const { path, stat } = readDirectoryStat(project.cwd, 'project_unavailable');
    return path === project.cwd && String(stat.dev) === project.dev && String(stat.ino) === project.ino &&
      (project.persistentIdentity === undefined || String(stat.birthtimeNs) === project.persistentIdentity.birthtimeNs);
  } catch {
    return false;
  }
}

/**
 * 把尚不存在的路径尾部补到最近一个已存在的祖先上；已存在的祖先用 realpath 规范化。
 * 适用于 sessions 目录本身或会话文件父目录尚未创建的场景。
 */
export function canonicalizeDirectory(candidate: string, code: string): string {
  if (!isAbsolute(candidate)) throw new DeckError(code);
  const missing: string[] = [];
  let current = resolve(candidate);
  for (;;) {
    const stat = statOrNull(current, code);
    if (stat) {
      if (!stat.isDirectory()) throw new DeckError(code);
      let real: string;
      try {
        real = realpathSync(current);
      } catch {
        throw new DeckError(code);
      }
      const realStat = lstatOrNull(real, code);
      if (!realStat || !realStat.isDirectory()) throw new DeckError(code);
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    }
    const parent = dirname(current);
    if (parent === current) throw new DeckError(code);
    const segment = basename(current);
    if (segment === '' || segment === '.' || segment === '..') throw new DeckError(code);
    missing.push(segment);
    if (missing.length > MAX_MISSING_SEGMENTS) throw new DeckError(code);
    current = parent;
  }
}

function assertInside(root: string, candidate: string, code: string): void {
  const rel = relative(root, candidate);
  if (rel === '' || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new DeckError(code);
  }
}

function canonicalSessionStat(candidate: string, sessionsRoot: string, code: string): { path: string; stat: BigIntStats } | undefined {
  if (!isAbsolute(candidate) || candidate.length > MAX_PATH_CHARS) throw new DeckError(code);
  const stat = lstatOrNull(candidate, code);
  if (!stat) return undefined;
  if (!stat.isFile()) throw new DeckError(code);
  let path: string;
  try {
    path = realpathSync(candidate);
  } catch {
    throw new DeckError(code);
  }
  const canonicalStat = lstatOrNull(path, code);
  if (!canonicalStat || !canonicalStat.isFile()) throw new DeckError(code);
  assertInside(sessionsRoot, path, code);
  return { path, stat: canonicalStat };
}

/**
 * 校验并规范化 Worker 计划中的会话文件：
 * - 已存在文件必须是普通文件（拒绝符号链接），返回其 inode 身份；
 * - 不存在时按 realpath(最近存在祖先)+缺失尾部 canonical 化，identity 缺省；
 * - 结果必须位于控制子树内，否则拒绝。
 */
export function canonicalizeSessionFile(
  candidate: string,
  sessionsRoot: string,
  code: string,
): SessionFile {
  const file = canonicalSessionStat(candidate, sessionsRoot, code);
  if (file) return { path: file.path, identity: identityOf(file.stat) };
  const base = basename(candidate);
  if (base === '' || base === '.' || base === '..' || base.length > MAX_PATH_CHARS) {
    throw new DeckError(code);
  }
  const parent = canonicalizeDirectory(dirname(candidate), code);
  const canonical = join(parent, base);
  assertInside(sessionsRoot, canonical, code);
  return { path: canonical };
}

export type SlotCreationTime = { milliseconds: number; isCurrent: () => boolean };

/** 仅读已登记原件的首行；未落盘只接受当前新建租约提供的原生头时间。 */
export async function readSessionCreatedAt(slot: Slot, sessionsRoot: string, pending: number | undefined,
  canRead: () => boolean): Promise<SlotCreationTime | undefined> {
  const { sessionPath, fileIdentity, persistentFileIdentity } = slot;
  if (!sessionPath || !canRead()) return undefined;
  try {
    assertInside(sessionsRoot, sessionPath, 'stale');
    if (fileIdentity === undefined) {
      if (pending === undefined || persistentFileIdentity !== undefined) return undefined;
      const isCurrent = () => {
        try {
          const file = canonicalizeSessionFile(sessionPath, sessionsRoot, 'stale');
          return file.path === sessionPath && file.identity === undefined;
        } catch { return false; }
      };
      return isCurrent() ? { milliseconds: pending, isCurrent } : undefined;
    }
    const file = canonicalSessionStat(sessionPath, sessionsRoot, 'stale');
    if (!file || file.path !== sessionPath || identityOf(file.stat) !== fileIdentity) return undefined;
    const { ino, birthtimeNs } = file.stat;
    if (persistentFileIdentity !== undefined &&
        (String(ino) !== persistentFileIdentity.ino || String(birthtimeNs) !== persistentFileIdentity.birthtimeNs)) return undefined;
    const matches = (stat: BigIntStats) => stat.isFile() && identityOf(stat) === fileIdentity && stat.birthtimeNs === birthtimeNs;
    const isCurrent = () => {
      try {
        const current = canonicalSessionStat(sessionPath, sessionsRoot, 'stale');
        return current?.path === sessionPath && matches(current.stat);
      } catch { return false; }
    };
    const handle = await open(sessionPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!canRead() || !matches(opened) || !isCurrent()) return undefined;
      const line = await firstLineAsync(handle, opened.size, canRead);
      if (!line || !canRead() || !isCurrent()) return undefined;
      const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
      if (header?.type !== 'session' || header.id !== slot.session_id) return undefined;
      const milliseconds = parseSessionCreatedAt(header.timestamp);
      return milliseconds === undefined ? undefined : { milliseconds, isCurrent };
    } finally { await handle.close(); }
  } catch { return undefined; }
}

/** 读取已存在会话文件的 dev:ino；不存在返回 undefined，类型不合法则 fail closed。 */
export function fileIdentityOf(target: string, code: string): string | undefined {
  const stat = lstatOrNull(target, code);
  if (!stat) return undefined;
  if (stat.isSymbolicLink() || !stat.isFile()) throw new DeckError(code);
  return identityOf(stat);
}
