import { createHash, randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { z } from 'zod';
import { commandName } from '../environment-ipc.js';
import { sanitizeDisplayName } from './display-name.js';
import { doctor } from './environment.js';
import { PersistentIdentities, samePersistentIdentity } from './filesystem-identity.js';
import type { RelayLink } from './relay.js';
import type { ProjectLaunchBindings } from './project-launch-bindings.js';
import { notificationsFor } from './notifications.js';
import { AirError, type Project, type Slot, type Store } from './store.js';
import { LIVE_STATES, slotSummary } from './supervisor-journal.js';
import { canRestart } from './supervisor-restart.js';
import { readDirectoryIdentity } from './supervisor-paths.js';
import type { Supervisor } from './supervisor.js';

const id = z.string().uuid().refine((value) => value === value.toLowerCase());
export const localCommand = z.discriminatedUnion('command', [
  z.strictObject({ command: z.literal('status') }),
  z.strictObject({ command: z.literal('doctor') }),
  z.strictObject({ command: z.literal('env'), slot: id.optional(), project: id.optional(), name: commandName, compare: z.boolean() })
    .refine(value => value.slot ? !value.project : !!value.project && !value.compare),
  z.strictObject({ command: z.literal('ps') }),
  z.strictObject({ command: z.literal('owners') }),
  z.strictObject({ command: z.literal('pair'), ttlMs: z.number().int().optional() }),
  z.strictObject({ command: z.literal('revoke'), shortId: z.string().regex(/^[a-f0-9]{12}$/) }),
  z.strictObject({ command: z.literal('project-list') }),
  z.strictObject({ command: z.literal('project-add'), path: z.string().min(1).max(4096) }),
  z.strictObject({ command: z.literal('project-remove'), id, force: z.boolean() }),
  z.strictObject({ command: z.literal('stop'), id: z.union([id, z.literal('--all')]) }),
]);
export type LocalCommand = z.infer<typeof localCommand>;

function ownerShortId(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

type LocalContext = {
  fileAccess?: Pick<import('./file-access.js').FileAccess, 'revoke'>;
  store: Store;
  supervisor?: Pick<Supervisor, 'active' | 'revoke' | 'stop' | 'inspectEnvironment'>;
  unavailableProjects: Set<string>;
  agentDir: string;
  accepting: () => boolean;
  persistentIdentities?: PersistentIdentities;
  projectLaunchBindings?: ProjectLaunchBindings;
};

function mayHaveWriter(slot: Slot): boolean {
  return LIVE_STATES.has(slot.state) || slot.state === 'unknown';
}

export function parseLocal(value: unknown): LocalCommand {
  const parsed = localCommand.safeParse(value);
  if (!parsed.success) throw new AirError('invalid_command');
  return parsed.data;
}

export async function executeLocal(ctx: LocalContext, cmd: LocalCommand, link?: RelayLink): Promise<unknown> {
  const { store, supervisor } = ctx;
  if (!ctx.accepting() && cmd.command !== 'status' && cmd.command !== 'ps' && cmd.command !== 'stop') throw new AirError('shutting_down');
  switch (cmd.command) {
    case 'env':
      if (!supervisor) throw new AirError('host_offline');
      return supervisor.inspectEnvironment(cmd, ctx.unavailableProjects);
    case 'doctor': return doctor(store.root, ctx.agentDir);
    case 'status': return {
      relay_online: link?.ready ?? false, host_running: link !== undefined, state_format: store.state.format, acl_revision: store.state.aclRevision,
      active_workers: supervisor ? store.state.slots.filter((slot) => LIVE_STATES.has(slot.state)).length : 0,
      unknown_slots: store.state.slots.filter((slot) => supervisor ? slot.state === 'unknown' : mayHaveWriter(slot)).length,
      registered_slots: store.state.slots.length,
      ...link?.managedStatus,
    };
    case 'ps': return store.state.slots.map((slot) =>
      // 离线无法核对旧 Worker，只把残留运行态呈现为 unknown，保持原始登记不变。
      slotSummary(!supervisor && mayHaveWriter(slot) ? { ...slot, state: 'unknown' } : slot));
    case 'owners': return store.state.owners.map((owner) => ({ short_id: ownerShortId(owner.publicKey) }));
    case 'pair':
      if (!link) throw new AirError('relay_offline');
      return link.createOffer(cmd.ttlMs);
    case 'revoke': {
      const matches = store.state.owners.filter((owner) => ownerShortId(owner.publicKey) === cmd.shortId);
      if (matches.length !== 1) throw new AirError(matches.length ? 'ambiguous_owner' : 'not_found');
      const owner = matches[0]!.publicKey;
      const acl_revision = store.update((draft) => {
        draft.owners = draft.owners.filter((record) => record.publicKey !== owner);
        return ++draft.aclRevision;
      });
      // 持久撤权后先切断旧代；通知模块故障也不能留下可交付的在途资源。
      try { ctx.fileAccess?.revoke(owner); } finally {
        try { supervisor?.revoke(owner); } finally { link?.revoke(owner); }
      }
      const notifications = notificationsFor(store);
      notifications.forget(owner);
      notifications.bindings.aclChanged(owner, acl_revision - 1);
      return { acl_revision };
    }
    case 'project-list': return store.state.projects.map(({ project_id, name, cwd }) => ({ project_id, name, cwd }));
    case 'project-add': {
      const result = addProject(store, cmd.path, ctx.persistentIdentities);
      // 重复添加也代表本机重新确认授权，可能没有触发 Store 的项目字段变更。
      ctx.projectLaunchBindings?.ensure(result.project_id);
      return result;
    }
    case 'project-remove': {
      if (!store.state.projects.some((project) => project.project_id === cmd.id)) throw new AirError('not_found');
      if (!supervisor) {
        if (store.state.slots.some((slot) => slot.project_id === cmd.id && mayHaveWriter(slot))) throw new AirError('slot_unknown');
        return removeProject(store, cmd.id);
      }
      if (ctx.unavailableProjects.has(cmd.id)) throw new AirError('project_unavailable');
      ctx.unavailableProjects.add(cmd.id);
      try {
        const slots = supervisor.active(cmd.id);
        if (slots.some((slot) => slot.state === 'unknown')) throw new AirError('slot_unknown');
        if (slots.length && !cmd.force) throw new AirError('stop_workers_first');
        await Promise.all(slots.map((slot) => supervisor.stop(slot.slot_id)));
        if (supervisor.active(cmd.id).length) throw new AirError('slot_unknown');
        if (!ctx.accepting()) throw new AirError('shutting_down');
        return removeProject(store, cmd.id);
      } finally { ctx.unavailableProjects.delete(cmd.id); }
    }
    case 'stop': {
      // 未轮到、重开失败或 Host 离线时没有可调用的 Runtime。只记意图，不替残留写入者确认退出。
      const shouldMark = (slot: Slot) => (cmd.id === '--all' || slot.slot_id === cmd.id) &&
        (canRestart(slot) || (!supervisor && slot.lastOwnerId && !slot.stopRequested && LIVE_STATES.has(slot.state)));
      const target = store.state.slots.find(shouldMark);
      if (target) {
        store.update(draft => {
          for (const slot of draft.slots) if (shouldMark(slot)) slot.stopRequested = true;
        });
        if (cmd.id !== '--all' && !mayHaveWriter(target)) return slotSummary(target);
      }
      if (!supervisor) {
        if (cmd.id === '--all') return store.state.slots.filter(mayHaveWriter).map(() => ({ error: 'slot_unknown' }));
        throw new AirError(store.state.slots.some((slot) => slot.slot_id === cmd.id) ? 'slot_unknown' : 'not_found');
      }
      if (cmd.id !== '--all') return supervisor.stop(cmd.id);
      return Promise.allSettled(supervisor.active().map((slot) => supervisor.stop(slot.slot_id))).then((results) =>
        results.map((result) => result.status === 'fulfilled' ? result.value : { error: result.reason instanceof AirError ? result.reason.code : 'runtime_error' }));
    }
  }
}

function addProject(store: Store, path: string, identities = new PersistentIdentities()): { project_id: string; name: string } {
  const code = 'project_unavailable';
  const { path: cwd, dev, ino } = readDirectoryIdentity(resolve(path), code);
  const prior = store.state.projects.find((project) => project.cwd === cwd);
  const matchesRaw = (project: Project) => project.dev === dev && project.ino === ino;
  if (prior && (prior.ino !== ino || (prior.persistentIdentity === undefined && !matchesRaw(prior)))) {
    throw new AirError(code);
  }
  const persistentIdentity = identities.read(cwd, `${dev}:${ino}`, 'directory', code);
  const matchesObject = (project: Project) => project.persistentIdentity !== undefined
    ? samePersistentIdentity(project.persistentIdentity, persistentIdentity)
    : matchesRaw(project);
  if (store.state.projects.some((project) => project.cwd !== cwd && matchesObject(project))) {
    throw new AirError(code);
  }
  if (prior) {
    if (!matchesObject(prior)) throw new AirError(code);
    if (prior.persistentIdentity === undefined && persistentIdentity !== undefined) {
      store.update((draft) => {
        draft.projects.find((project) => project.project_id === prior.project_id)!.persistentIdentity = persistentIdentity;
      });
    }
    return { project_id: prior.project_id, name: prior.name };
  }
  const project: Project = {
    project_id: randomUUID(), name: sanitizeDisplayName(basename(cwd)) ?? 'Project', cwd, dev, ino,
    ...(persistentIdentity !== undefined ? { persistentIdentity } : {}),
  };
  store.update((draft) => draft.projects.push(project));
  return { project_id: project.project_id, name: project.name };
}

function removeProject(store: Store, id: string): { removed: string } {
  store.update((draft) => { draft.projects = draft.projects.filter((project) => project.project_id !== id); });
  notificationsFor(store).prune();
  return { removed: id };
}