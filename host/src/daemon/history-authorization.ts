import { lstatSync, type BigIntStats } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { ControlRequest } from '@pi-air/protocol/control';
import type { ControlContext } from './control.js';
import { PersistentIdentities, samePersistentIdentity } from './filesystem-identity.js';
import { AirError, sameSlotIgnoringPin, type Slot } from './store-types.js';
import { LIVE_STATES, SlotJournal } from './supervisor-journal.js';
import { canonicalizeSessionFile, readDirectoryIdentity } from './supervisor-paths.js';

export type HistoryTarget = Extract<ControlRequest, { type: 'read_session_history' | 'verify_session_history' }>;
type BranchTarget = Pick<HistoryTarget, 'slot_id' | 'session_id' | 'channel_id'>;
const stale = () => new AirError('stale');

function authorizedSlot(ctx: ControlContext, owner: string, request: BranchTarget, signal?: AbortSignal, runtimeId?: string): Slot {
  if (signal?.aborted) throw stale();
  if (!ctx.accepting()) throw new AirError('shutting_down');
  const { owners, slots } = ctx.store.state;
  if (!owners.some((entry) => entry.publicKey === owner)) throw new AirError('unauthorized');
  const slot = slots.find((entry) => entry.slot_id === request.slot_id);
  if (!slot) throw new AirError('not_found');
  if (slot.session_id !== request.session_id) throw stale();
  if (runtimeId !== undefined) {
    if ((slot.state !== 'ready' && slot.state !== 'running') || slot.stopRequested || slot.runtime_instance_id !== runtimeId) throw stale();
  } else if (LIVE_STATES.has(slot.state)) throw new AirError('slot_active');
  if (slot.state === 'unknown' || slot.workspaceLease || !slot.sessionPath) throw new AirError('slot_unknown');
  if (ctx.unavailableProjects.has(slot.project_id) || !ctx.store.state.projects.some(item => item.project_id === slot.project_id)) {
    throw new AirError('project_unavailable');
  }
  for (const other of slots) {
    if (other.slot_id === slot.slot_id) continue;
    if (other.session_id === slot.session_id && (other.state === 'unknown' || LIVE_STATES.has(other.state))) {
      throw new AirError(other.state === 'unknown' ? 'slot_unknown' : 'slot_active');
    }
    const lease = other.workspaceLease;
    if (lease && lease.action !== 'remove' && lease.sessionId === slot.session_id) throw new AirError('request_conflict');
  }
  return slot;
}

function originalFile(ctx: ControlContext, slot: Slot, identities?: PersistentIdentities): BigIntStats | undefined {
  const path = slot.sessionPath!;
  const { sessionsRoot } = ctx.supervisor;
  const file = canonicalizeSessionFile(path, sessionsRoot, 'stale');
  if (file.path !== path) throw stale();
  new SlotJournal(ctx.store, sessionsRoot).assertPathAvailable(path, file.identity, slot.slot_id);
  if (file.identity === undefined) {
    // 异常停机且没有落盘证据，不能把丢失的原件认作可信空会话。
    if (slot.fileIdentity || slot.persistentFileIdentity || slot.state !== 'stopped') throw stale();
    return undefined;
  }
  if (slot.persistentFileIdentity) {
    if (identities && !samePersistentIdentity(identities.read(path, file.identity, 'file', 'stale'), slot.persistentFileIdentity)) throw stale();
  } else if (slot.fileIdentity !== file.identity) throw stale();
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || `${stat.dev}:${stat.ino}` !== file.identity ||
      (slot.persistentFileIdentity && String(stat.birthtimeNs) !== slot.persistentFileIdentity.birthtimeNs)) throw stale();
  return stat;
}

