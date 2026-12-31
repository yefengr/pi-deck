import { CONTROL_VERSION, worktreeCreateSchema, type SlotSummary, type WorktreeSummary } from '@pi-air/protocol/control';
import { AirError, type Slot } from './store.js';
import type { Delegation, WorkerMessage } from './supervisor-ipc.js';
import type { ManagedWorktreeActor, WorktreeService } from './worktree-service.js';
import type { WorktreeTransfer } from './worktree-transfer.js';

export type WorktreeCall = Extract<WorkerMessage, { type: 'worktree_request' }>;
type Reply = { text: string; details?: Record<string, unknown> };
type Source = {
  slot: Slot; actor: ManagedWorktreeActor;
  stopSelf: () => Promise<void>;
  start: (tree: WorktreeSummary, model: Delegation) => Promise<SlotSummary>;
  deliver: (child: SlotSummary, task: string, sessionName?: string) => Promise<boolean>;
};

function describe(error: unknown) {
  const reasons: Record<string, string> = {
    worktree_dirty: '有未提交或未跟踪的文件', worktree_locked: '工作树已锁定',
    worktree_unsafe: '分支、提交引用或目录安全检查未通过', worktree_conflict: '工作树身份或 Git 状态已变化',
    worktree_unavailable: '无法确认工作树身份，请确认项目是 Git 仓库，并检查 Git 是否可用及工作树路径',
    slot_active: '工作树仍被其他实例占用，请等待任务完成后重试',
    slot_unknown: '无法确认原实例已退出，请先在宿主机核对占用状态',
    worktree_setup_required: '请读取并审查 .pi/worktree/setup.sh，明确批准后使用工作树列表中的 setup_hook_blob_id',
    worktree_setup_failed: '初始化未完成，请在工作树列表核对已创建的资源',
    shell_init_failed: '登录 Shell 初始化失败，请在宿主机检查启动脚本',
    shell_init_timeout: '登录 Shell 初始化超过 10 秒，请在宿主机检查启动脚本',
    missing_credentials: '所选模型的凭据不可用', unauthorized: '请求未经授权', stale: '授权已失效或请求已取消',
    request_conflict: '已有操作或预留，请先核对原操作结果',
  };
  return (error instanceof AirError && reasons[error.code]) || '无法确认执行结果，请先核对工作树和会话列表，不要重复操作';
}

