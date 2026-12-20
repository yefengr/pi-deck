import type { FileEntry } from '@earendil-works/pi-coding-agent';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { checkHistoryFile } from './history-authorization.js';
import { firstLine } from './session-header.js';
import { DeckError } from './store-types.js';
import type { StartPlan } from './supervisor-journal.js';

const READ_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const LF = 0x0a;
const stale = () => new DeckError('stale');
type Parse = typeof import('@earendil-works/pi-coding-agent').parseSessionEntries;

function readLength(remaining: bigint): number {
  return remaining < BigInt(READ_BYTES) ? Number(remaining) : READ_BYTES;
}

async function* readRecords(file: FileHandle, start: bigint, size: bigint, parse: Parse) {
  const chunk = Buffer.allocUnsafe(READ_BYTES);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pieces: string[] = [];
  let length = 0;
  for (let position = start; position < size;) {
    const { bytesRead } = await file.read(chunk, 0, readLength(size - position), position);
    if (!bytesRead) throw stale();
    const bytes = chunk.subarray(0, bytesRead);
    for (let offset = 0; offset < bytes.length;) {
      const newline = bytes.indexOf(LF, offset);
      const end = newline === -1 ? bytes.length : newline;
      length += end - offset;
      if (length > MAX_RECORD_BYTES) throw stale();
      pieces.push(decoder.decode(bytes.subarray(offset, end), { stream: newline === -1 }));
      if (newline === -1) break;
      yield { entry: parse(pieces.join(''))[0], end: position + BigInt(newline + 1) };
      pieces = [];
      length = 0;
      offset = newline + 1;
    }
    position += BigInt(bytesRead);
  }
  // SDK 写入的每条原生记录均以换行结束；不把崩溃后的残行交给 SDK 修补。
  if (length) throw stale();
}

async function findLastRecord(file: FileHandle, size: bigint): Promise<bigint> {
  const chunk = Buffer.allocUnsafe(READ_BYTES);
  for (let end = size; end > 0n;) {
    const length = readLength(end);
    const start = end - BigInt(length);
    const { bytesRead } = await file.read(chunk, 0, length, start);
    if (bytesRead !== length || (end === size && chunk[length - 1] !== LF)) throw stale();
    const newline = chunk.subarray(0, end === size ? length - 1 : length).lastIndexOf(LF);
    if (newline !== -1) return start + BigInt(newline + 1);
    if (size - start > BigInt(MAX_RECORD_BYTES + 1)) throw stale();
    end = start;
  }
  return 0n;
}

function isConversation(entry: FileEntry | undefined, sessionId: string): boolean {
  if (!entry || typeof entry.type !== 'string' || entry.type === 'session' || typeof entry.id !== 'string' ||
      !entry.id || entry.id === sessionId || (entry.parentId !== null && typeof entry.parentId !== 'string') ||
      typeof entry.timestamp !== 'string' || !Number.isFinite(Date.parse(entry.timestamp))) throw stale();
  if (entry.type !== 'message') return false;
  const { message } = entry;
  if (!message || typeof message.role !== 'string') throw stale();
  if (message.role !== 'user' && message.role !== 'assistant') return false;
  if (!Number.isFinite(message.timestamp) ||
      !(Array.isArray(message.content) || (message.role === 'user' && typeof message.content === 'string'))) throw stale();
  return true;
}

async function checkConversation(file: FileHandle, size: bigint, sessionId: string, cwd: string): Promise<void> {
  const { CURRENT_SESSION_VERSION, parseSessionEntries } = await import('@earendil-works/pi-coding-agent');
  const line = firstLine(file.fd, size);
  if (!line || BigInt(line.length + 1) >= size) throw stale();
  const header = parseSessionEntries(new TextDecoder('utf-8', { fatal: true }).decode(line))[0];
  if (header?.type !== 'session' || header.id !== sessionId || header.cwd !== cwd ||
      typeof header.version !== 'number' || !Number.isInteger(header.version) ||
      header.version < 2 || header.version > CURRENT_SESSION_VERSION) throw stale();
  for await (const { entry, end } of readRecords(file, BigInt(line.length + 1), size, parseSessionEntries)) {
    if (!isConversation(entry, sessionId)) continue;
    if (end === size) return;
    // 已证明非空：只核对最后一条物理记录，不读取中间时间线。
    const tail = await findLastRecord(file, size);
    for await (const last of readRecords(file, tail, size, parseSessionEntries)) {
      isConversation(last.entry, sessionId);
      return;
    }
    throw stale();
  }
  throw stale();
}

/** 只读证明原件有对话；写入 starting 前仍须同步复查同一版本。 */
export async function checkRestartFile(plan: StartPlan): Promise<() => void> {
  const { sessionPath, fileIdentity, seedFileIdentity, sessionId } = plan;
  if (!sessionPath || !fileIdentity) throw stale();
  const cwd = plan.workspace?.cwd ?? plan.project.cwd;
  try {
    const expected = lstatSync(sessionPath, { bigint: true });
    if (!expected.isFile() || `${expected.dev}:${expected.ino}` !== fileIdentity ||
        (seedFileIdentity && (String(expected.ino) !== seedFileIdentity.ino ||
          String(expected.birthtimeNs) !== seedFileIdentity.birthtimeNs)) || realpathSync.native(sessionPath) !== sessionPath) throw stale();
    const verify = () => {
      try {
        checkHistoryFile(expected, lstatSync(sessionPath, { bigint: true }));
        if (realpathSync.native(sessionPath) !== sessionPath) throw stale();
      } catch { throw stale(); }
    };
    const file = await open(sessionPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      checkHistoryFile(expected, await file.stat({ bigint: true }));
      await checkConversation(file, expected.size, sessionId, cwd);
      checkHistoryFile(expected, await file.stat({ bigint: true }));
    } finally { await file.close(); }
    verify();
    return verify;
  } catch { throw stale(); }
}