export function checkHistoryFile(expected: BigIntStats | undefined, current: BigIntStats | undefined): void {
  if (!expected && !current) return;
  if (!expected || !current?.isFile() || current.dev !== expected.dev || current.ino !== expected.ino ||
      current.birthtimeNs !== expected.birthtimeNs || current.size !== expected.size ||
      current.mtimeNs !== expected.mtimeNs || current.ctimeNs !== expected.ctimeNs) throw stale();
}

export function authorizeHistory(ctx: ControlContext, owner: string, request: BranchTarget, signal?: AbortSignal) {
  return authorizeBranch(ctx, owner, request, signal);
}

/** 活动会话只允许使用监督器核准的本运行代，不放宽历史接口的停机要求。 */
export function authorizeActiveBranch(ctx: ControlContext, owner: string, request: BranchTarget, signal: AbortSignal, runtimeId: string) {
  if (!runtimeId) throw stale();
  return authorizeBranch(ctx, owner, request, signal, runtimeId);
}

export function authorizeFileBranch(ctx: ControlContext, owner: string, request: BranchTarget, signal: AbortSignal,
  grant: string, runtimeId?: string) {
  if (!ctx.fileAccess?.valid(owner, grant)) throw new AirError('unauthorized');
  return authorizeBranch(ctx, owner, request, signal, runtimeId, grant);
}

function authorizeBranch(ctx: ControlContext, owner: string, request: BranchTarget, signal?: AbortSignal, runtimeId?: string, grant?: string) {
  // Store 更新会替换对象；测试或调用方也可能原地变更，必须保存值快照。
  const slot = structuredClone(authorizedSlot(ctx, owner, request, signal, runtimeId));
  const { aclRevision, deviceId } = ctx.store.state;
  const journal = (identities: PersistentIdentities) => new SlotJournal(ctx.store, ctx.supervisor.sessionsRoot, identities);
  // 卷缓存只存在于这次同步批次，项目与原件同卷时共用一次查询。
  const initialIdentities = new PersistentIdentities().withVolumeCache();
  const project = structuredClone(journal(initialIdentities).checkProject(slot.project_id));
  const projectDirectory = readDirectoryIdentity(project.cwd, 'project_unavailable');
  const projectBirthtime = lstatSync(project.cwd, { bigint: true }).birthtimeNs;
  const expected = originalFile(ctx, slot, initialIdentities);
  const cwd = slot.workspace?.cwd ?? project.cwd;
  const check = () => {
    const current = authorizedSlot(ctx, owner, request, signal, runtimeId);
    const permitted = grant === undefined ? ctx.store.state.aclRevision === aclRevision : ctx.fileAccess?.valid(owner, grant);
    if (!permitted || ctx.store.state.deviceId !== deviceId) throw new AirError('unauthorized');
    // 同一运行代的 ready/running 转换不改变原件归属。
    if (!sameSlotIgnoringPin(runtimeId ? { ...current, state: slot.state } : current, slot)) throw stale();
    const registered = ctx.store.state.projects.find((entry) => entry.project_id === slot.project_id);
    if (!isDeepStrictEqual(project, registered)) throw new AirError('project_unavailable');
    const directory = readDirectoryIdentity(project.cwd, 'project_unavailable');
    if (!isDeepStrictEqual(directory, projectDirectory) || lstatSync(project.cwd, { bigint: true }).birthtimeNs !== projectBirthtime) {
      throw new AirError('project_unavailable');
    }
    checkHistoryFile(expected, originalFile(ctx, current));
  };
  const checkFull = () => {
    check();
    // 每页交付前重新查卷，绝不把上页或建快照时的卷结果带入本批次。
    const identities = new PersistentIdentities().withVolumeCache();
    if (!isDeepStrictEqual(project, journal(identities).checkProject(slot.project_id))) throw new AirError('project_unavailable');
    checkHistoryFile(expected, originalFile(ctx, slot, identities));
    check();
  };
  return { slot, project, expected, cwd, check, checkFull, owner, signal, channel: request.channel_id };
}

export type HistoryAuthorization = ReturnType<typeof authorizeHistory>;
