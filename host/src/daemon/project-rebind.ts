import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { PersistentIdentities, samePersistentIdentity } from './filesystem-identity.js';
import { readPrivateFile, writePrivateFileAtomic } from './store-files.js';
import { STATE_FILE, STATE_MAX_BYTES } from './store-types.js';
import { DeckError, type Slot, type Store } from './store.js';
import { LIVE_STATES } from './supervisor-journal.js';
import { canonicalizeDirectory, canonicalizeSessionFile, readDirectoryIdentity } from './supervisor-paths.js';

const RUNTIME_IDENTITY = /^(?:0|[1-9][0-9]{0,39}):(0|[1-9][0-9]{0,39})$/;
const MAX_HEADER_BYTES = 64 * 1024;
const HEADER_READ_CHUNK_BYTES = 4096;

type SkipReason = 'slot_unknown' | 'missing_session_path' | 'invalid_file_identity' | 'invalid_session_path' |
  'missing_session_file' | 'file_inode_mismatch' | 'invalid_session_header' | 'file_changed' |
  'file_identity_unavailable' | 'persistent_file_identity_mismatch';
type SlotProof = { fileIdentity: string; persistentFileIdentity: NonNullable<Slot['persistentFileIdentity']> };
type RebindSummary = {
  project_id: string;
  dry_run: boolean;
  project_changed: boolean;
  slot_changes: number;
  skipped_count: number;
  skipped: Array<{ slot_id: string; reason: SkipReason }>;
  backup?: string;
};

function sessionsDirectory(agentDir: string): string | undefined {
  try {
    const agent = canonicalizeDirectory(agentDir, 'invalid_session_path');
    const sessions = join(agent, 'sessions');
    // sessions 可以尚未建立，但不能是通向另一棵树的链接。
    if (canonicalizeDirectory(sessions, 'invalid_session_path') === sessions) return sessions;
  } catch { /* 只让依赖该目录的槽位跳过。 */ }
  return undefined;
}

function firstLine(fd: number, size: bigint): Buffer | undefined {
  const length = size > BigInt(MAX_HEADER_BYTES) ? MAX_HEADER_BYTES : Number(size);
  const buffer = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    const count = readSync(fd, buffer, offset, Math.min(HEADER_READ_CHUNK_BYTES, length - offset), offset);
    if (!count) return undefined;
    const newline = buffer.subarray(offset, offset + count).indexOf(0x0a);
    if (newline !== -1) return buffer.subarray(0, offset + newline);
    offset += count;
  }
  // 只有确实到达文件末尾才接受没有换行的完整 JSON。
  return size === BigInt(length) ? buffer : undefined;
}

function provesHeader(fd: number, opened: BigIntStats, sessionId: string, cwd: string): boolean {
  try {
    const line = firstLine(fd, opened.size);
    if (!line) return false;
    const header: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
    if (!header || typeof header !== 'object' || Array.isArray(header)) return false;
    const { type, id, cwd: headerCwd } = header as Record<string, unknown>;
    return type === 'session' && id === sessionId && typeof headerCwd === 'string' && isAbsolute(headerCwd) &&
      realpathSync.native(headerCwd) === cwd;
  } catch { return false; }
}

function unchangedFile(opened: BigIntStats, current: BigIntStats): boolean {
  return current.isFile() && current.dev === opened.dev && current.ino === opened.ino &&
    current.birthtimeNs === opened.birthtimeNs && current.size === opened.size &&
    current.mtimeNs === opened.mtimeNs && current.ctimeNs === opened.ctimeNs;
}

