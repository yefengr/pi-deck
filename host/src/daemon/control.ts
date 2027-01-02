import { CONTROL_VERSION, MAX_CONTROL_PAGE_ITEMS, controlErrorCodeSchema, controlResponseFitsRelayFrame, type ControlRequest, type ControlResponse } from '@pi-air/protocol/control';
import { notificationsFor } from './notifications.js';
import { AirError, type Slot, type Store } from './store.js';
import { formatStatusBranch } from '../status-branch.js';
import { samePersistentIdentity } from './filesystem-identity.js';
import { readSessionHistory, verifySessionHistory } from './worktree-history.js';
import { readSessionResource } from './session-resources.js';
import { pageSlots, readSlotCursor, setSessionPin } from './slot-list.js';
import type { Supervisor } from './supervisor.js';
import { slotSummary } from './supervisor-journal.js';
import type { ProjectLaunchInspector } from './project-launch-inspect.js';
import type { QuotaPush } from './provider-quota-subscriptions.js';

export interface ControlContext {
  fileAccess?: import('./file-access.js').FileAccess;
  store: Store;
  supervisor: Supervisor;
  agentDir: string;
  unavailableProjects: ReadonlySet<string>;
  accepting: () => boolean;
  projectLaunchBindings?: import('./project-launch-bindings.js').ProjectLaunchBindings;
  providers?: import('./providers.js').ProviderManager;
  projectLaunch?: ProjectLaunchInspector;
}

function page<T>(records: T[], id: (item: T) => string, cursor?: string) {
  records.sort((a, b) => id(a) < id(b) ? -1 : id(a) === id(b) ? 0 : 1);
  const from = cursor === undefined ? 0 : records.findIndex((item) => id(item) === cursor) + 1;
  if (cursor !== undefined && from === 0) throw new AirError('invalid_cursor');
  const until = from + MAX_CONTROL_PAGE_ITEMS;
  const items = records.slice(from, until);
  return { items, ...(until < records.length ? { next_cursor: id(items.at(-1)!) } : {}) };
}

function assertControlOwner(ctx: ControlContext, owner: string): void {
  if (!ctx.accepting()) throw new AirError('shutting_down');
  if (!ctx.store.state.owners.some((record) => record.publicKey === owner)) throw new AirError('unauthorized');
}

async function listSlots(ctx: ControlContext, owner: string, request: Extract<ControlRequest, { type: 'list_slots' }>) {
  const requested = request.slot_ids === undefined ? undefined : new Set(request.slot_ids);
  const settling = new Set<Promise<void>>();
  for (const slot of ctx.store.state.slots) {
    if (requested && !requested.has(slot.slot_id)) continue;
    // 端点在进入 stopping 时就已下线，退出结算时不会再给浏览器发一次移除通知。
    if (slot.state === 'stopping') {
      const stop = ctx.supervisor.pendingStop(slot);
      if (stop) settling.add(stop);
    }
    if (slot.workspace?.kind !== 'worktree') continue;
    const cleanup = ctx.supervisor.worktrees.pendingCleanup(slot.workspace.root);
    if (cleanup) settling.add(cleanup);
  }
  if (settling.size) {
    await Promise.all(settling);
    assertControlOwner(ctx, owner);
  }
  const { slots: registered } = ctx.store.state;
  const snapshot = requested === undefined ? registered : registered.filter((slot) => requested.has(slot.slot_id));
  const after = readSlotCursor(snapshot, request.cursor);
  const canRead = (slot: Slot) => ctx.accepting() && !ctx.unavailableProjects.has(slot.project_id) &&
    ctx.store.state.owners.some((record) => record.publicKey === owner);
  const creation = await ctx.supervisor.slotCreationTimes(snapshot, canRead);
  assertControlOwner(ctx, owner);
  const result = pageSlots(snapshot, creation, after);
  const names = await ctx.supervisor.slotSessionNames(result.items, canRead);
  assertControlOwner(ctx, owner);
  const visible = result.items.filter((slot) => slot.workspace?.kind === 'worktree' && canRead(slot));
  if (visible.length) ctx.supervisor.worktrees.refresh(visible);
  const { slots, projects } = ctx.store.state;
  return { ...result, items: result.items.map((slot) => {
    const current = slots.find((item) => item.slot_id === slot.slot_id);
    const source = current?.session_id === slot.session_id && current.runtime_instance_id === slot.runtime_instance_id ? current : slot;
    const summary = slotSummary(source);
    if (summary.workspace?.kind === 'worktree' && ctx.supervisor.worktrees.busy(source)) summary.workspace.busy = true;
    const name = names.get(slot.slot_id);
    const created = creation.get(slot.slot_id);
    if ((name === undefined && created === undefined) || ctx.unavailableProjects.has(slot.project_id)) return summary;
    if (!current || current.state === 'unknown' || current.session_id !== slot.session_id || current.project_id !== slot.project_id ||
        current.runtime_instance_id !== slot.runtime_instance_id || current.sessionPath !== slot.sessionPath ||
        current.fileIdentity !== slot.fileIdentity) return summary;
    const createdCurrent = created !== undefined && projects.some((project) => project.project_id === slot.project_id) &&
      ((current.persistentFileIdentity === undefined && slot.persistentFileIdentity === undefined) ||
        samePersistentIdentity(current.persistentFileIdentity, slot.persistentFileIdentity)) && created.isCurrent();
    return { ...summary, ...(name !== undefined ? { session_name: name } : {}), ...(createdCurrent ? { created_at: created.milliseconds } : {}) };
  }) };
}

