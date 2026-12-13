import { createHash, type Hash } from 'node:crypto';
import { constants, lstatSync, type BigIntStats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { FileEntry } from '@earendil-works/pi-coding-agent';
import type { SessionHistoryPage } from '@pi-deck/protocol/control';
import { PUBLISHED_FILE_TYPE } from '@pi-deck/protocol/session';
import type { ControlContext } from './control.js';
import { PersistentIdentities, samePersistentIdentity } from './filesystem-identity.js';
import { LaunchDirectory } from './project-launch-files.js';
import { DeckError, type Slot } from './store-types.js';
import { LIVE_STATES, SlotJournal } from './supervisor-journal.js';
import { canonicalizeSessionFile } from './supervisor-paths.js';
import { historyPage, type HistoryRequest } from './worktree-history-page.js';

const READ_BYTES = 64 * 1024;
const stale = () => new DeckError('stale');

function authorizedSlot(ctx: ControlContext, owner: string, request: HistoryRequest): Slot {
  if (!ctx.accepting()) throw new DeckError('shutting_down');
  const { owners, slots } = ctx.store.state;
  if (!owners.some((entry) => entry.publicKey === owner)) throw new DeckError('unauthorized');
  const slot = slots.find((entry) => entry.slot_id === request.slot_id);
  if (!slot || slot.workspace?.kind !== 'worktree') throw new DeckError('not_found');
  if (slot.session_id !== request.session_id) throw stale();
  if (LIVE_STATES.has(slot.state)) throw new DeckError('slot_active');
  if (slot.state === 'unknown' || slot.workspaceLease) throw new DeckError('slot_unknown');
  if (ctx.unavailableProjects.has(slot.project_id)) throw new DeckError('project_unavailable');
  for (const other of slots) {
    if (other.slot_id === slot.slot_id) continue;
    if (other.session_id === slot.session_id && (other.state === 'unknown' || LIVE_STATES.has(other.state))) {
      throw new DeckError(other.state === 'unknown' ? 'slot_unknown' : 'slot_active');
    }
    const lease = other.workspaceLease;
    if (lease && lease.action !== 'remove' && lease.sessionId === slot.session_id) throw new DeckError('request_conflict');
  }
  return slot;
}

function originalFile(ctx: ControlContext, slot: Slot, path: string): BigIntStats | undefined {
  const { sessionsRoot } = ctx.supervisor;
  const file = canonicalizeSessionFile(path, sessionsRoot, 'stale');
  if (file.path !== path) throw stale();
  new SlotJournal(ctx.store, sessionsRoot).assertPathAvailable(path, file.identity, slot.slot_id);
  if (file.identity === undefined) {
    // Pi 尚未写入首条消息时只登记计划路径；原件曾落盘再消失则不能伪装成空会话。
    if (slot.fileIdentity || slot.persistentFileIdentity) throw stale();
    return undefined;
  }
  if (slot.persistentFileIdentity) {
    const identity = new PersistentIdentities().read(path, file.identity, 'file', 'stale');
    if (!samePersistentIdentity(identity, slot.persistentFileIdentity)) throw stale();
  } else if (slot.fileIdentity !== file.identity) throw stale();
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || `${stat.dev}:${stat.ino}` !== file.identity ||
      (slot.persistentFileIdentity && String(stat.birthtimeNs) !== slot.persistentFileIdentity.birthtimeNs)) throw stale();
  return stat;
}

function checkSnapshot(expected: BigIntStats, current: BigIntStats | undefined): void {
  if (!current?.isFile() || current.dev !== expected.dev || current.ino !== expected.ino || current.birthtimeNs !== expected.birthtimeNs ||
      current.size !== expected.size || current.mtimeNs !== expected.mtimeNs || current.ctimeNs !== expected.ctimeNs) throw stale();
}