function proveSlot(slot: Slot, sessionsRoot: string | undefined, cwd: string, identities: PersistentIdentities): SlotProof | SkipReason {
  if (slot.state === 'unknown') return 'slot_unknown';
  if (!slot.sessionPath) return 'missing_session_path';
  const oldInode = RUNTIME_IDENTITY.exec(slot.fileIdentity ?? '')?.[1];
  if (oldInode === undefined) return 'invalid_file_identity';
  if (!sessionsRoot) return 'invalid_session_path';

  let file;
  try { file = canonicalizeSessionFile(slot.sessionPath, sessionsRoot, 'invalid_session_path'); }
  catch { return 'invalid_session_path'; }
  if (file.path !== slot.sessionPath) return 'invalid_session_path';
  if (!file.identity) return 'missing_session_file';
  if (RUNTIME_IDENTITY.exec(file.identity)?.[1] !== oldInode) return 'file_inode_mismatch';

  let fd: number | undefined;
  try {
    fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || `${opened.dev}:${opened.ino}` !== file.identity) return 'file_changed';
    if (!provesHeader(fd, opened, slot.session_id, cwd)) return 'invalid_session_header';

    let persistentFileIdentity;
    try { persistentFileIdentity = identities.read(file.path, file.identity, 'file', 'file_identity_unavailable'); }
    catch { return 'file_identity_unavailable'; }
    if (!persistentFileIdentity) return 'file_identity_unavailable';
    const after = canonicalizeSessionFile(file.path, sessionsRoot, 'file_changed');
    if (after.path !== file.path || after.identity !== file.identity ||
        persistentFileIdentity.ino !== String(opened.ino) || persistentFileIdentity.birthtimeNs !== String(opened.birthtimeNs) ||
        !unchangedFile(opened, lstatSync(file.path, { bigint: true }))) return 'file_changed';
    if (slot.persistentFileIdentity && !samePersistentIdentity(slot.persistentFileIdentity, persistentFileIdentity)) {
      return 'persistent_file_identity_mismatch';
    }
    return { fileIdentity: file.identity, persistentFileIdentity };
  } catch { return 'file_changed'; }
  finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* 关闭只读描述符的错误不掩盖本槽位的结果。 */ }
    }
  }
}

function backupState(store: Store): string {
  const bytes = readPrivateFile(store.root, STATE_FILE, STATE_MAX_BYTES, 'state_missing', 'state_corrupt', 'state_too_large');
  const name = `state.rebind-${randomUUID()}.json`;
  // 保留精确旧字节，避免重新序列化改变旧版可读性；备份独立于后续 state.json 原子替换。
  writePrivateFileAtomic(store.root, name, bytes);
  return name;
}

/** 仅供持有离线 Store 锁的本机 CLI 调用；只校验会话首行，不写入会话文件。 */
export function rebindProject(
  store: Store, agentDir: string, projectId: string, apply: boolean, identities = new PersistentIdentities(),
): RebindSummary {
  const project = store.state.projects.find((candidate) => candidate.project_id === projectId);
  if (!project) throw new DeckError('not_found');
  const slots = store.state.slots.filter((slot) => slot.project_id === projectId);
  if (slots.some((slot) => LIVE_STATES.has(slot.state))) throw new DeckError('stop_workers_first');

  const current = readDirectoryIdentity(project.cwd, 'project_unavailable');
  if (current.path !== project.cwd || current.ino !== project.ino) throw new DeckError('project_unavailable');
  const persistentIdentity = identities.read(current.path, `${current.dev}:${current.ino}`, 'directory', 'project_unavailable');
  if (!persistentIdentity || persistentIdentity.ino !== current.ino) throw new DeckError('project_identity_unavailable');
  if (project.persistentIdentity && !samePersistentIdentity(project.persistentIdentity, persistentIdentity)) {
    throw new DeckError('project_unavailable');
  }

  const sessions = slots.some((slot) => slot.state !== 'unknown') ? sessionsDirectory(agentDir) : undefined;
  const slotChanges = new Map<string, SlotProof>();
  const skipped: RebindSummary['skipped'] = [];
  for (const slot of slots) {
    const proof = proveSlot(slot, sessions, project.cwd, identities);
    if (typeof proof === 'string') skipped.push({ slot_id: slot.slot_id, reason: proof });
    else if (slot.fileIdentity !== proof.fileIdentity || !slot.persistentFileIdentity) slotChanges.set(slot.slot_id, proof);
  }
  const projectChanged = project.dev !== current.dev || !project.persistentIdentity;
  const summary: RebindSummary = {
    project_id: projectId, dry_run: !apply, project_changed: projectChanged, slot_changes: slotChanges.size,
    skipped_count: skipped.length, skipped,
  };
  if (!apply || (!projectChanged && !slotChanges.size)) return summary;

  const latest = readDirectoryIdentity(project.cwd, 'project_unavailable');
  if (latest.path !== current.path || latest.dev !== current.dev || latest.ino !== current.ino) throw new DeckError('project_unavailable');
  const latestPersistent = identities.read(latest.path, `${latest.dev}:${latest.ino}`, 'directory', 'project_unavailable');
  if (!latestPersistent || !samePersistentIdentity(persistentIdentity, latestPersistent)) throw new DeckError('project_unavailable');
  summary.backup = backupState(store);
  store.update((draft) => {
    if (projectChanged) {
      const target = draft.projects.find((candidate) => candidate.project_id === projectId)!;
      Object.assign(target, { dev: current.dev, persistentIdentity });
    }
    for (const slot of draft.slots) {
      const proof = slotChanges.get(slot.slot_id);
      if (proof) Object.assign(slot, proof);
    }
  });
  return summary;
}
