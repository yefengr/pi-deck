import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FileEntry, SessionManager } from '@earendil-works/pi-coding-agent';
import type { TimelineRuntime } from '../worker/timeline/runtime.js';
import { CONTROL_VERSION, controlResponseFitsRelayFrame, type SessionHistoryPage, type SessionHistoryVerification } from '@pi-air/protocol/control';
import { PUBLISHED_FILE_TYPE } from '@pi-air/protocol/session';
import type { ControlContext } from './control.js';
import { checkHistoryFile, type HistoryAuthorization, type HistoryTarget } from './history-authorization.js';
import { checkHistorySnapshot, getHistorySnapshot, MAX_HISTORY_SNAPSHOT_BYTES } from './history-snapshot.js';
import { LaunchDirectory } from './project-launch-files.js';
import { AirError } from './store-types.js';
import { LIVE_STATES } from './supervisor-journal.js';
import { historyPage, projectHistory, type HistoryRequest, type HistoryProjection } from './worktree-history-page.js';

const READ_BYTES = 64 * 1024;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const MAX_SOURCE_ENTRIES = 100_000;
const stale = () => new AirError('stale');

/** 拒绝残缺行、第二个会话头和断链。SDK getBranch 按 parentId 回溯，调用前必须排除环。 */
async function readEntries(file: FileHandle, size: bigint, check: () => void,
  sdk: typeof import('@earendil-works/pi-coding-agent'), sessionId: string, cwd: string): Promise<FileEntry[]> {
  const entries: FileEntry[] = [];
  const ids = new Set<string>();
  function append(line: string) {
    if (!line.trim()) return;
    if (entries.length >= MAX_SOURCE_ENTRIES) throw new AirError('capacity');
    const entry = sdk.parseSessionEntries(line)[0];
    if (!entry || typeof entry.id !== 'string' || !entry.id || ids.has(entry.id)) throw stale();
    if (!entries.length) {
      // 归属只依据授权登记和原生头，不依赖可能已移除的工作树目录。
      if (entry.type !== 'session' || entry.id !== sessionId || entry.cwd !== cwd || typeof entry.version !== 'number' ||
          !Number.isInteger(entry.version) || entry.version < 2 || entry.version > sdk.CURRENT_SESSION_VERSION) throw stale();
    } else {
      if (entry.type === 'session' || entry.id === sessionId || (entry.parentId !== null && !ids.has(entry.parentId)) ||
          !(Date.parse(entry.timestamp) >= 0)) throw stale();
      ids.add(entry.id);
    }
    entries.push(entry);
  }
  const chunk = Buffer.allocUnsafe(READ_BYTES);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let tail: string[] = [];
  for (let position = 0n; position < size;) {
    check();
    const remaining = size - position;
    const length = remaining < BigInt(chunk.length) ? Number(remaining) : chunk.length;
    const { bytesRead } = await file.read(chunk, 0, length, position);
    if (!bytesRead) throw stale();
    check();
    position += BigInt(bytesRead);
    const lines = decoder.decode(chunk.subarray(0, bytesRead), { stream: true }).split('\n');
    tail.push(lines[0]);
    if (lines.length === 1) continue;
    // 超长单行只在结束时合并，避免每读一片都复制整条正文。
    append(tail.join(''));
    for (let index = 1; index < lines.length - 1; index++) append(lines[index]);
    tail = [lines.at(-1)!];
  }
  append(tail.join('') + decoder.decode());
  if (!entries.length) throw stale();
  return entries;
}