/** 拒绝残缺行、第二个会话头和断链。SDK getBranch 按 parentId 回溯，调用前必须排除环。 */
async function readEntries(file: FileHandle, size: bigint, snapshot: Hash, check: () => void,
  sdk: typeof import('@earendil-works/pi-coding-agent'), sessionId: string, cwd: string): Promise<FileEntry[]> {
  const entries: FileEntry[] = [];
  const ids = new Set<string>();
  function append(line: string) {
    if (!line.trim()) return;
    const entry = sdk.parseSessionEntries(line)[0];
    if (!entry || typeof entry.id !== 'string' || !entry.id || ids.has(entry.id)) throw stale();
    if (!entries.length) {
      // 只比对原生头与受管记录，不解析可能已被删除或同名重建的工作目录。
      // 没有稳定条目 ID 的旧格式会在每次内存迁移时重新分配 ID，不能作为分页快照。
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
  let tail = '';
  for (let position = 0n; position < size;) {
    check();
    const remaining = size - position;
    const length = remaining < BigInt(chunk.length) ? Number(remaining) : chunk.length;
    const { bytesRead } = await file.read(chunk, 0, length, position);
    if (!bytesRead) throw stale();
    check();
    position += BigInt(bytesRead);
    const bytes = chunk.subarray(0, bytesRead);
    snapshot.update(bytes);
    const lines = decoder.decode(bytes, { stream: true }).split('\n');
    lines[0] = tail + lines[0];
    tail = lines.pop()!;
    for (const line of lines) append(line);
  }
  append(tail + decoder.decode());
  if (!entries.length) throw stale();
  return entries;
}

async function readPage(ctx: ControlContext, owner: string, request: HistoryRequest): Promise<SessionHistoryPage> {
  const slot = authorizedSlot(ctx, owner, request);
  const { sessionPath: path, workspace } = slot;
  if (!path || !workspace) throw new DeckError('slot_unknown');
  const { aclRevision } = ctx.store.state;
  const project = ctx.supervisor.checkProject(slot.project_id);
  const check = () => {
    const current = authorizedSlot(ctx, owner, request);
    if (ctx.store.state.aclRevision !== aclRevision) throw new DeckError('unauthorized');
    if (!isDeepStrictEqual(current, slot)) throw stale();
  };
  const expected = originalFile(ctx, slot, path);
  if (!expected) return historyPage(request, '', null, []);
  const directory = LaunchDirectory.open(dirname(path));
  try {
    if (directory.path !== dirname(path)) throw stale();
    const [sdk, { TimelineRuntime }] = await Promise.all([
      import('@earendil-works/pi-coding-agent'), import('../worker/timeline/runtime.js'),
    ]);
    check();
    directory.check();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let page: SessionHistoryPage;
    try {
      checkSnapshot(expected, await file.stat({ bigint: true }));
      directory.check();
      const snapshot = createHash('sha256').update(JSON.stringify([owner, aclRevision, project, slot,
        String(expected.dev), String(expected.ino), String(expected.birthtimeNs), String(expected.ctimeNs), String(expected.mtimeNs)]));
      const entries = await readEntries(file, expected.size, snapshot, check, sdk, slot.session_id, workspace.cwd);
      check();
      const manager = sdk.SessionManager.inMemory(workspace.cwd, undefined, entries);
      if (entries.some((entry) => entry.type === 'custom' && entry.customType === PUBLISHED_FILE_TYPE)) {
        // collectPublications 需要再次核对落盘证据。只向它暴露已钉住的只读 fd，禁止按原路径二次打开。
        // 上面的定位读取不改变 fd 偏移，Darwin /dev/fd 的共享游标仍在文件开头。
        manager.getSessionFile = () => `/dev/fd/${file.fd}`;
      }
      const events = new TimelineRuntime().recover(manager);
      page = historyPage(request, snapshot.digest('hex'), manager.getLeafId(), events);
      checkSnapshot(expected, await file.stat({ bigint: true }));
    } finally { await file.close(); }
    check();
    if (!isDeepStrictEqual(project, ctx.supervisor.checkProject(slot.project_id))) throw new DeckError('project_unavailable');
    directory.check();
    checkSnapshot(expected, originalFile(ctx, slot, path));
    return page;
  } finally { directory.close(); }
}

export async function readSessionHistory(ctx: ControlContext, owner: string, request: HistoryRequest): Promise<SessionHistoryPage> {
  try { return await readPage(ctx, owner, request); }
  catch (error) { throw error instanceof DeckError ? error : stale(); }
}
