// 会话路径与 inode 身份的唯一化工具。
// 监督器只持有 canonical 绝对路径和 dev:ino 身份；任何不合法类型或悬空符号链接
// 都按调用方给定的保守错误码 fail closed，不回显路径。

import { lstatSync, realpathSync, statSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { DeckError } from './store.js';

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

/**
 * 目录身份：用文件系统实际路径大小写与 inode 校验目录，保持与 Worker 的 cwd 一致。
 * 符号链接目录允许，但比较的是解析后的真实路径与 inode。
 */
export function readDirectoryIdentity(dir: string, code: string): DirectoryIdentity {
  let canonical: string;
  try {
    canonical = realpathSync.native(dir);
  } catch {
    throw new DeckError(code);
  }
  const stat = lstatOrNull(canonical, code);
  if (!stat || !stat.isDirectory()) throw new DeckError(code);
  return { path: canonical, dev: String(stat.dev), ino: String(stat.ino) };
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
  if (!isAbsolute(candidate) || candidate.length > MAX_PATH_CHARS) {
    throw new DeckError(code);
  }
  const stat = lstatOrNull(candidate, code);
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile()) throw new DeckError(code);
    let canonical: string;
    try {
      canonical = realpathSync(candidate);
    } catch {
      throw new DeckError(code);
    }
    const canonicalStat = lstatOrNull(canonical, code);
    if (!canonicalStat || !canonicalStat.isFile()) throw new DeckError(code);
    assertInside(sessionsRoot, canonical, code);
    return { path: canonical, identity: identityOf(canonicalStat) };
  }
  const base = basename(candidate);
  if (base === '' || base === '.' || base === '..' || base.length > MAX_PATH_CHARS) {
    throw new DeckError(code);
  }
  const parent = canonicalizeDirectory(dirname(candidate), code);
  const canonical = join(parent, base);
  assertInside(sessionsRoot, canonical, code);
  return { path: canonical };
}

/** 读取已存在会话文件的 dev:ino；不存在返回 undefined，类型不合法则 fail closed。 */
export function fileIdentityOf(target: string, code: string): string | undefined {
  const stat = lstatOrNull(target, code);
  if (!stat) return undefined;
  if (stat.isSymbolicLink() || !stat.isFile()) throw new DeckError(code);
  return identityOf(stat);
}
