import type { FileEntry } from '@earendil-works/pi-coding-agent';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { displaySessionName } from '../worker/session-name.js';
import type { SlotNameReadPlan } from './supervisor-journal.js';

const CHUNK_BYTES = 64 * 1024;
const MAX_METADATA_LINE_BYTES = 64 * 1024;
const FILE_SCAN_TIMEOUT_MS = 1_500;
const SESSION_INFO = Buffer.from('"session_info"');
const NATIVE_SESSION_INFO_PREFIX = Buffer.from('{"type":"session_info",');

function matchesFile(stat: BigIntStats, plan: SlotNameReadPlan): boolean {
  return stat.isFile() && `${stat.dev}:${stat.ino}` === plan.fileIdentity && stat.birthtimeNs === plan.fileBirthtimeNs;
}

async function matchesDirectory(plan: SlotNameReadPlan): Promise<boolean> {
  const current = await lstat(plan.cwd, { bigint: true });
  return current.isDirectory() && current.dev === plan.directory.dev && current.ino === plan.directory.ino &&
    current.birthtimeNs === plan.directory.birthtimeNs && await realpath(plan.cwd) === plan.cwd;
}

/** 大正文行只保留有界前缀；行尾可以跨块，也可能正好遇到文件末尾。 */
async function* readLines(file: FileHandle, size: bigint, canRead: () => boolean) {
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  const line = Buffer.allocUnsafe(MAX_METADATA_LINE_BYTES);
  let length = 0;
  let oversized = false;
  for (let remaining = size; remaining > 0n;) {
    if (!canRead()) return;
    const limit = remaining < BigInt(chunk.length) ? Number(remaining) : chunk.length;
    const { bytesRead } = await file.read(chunk, 0, limit, null);
    if (bytesRead === 0) throw new Error('incomplete native read');
    if (!canRead()) return;
    remaining -= BigInt(bytesRead);
    const filled = chunk.subarray(0, bytesRead);
    for (let start = 0; start < bytesRead;) {
      const newline = filled.indexOf(0x0a, start);
      const end = newline === -1 ? bytesRead : newline;
      const keep = Math.min(end - start, line.length - length);
      if (keep > 0) filled.copy(line, length, start, start + keep);
      length += keep;
      oversized ||= keep < end - start;
      if (newline !== -1) {
        yield { bytes: line.subarray(0, length), oversized };
        length = 0;
        oversized = false;
      }
      start = end + 1;
    }
  }
  if (length > 0) yield { bytes: line.subarray(0, length), oversized };
}

async function readNameEntries(file: FileHandle, size: bigint, plan: SlotNameReadPlan, canRead: () => boolean,
  parse: (text: string) => FileEntry[]): Promise<FileEntry[] | undefined> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let header: Extract<FileEntry, { type: 'session' }> | undefined;
  let latest: Extract<FileEntry, { type: 'session_info' }> | undefined;
  for await (const { bytes, oversized } of readLines(file, size, canRead)) {
    if (!header) {
      if (oversized) return;
      const entry = parse(decoder.decode(bytes))[0];
      if (entry?.type !== 'session' || entry.id !== plan.sessionId || typeof entry.cwd !== 'string' ||
          !isAbsolute(entry.cwd) || await realpath(entry.cwd) !== plan.cwd) return;
      header = entry;
      continue;
    }
    if (oversized) {
      // SDK 原生记录先写 type；遇到无法有界解析的名称记录，不能把旧名称当作最新值。
      if (bytes.subarray(0, NATIVE_SESSION_INFO_PREFIX.length).equals(NATIVE_SESSION_INFO_PREFIX)) latest = undefined;
      continue;
    }
    if (!bytes.includes(SESSION_INFO)) continue;
    try {
      const entry = parse(decoder.decode(bytes))[0];
      if (entry?.type === 'session_info') latest = entry;
    } catch { /* 非 UTF-8 行不是可解析的名称记录。 */ }
  }
  return header && canRead() ? (latest ? [header, latest] : [header]) : undefined;
}

export async function readSlotSessionName(plan: SlotNameReadPlan, authorized: () => boolean, pageDeadline: number): Promise<string | undefined> {
  const deadline = Math.min(pageDeadline, performance.now() + FILE_SCAN_TIMEOUT_MS);
  const canRead = () => performance.now() < deadline && authorized();
  if (!canRead()) return;
  try {
    const { parseSessionEntries, SessionManager } = await import('@earendil-works/pi-coding-agent');
    if (!canRead() || !await matchesDirectory(plan) || !canRead() || await realpath(plan.path) !== plan.path || !canRead()) return;
    const file = await open(plan.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!canRead()) return;
      const opened = await file.stat({ bigint: true });
      if (!matchesFile(opened, plan)) return;
      const entries = await readNameEntries(file, opened.size, plan, canRead, parseSessionEntries);
      if (!entries || !await matchesDirectory(plan) || await realpath(plan.path) !== plan.path) return;
      const current = await lstat(plan.path, { bigint: true });
      if (!matchesFile(current, plan) || current.size !== opened.size || current.mtimeNs !== opened.mtimeNs ||
          current.ctimeNs !== opened.ctimeNs || !canRead()) return;
      // SDK 处理最新原生 session_info（包括清名）；inMemory 不会把迁移写回原件。
      return displaySessionName(SessionManager.inMemory(plan.cwd, undefined, entries).getSessionName());
    } finally { await file.close(); }
  } catch { return undefined; }
}
