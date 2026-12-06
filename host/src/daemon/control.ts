import { CONTROL_VERSION, MAX_CONTROL_PAGE_ITEMS, controlErrorCodeSchema, type ControlRequest, type ControlResponse } from '@pi-deck/protocol/control';
import { DeckError, type Store } from './store.js';
import type { Supervisor } from './supervisor.js';
import { slotSummary } from './supervisor-journal.js';
import type { ProjectLaunchInspector } from './project-launch-inspect.js';

export interface ControlContext {
  store: Store;
  supervisor: Supervisor;
  unavailableProjects: ReadonlySet<string>;
  accepting: () => boolean;
  projectLaunch?: ProjectLaunchInspector;
}

function page<T>(records: T[], id: (item: T) => string, cursor?: string) {
  records.sort((a, b) => id(a) < id(b) ? -1 : id(a) === id(b) ? 0 : 1);
  const from = cursor === undefined ? 0 : records.findIndex((item) => id(item) === cursor) + 1;
  if (cursor !== undefined && from === 0) throw new DeckError('invalid_cursor');
  const until = from + MAX_CONTROL_PAGE_ITEMS;
  const items = records.slice(from, until);
  return { items, ...(until < records.length ? { next_cursor: id(items.at(-1)!) } : {}) };
}

export async function executeControl(ctx: ControlContext, owner: string, request: ControlRequest): Promise<ControlResponse> {
  const { store, supervisor } = ctx;
  const common = { control_version: CONTROL_VERSION, in_reply_to: request.request_id, target_channel_id: request.channel_id };
  const ok = { ...common, status: 'ok' as const };
  try {
    if (!ctx.accepting()) throw new DeckError('shutting_down');
    if (!store.state.owners.some((record) => record.publicKey === owner)) throw new DeckError('unauthorized');
    switch (request.type) {
      case 'list_projects':
        return { ...ok, type: 'list_projects_result', result: page(store.state.projects.map(({ project_id, name }) => ({ project_id, name })), (item) => item.project_id, request.cursor) };
      case 'list_slots':
        return { ...ok, type: 'list_slots_result', result: page(store.state.slots.map(slotSummary), (item) => item.slot_id, request.cursor) };
      case 'inspect_project_launch':
      case 'list_project_models':
      case 'list_project_commands': {
        if (!ctx.projectLaunch || ctx.unavailableProjects.has(request.project_id)) throw new DeckError('project_unavailable');
        const response = await ctx.projectLaunch.execute(request);
        if (!ctx.accepting()) throw new DeckError('shutting_down');
        if (!store.state.owners.some((record) => record.publicKey === owner)) throw new DeckError('unauthorized');
        if (ctx.unavailableProjects.has(request.project_id)) throw new DeckError('project_unavailable');
        return response;
      }
      case 'start_slot': {
        if (ctx.unavailableProjects.has(request.project_id)) throw new DeckError('project_unavailable');
        const result = await supervisor.start(owner, request);
        if (result.operation !== 'start_slot') throw new DeckError('request_conflict');
        return { ...ok, type: 'start_slot_result', result: { ...result, operation: result.operation } };
      }
      case 'get_operation_result':
        return { ...ok, type: 'get_operation_result_result', result: supervisor.getOperation(owner, request.target_request_id) };
      case 'stop_slot':
        return { ...ok, type: 'stop_slot_result', result: await supervisor.stop(request.slot_id, request.runtime_instance_id) };
      case 'resume_slot': {
        const project = store.state.slots.find((slot) => slot.slot_id === request.slot_id)?.project_id;
        if (project && ctx.unavailableProjects.has(project)) throw new DeckError('project_unavailable');
        const result = await supervisor.start(owner, request);
        if (result.operation !== 'resume_slot') throw new DeckError('request_conflict');
        return { ...ok, type: 'resume_slot_result', result: { ...result, operation: result.operation } };
      }
    }
  } catch (err) {
    const parsed = controlErrorCodeSchema.safeParse(err instanceof DeckError ? err.code : undefined);
    return { ...common, type: `${request.type}_result`, status: 'error', error: { code: parsed.success ? parsed.data : 'runtime_error' } };
  }
}