export async function executeControl(
  ctx: ControlContext, owner: string, request: ControlRequest, signal?: AbortSignal, push?: QuotaPush,
): Promise<ControlResponse> {
  const { store, supervisor } = ctx;
  const common = { control_version: CONTROL_VERSION, in_reply_to: request.request_id, target_channel_id: request.channel_id };
  const ok = { ...common, status: 'ok' as const };
  try {
    assertControlOwner(ctx, owner);
    switch (request.type) {
      case 'notification_binding':
      case 'page_activity': return { ...ok, ...notificationsFor(store).control(owner, request) };
      case 'completion_list':
      case 'completion_read': {
        const result = notificationsFor(store).ledger.page(request, ctx.unavailableProjects);
        const response = { ...ok, type: `${request.type}_result` as const, result };
        while (!controlResponseFitsRelayFrame(response)) {
          if (request.type !== 'completion_list' || request.slot_ids || result.items.length <= 1) throw new AirError('capacity');
          result.items.pop();
          result.next_cursor = result.items.at(-1)!.slot_id;
        }
        return response;
      }
      case 'provider_manage': {
        const bindings = ctx.projectLaunchBindings;
        if (!ctx.providers || !bindings || ctx.unavailableProjects.has(request.project_id)) throw new AirError('project_unavailable');
        const { binding, directory } = bindings.require(request.project_id);
        directory.close();
        const check = () => {
          signal?.throwIfAborted();
          assertControlOwner(ctx, owner);
          if (ctx.unavailableProjects.has(request.project_id)) throw new AirError('project_unavailable');
          bindings.check(request.project_id, binding);
        };
        const op = request.operation;
        if (op.kind === 'save_default') {
          if (!ctx.projectLaunch) throw new AirError('project_unavailable');
          const saved = await ctx.projectLaunch.validateDefault(request.project_id, op.choice, op.revision);
          check();
          store.update((draft) => {
            const project = draft.projects.find((p) => p.project_id === request.project_id);
            if (!project) throw new AirError('project_unavailable');
            project.modelDefault = saved;
          });
          return { ...ok, type: 'provider_manage_result', result: { projectDefault: saved.choice } };
        }
        const result = await ctx.providers.run(owner, request.channel_id, request.project_id, op, signal, check, push);
        check();
        const saved = bindings.modelDefault(request.project_id);
        if ('snapshot' in result && saved) result.snapshot.projectDefault = saved.choice;
        const response = {...ok,type:'provider_manage_result' as const,result};
        if (!controlResponseFitsRelayFrame(response)) throw new AirError('capacity');
        return response;
      }
      case 'list_projects':
        return { ...ok, type: 'list_projects_result', result: page(store.state.projects.map(({ project_id, name }) => ({ project_id, name })), (item) => item.project_id, request.cursor) };
      case 'list_slots':
        return { ...ok, type: 'list_slots_result', result: await listSlots(ctx, owner, request) };
      case 'set_session_pin':
        return { ...ok, type: 'set_session_pin_result', result: setSessionPin(store, request) };
      case 'session_resource': {
        const result = await readSessionResource(ctx, owner, request, signal, push);
        const response = { ...ok, type: 'session_resource_result' as const, result };
        if (!controlResponseFitsRelayFrame(response)) throw new AirError('capacity');
        return response;
      }
      case 'read_session_history':
        return { ...ok, type: 'read_session_history_result', result: await readSessionHistory(ctx, owner, request, signal) };
      case 'verify_session_history':
        return { ...ok, type: 'verify_session_history_result', result: await verifySessionHistory(ctx, owner, request, signal) };
      case 'list_worktrees': {
        if (ctx.unavailableProjects.has(request.project_id)) throw new AirError('project_unavailable');
        const { items, ...hook } = await supervisor.worktrees.list(owner, request.project_id);
        assertControlOwner(ctx, owner);
        const result = { ...page(items, (tree) => tree.worktree_id, request.cursor), ...hook };
        const response = { ...ok, type: 'list_worktrees_result' as const, result };
        while (!controlResponseFitsRelayFrame(response)) {
          if (result.items.length <= 1) throw new AirError('capacity');
          result.items.length = Math.floor(result.items.length / 2);
          result.next_cursor = result.items.at(-1)!.worktree_id;
        }
        return response;
      }
      case 'create_worktree':
      case 'remove_worktree': {
        if (ctx.unavailableProjects.has(request.project_id)) throw new AirError('project_unavailable');
        const result = await supervisor.worktrees.write(owner, request, signal);
        assertControlOwner(ctx, owner);
        return 'branch_status' in result ? { ...ok, type: 'remove_worktree_result', result }
          : { ...ok, type: 'create_worktree_result', result };
      }
      case 'inspect_project_launch':
      case 'list_project_models':
      case 'list_project_commands': {
        if (!ctx.projectLaunch || ctx.unavailableProjects.has(request.project_id)) throw new AirError('project_unavailable');
        const response = await ctx.projectLaunch.execute(request, { signal, worktreeBranch: async (id, deadline, checkProject) => {
          const tree = await supervisor.worktrees.previewTarget({ ownerId: owner, signal: deadline, check: (projectId) => {
            assertControlOwner(ctx, owner);
            checkProject();
            const project = store.state.projects.find(({ project_id }) => project_id === projectId);
            if (!project || projectId !== request.project_id) throw new AirError('project_unavailable');
            return project;
          } }, request.project_id, id);
          return formatStatusBranch(tree.branch ?? 'HEAD');
        } });
        assertControlOwner(ctx, owner);
        if (ctx.unavailableProjects.has(request.project_id)) throw new AirError('project_unavailable');
        return response;
      }
      case 'start_slot': {
        if (ctx.unavailableProjects.has(request.project_id)) throw new AirError('project_unavailable');
        const result = await supervisor.start(owner, request, signal);
        if (result.operation !== 'start_slot') throw new AirError('request_conflict');
        return { ...ok, type: 'start_slot_result', result: { ...result, operation: result.operation } };
      }
      case 'get_operation_result':
        return { ...ok, type: 'get_operation_result_result', result: supervisor.getOperation(owner, request.target_request_id) };
      case 'stop_slot':
        return { ...ok, type: 'stop_slot_result', result: await supervisor.stop(request.slot_id, request.runtime_instance_id) };
      case 'resume_slot': {
        const project = store.state.slots.find((slot) => slot.slot_id === request.slot_id)?.project_id;
        if (project && ctx.unavailableProjects.has(project)) throw new AirError('project_unavailable');
        const result = await supervisor.start(owner, request);
        if (result.operation !== 'resume_slot') throw new AirError('request_conflict');
        return { ...ok, type: 'resume_slot_result', result: { ...result, operation: result.operation } };
      }
    }
  } catch (err) {
    const parsed = controlErrorCodeSchema.safeParse(err instanceof AirError ? err.code : undefined);
    return { ...common, type: `${request.type}_result`, status: 'error', error: { code: parsed.success ? parsed.data : 'runtime_error' } };
  }
}