/** 工具返回阶段性结果，不让模型把目录存在、实例就绪和收到首条消息混为一谈。 */
export async function runWorktreeTool(service: WorktreeService, call: WorktreeCall, source: Source): Promise<Reply> {
  const { slot, actor } = source;
  const { signal } = actor;
  const { request, id } = call;
  const fields = { control_version: CONTROL_VERSION, project_id: slot.project_id, request_id: id, channel_id: call.turnId };
  let tree: WorktreeSummary | undefined;
  let child: SlotSummary | undefined;
  let transfer: WorktreeTransfer | undefined;
  let delivering = false;
  let accepted: boolean | undefined;
  const receipt = (reason?: string): Reply => {
    const batch = transfer?.id;
    const created = tree ? `已创建工作树 ${tree.name}。` : '工作树创建未确认，请核对工作树列表。';
    const written = transfer?.written ? '目标文件已写入并核验。' : '文件移交未完成。';
    const session = child ? `独立会话 ${child.session_id} 已启动。` : '会话未确认启动。';
    const delivery = accepted ? '新会话已接收任务，将独立执行。' : accepted === false ? '任务未送达。'
      : delivering ? '任务送达结果未知。' : '未投递任务。';
    const cleanup = transfer?.cleaned ? '来源清理完成。请汇报交接结果，结束当前任务。'
      : accepted ? '已接收，来源待核对。' : '来源未清理。';
    const pending = !transfer?.cleaned && batch
      ? `请用 worktree_list 核对批次 ${batch}，待核对文件：${JSON.stringify(transfer?.paths)}。不要重复投递。` : '';
    return { text: created + written + session + delivery + cleanup + (reason ?? '') + pending,
      details: { worktree_id: tree?.worktree_id, session_id: child?.session_id, slot_id: child?.slot_id, accepted,
        transfer: { batch, written: !!transfer?.written, cleaned: !!transfer?.cleaned,
          ...(!transfer?.cleaned && batch ? { pending: transfer?.paths } : {}) } } };
  };
  try {
    if (request.action === 'list') {
      const result = await service.list(actor, slot.project_id);
      const listing = { ...result, current_worktree_id: slot.workspace?.worktreeId };
      return { text: JSON.stringify(listing), details: listing };
    }
    if (request.action === 'remove') {
      const target = await service.target(actor, slot.project_id, request.worktreeId, signal);
      const self = slot.workspace?.worktreeId === request.worktreeId ? { slot, stop: source.stopSelf } : undefined;
      const result = await service.write(actor, { ...fields, type: 'remove_worktree', worktree_id: target.tree.id,
        head: target.tree.head, branch: target.tree.branch, confirmed: request.confirmed, delete_branch: request.deleteBranch }, signal, self);
      if (!('branch_status' in result)) throw new AirError('request_conflict');
      const status = { preserved: '已保留本地分支', deleted: '已删除本地分支', 'not-applicable': '无本地分支', failed: '本地分支删除失败' };
      return { text: `工作树已移除，${status[result.branch_status]}。`, details: result };
    }
    const create = worktreeCreateSchema.safeParse({ name: request.name, mode: request.mode,
      ...(request.branch !== undefined ? { branch: request.branch } : request.mode === 'new-branch' ? { branch: request.name } : {}),
      ...(request.baseRef !== undefined ? { base_ref: request.baseRef } : request.mode === 'new-branch' ? { base_ref: 'HEAD' } : {}),
      setup_hook_blob_id: request.setupHookBlobId });
    if (!create.success) return { text: '分支或起始引用参数无效，尚未创建工作树。' };
    if (request.moveFiles !== undefined) {
      if (!request.task?.trim() || request.mode !== 'new-branch' || (request.baseRef ?? 'HEAD') !== 'HEAD') {
        return { text: '移交文件仅适用于带任务、从主工作区 HEAD 新建分支，尚未创建工作树。' };
      }
      transfer = service.transfer(actor, slot, id, request.moveFiles);
    }
    const result = await service.write(actor, { ...fields, type: 'create_worktree', worktree: create.data }, signal, undefined, transfer);
    if ('branch_status' in result) throw new AirError('request_conflict');
    tree = result;
    if (transfer) await service.install(actor, slot.project_id, tree, transfer);
    signal.throwIfAborted();
    child = await source.start(tree, { provider: request.provider ?? call.model.provider, model: request.model ?? call.model.model,
      thinking: request.thinking ?? call.model.thinking });
    const details = { worktree_id: tree.worktree_id, session_id: child.session_id, slot_id: child.slot_id };
    const started = `已创建工作树 ${tree.name} 和独立会话 ${child.session_id}。`;
    if (!request.task) return { text: `${started}未投递任务，新会话正在等待用户输入。请汇报创建结果，不要在来源会话代为实施。`, details };
    if (transfer) await transfer.verifyForDelivery('sending');
    if (signal.aborted) return transfer ? receipt('已取消。') : { text: `${started}已取消，未投递任务。`, details };
    delivering = true;
    accepted = await source.deliver(child, request.task, request.sessionName);
    if (transfer) {
      if (accepted) await transfer.accepted();
      else transfer.rejected();
      return receipt();
    }
    const status = accepted
      ? '新会话已接收任务，将独立执行。请汇报交接结果，结束当前任务。'
      : '任务未送达。请保留现有会话并向用户说明情况，不要自行接管任务。';
    return { text: started + status, details: { ...details, accepted } };
  } catch (error) {
    if (transfer && !tree && error instanceof AirError && error.code === 'request_conflict') {
      return { text: '原请求已登记或请求 ID 冲突，本次未重复执行。请用 worktree_list 和会话记录核对原操作结果，不要重复投递。' };
    }
    if (transfer) return receipt(accepted ? undefined : `${describe(error)}。`);
    if (child) return { text: `独立会话 ${child.session_id} 已启动，但任务送达结果未知，请在该会话核实，不要重复投递。`,
      details: { session_id: child.session_id, slot_id: child.slot_id, worktree_id: tree?.worktree_id } };
    if (tree) return { text: `工作树 ${tree.name} 已创建，未能按所选模型和思考等级启动会话：${describe(error)}。`, details: tree };
    return { text: `工作树操作未完成：${describe(error)}。` };
  }
}
