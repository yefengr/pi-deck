import { checkRestartFile } from './restart-file.js';
import { sameSlotIgnoringPin, type Slot } from './store-types.js';
import type { Store } from './store.js';
import { LIVE_STATES, type SlotJournal, type StartPlan } from './supervisor-journal.js';
import { previousGroupGone } from './supervisor-process.js';

/** 必须在发布设备快照前结算。IPC 断开后旧 Worker 会自行退出，但可能晚于新 Host 启动。 */
export async function settlePreviousWorkers(store: Store, bootId: string | undefined, timeoutMs: number): Promise<void> {
  const previous = store.state.slots.filter(slot => LIVE_STATES.has(slot.state));
  if (!previous.length) return;
  const gone = new Set<string>();
  const checks = previous.flatMap(slot => {
    const group = slot.workerGroup;
    if (!group || group.runtimeId !== slot.runtime_instance_id || slot.state === 'starting' || slot.workspaceLease) return [];
    return [previousGroupGone(group, bootId, timeoutMs).then(empty => { if (empty) gone.add(slot.slot_id); })];
  });
  if (checks.length) await Promise.all(checks);
  store.update(draft => {
    for (const slot of draft.slots) {
      if (!LIVE_STATES.has(slot.state)) continue;
      slot.state = gone.has(slot.slot_id) ? 'crashed' : 'unknown';
      delete slot.runtime_instance_id;
      delete slot.workerGroup;
    }
  });
}

export function canRestart(slot: Slot): boolean {
  return !!slot.lastOwnerId && !slot.stopRequested && !slot.workspaceLease &&
    (slot.state === 'stopped' || slot.state === 'crashed' || slot.state === 'failed');
}

/** 只遍历本次启动时的登记，不维护待恢复队列。只有已持有身份的非空原件才能自动打开。 */
export async function restartSessions(
  store: Store, journal: SlotJournal, unavailable: ReadonlySet<string>, stopping: () => boolean,
  start: (ownerId: string, plan: StartPlan) => Promise<unknown>, onError: () => void,
): Promise<void> {
  for (const slot of store.state.slots) {
    if (stopping()) return;
    // 仅作为曾成功上线的证据和来源记录；重开资格不依赖当前配对。
    const owner = slot.lastOwnerId;
    if (!owner || !canRestart(slot) || !slot.sessionPath || !slot.fileIdentity) continue;
    const current = () => !stopping() && !unavailable.has(slot.project_id) &&
      sameSlotIgnoringPin(slot, journal.requireSlot(slot.slot_id));
    try {
      if (!current()) continue;
      const plan = journal.prepareResume(slot);
      const unchanged = await checkRestartFile(plan);
      // 读文件时可能已手动恢复、移除项目或停止全部。再次核验后同步写入 starting。
      if (!current()) continue;
      const verified = journal.prepareResume(slot);
      unchanged();
      await start(owner, verified);
    } catch {
      if (!stopping()) onError();
    }
  }
}