/** 投影必须在钉住的文件句柄关闭前完成；仅停机会话允许采用磁盘末叶。 */
export async function withHistoryBranch<T>(authorization: HistoryAuthorization, leaf: string | null | undefined,
  project: (manager: SessionManager, timeline: TimelineRuntime) => T | Promise<T>): Promise<T> {
  const { slot, expected, cwd, check } = authorization;
  check();
  if (!expected || LIVE_STATES.has(slot.state) !== (leaf !== undefined)) throw stale();
  if (expected.size > BigInt(MAX_SOURCE_BYTES)) throw new AirError('capacity');
  const path = slot.sessionPath!;
  const directory = LaunchDirectory.open(dirname(path));
  try {
    if (directory.path !== dirname(path)) throw stale();
    const [sdk, { TimelineRuntime }] = await Promise.all([
      import('@earendil-works/pi-coding-agent'), import('../worker/timeline/runtime.js'),
    ]);
    check();
    directory.check();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let projection: T;
    try {
      checkHistoryFile(expected, await file.stat({ bigint: true }));
      check();
      directory.check();
      const entries = await readEntries(file, expected.size, check, sdk, slot.session_id, cwd);
      check();
      const manager = sdk.SessionManager.inMemory(cwd, undefined, entries);
      if (leaf === null) manager.resetLeaf();
      else if (leaf !== undefined) {
        if (!manager.getEntry(leaf)) throw stale();
        manager.branch(leaf);
      }
      if (entries.some((entry) => entry.type === 'custom' && entry.customType === PUBLISHED_FILE_TYPE)) {
        // 发布文件证据仅能从已钉住的只读 fd 取得，禁止按原路径再次打开。
        manager.getSessionFile = () => `/dev/fd/${file.fd}`;
      }
      projection = await project(manager, new TimelineRuntime(sdk.parseSessionEntries));
      checkHistoryFile(expected, await file.stat({ bigint: true }));
      check();
    } finally { await file.close(); }
    check();
    directory.check();
    return projection;
  } finally { directory.close(); }
}

async function buildProjection(authorization: HistoryAuthorization, id: string, request: HistoryRequest): Promise<HistoryProjection> {
  authorization.check();
  if (!authorization.expected) return projectHistory(request, id, null, [], MAX_HISTORY_SNAPSHOT_BYTES);
  return withHistoryBranch(authorization, undefined, (manager, timeline) =>
    projectHistory(request, id, manager.getLeafId(), timeline.recover(manager), MAX_HISTORY_SNAPSHOT_BYTES));
}

async function snapshotFor(ctx: ControlContext, owner: string, request: HistoryTarget, signal?: AbortSignal) {
  const read: HistoryRequest = { ...request, type: 'read_session_history' };
  return getHistorySnapshot(ctx, owner, request, signal, (auth, id) => buildProjection(auth, id, read));
}

export async function readSessionHistory(ctx: ControlContext, owner: string, request: HistoryRequest, signal?: AbortSignal): Promise<SessionHistoryPage> {
  try {
    const { snapshot, position } = await snapshotFor(ctx, owner, request, signal);
    const page = historyPage(request, snapshot.id, snapshot.projection, position);
    checkHistorySnapshot(snapshot, true);
    return page;
  } catch (error) { throw error instanceof AirError ? error : stale(); }
}

export async function verifySessionHistory(ctx: ControlContext, owner: string,
  request: Extract<HistoryTarget, { type: 'verify_session_history' }>, signal?: AbortSignal): Promise<SessionHistoryVerification> {
  try {
    const { snapshot } = await snapshotFor(ctx, owner, request, signal);
    const { projection } = snapshot;
    if (!projection.events.length || projection.events[request.checkpoint.event_seq - 1]?.event_id !== request.checkpoint.event_id) throw stale();
    checkHistorySnapshot(snapshot);
    const result = { slot_id: request.slot_id, session_id: request.session_id, snapshot_id: snapshot.id,
      head_seq: projection.events.length, valid_for_ms: snapshot.expires - Date.now() };
    if (!controlResponseFitsRelayFrame({ control_version: CONTROL_VERSION, type: 'verify_session_history_result',
      status: 'ok', in_reply_to: request.request_id, target_channel_id: request.channel_id, result })) throw new AirError('capacity');
    checkHistorySnapshot(snapshot, true);
    return result;
  } catch (error) { throw error instanceof AirError ? error : stale(); }
}
