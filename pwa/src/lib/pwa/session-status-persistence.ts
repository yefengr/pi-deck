import type { SessionStatus } from "@pi-deck/protocol/session";
import { displayOrder, type QuotaChange, type QuotaScope } from "./display-snapshot";
import type { DisplayResult, DisplayUpdate, HistoryWriter } from "./history-cache-record";
import { mergeQuota, readQuota } from "./quota-snapshot";
import { safeExtensions, safeText } from "./safe-display";
import { applyDisplay, displayConfiguration, type DisplayConfiguration } from "./session-display-record";
import { currentTimelinePersistenceEpoch, enqueueTimelineTask, timelineWriter } from "./timeline-persistence";
import type { TimelineRuntime, TimelineScope } from "./timeline-runtime";
import { invalidateTimelineSessionContext } from "./timeline-store";

type EndReason = "leave" | "invalidate";
type Pending = { key: string; updates: DisplayUpdate[]; result: Promise<DisplayResult> };
type Batch = {
  runtime: TimelineRuntime;
  epoch: number;
  scope: TimelineScope;
  write: NonNullable<HistoryWriter["display"]>;
  ended?: EndReason;
  open?: () => boolean;
  pending?: Pending;
  revision: number;
  group?: string | null;
  groupVersion: number;
};
const batches = new WeakMap<TimelineRuntime, Batch>();

function batchFor(runtime: TimelineRuntime): Batch | undefined {
  const epoch = currentTimelinePersistenceEpoch(runtime);
  const previous = batches.get(runtime);
  if (previous?.epoch === epoch) return previous;
  const scope = runtime.currentScope;
  const writer = timelineWriter(runtime, epoch);
  const target = writer?.target;
  if (!scope || !writer?.display || !target || target.deviceId !== scope.deviceId || target.endpointId !== scope.endpointId
    || target.sessionId !== scope.sessionId || target.runtimeInstanceId !== scope.runtimeInstanceId || target.channelId !== scope.channelId) return;
  const batch: Batch = { runtime, epoch, scope: { ...scope }, write: writer.display, revision: 0, groupVersion: 0 };
  batches.set(runtime, batch);
  return batch;
}

function matches({ runtime, scope }: Batch) {
  const active = runtime.currentScope;
  return active?.deviceId === scope.deviceId && active.endpointId === scope.endpointId && active.sessionId === scope.sessionId
    && active.runtimeInstanceId === scope.runtimeInstanceId && active.channelId === scope.channelId;
}

function current(batch: Batch) {
  return !batch.ended && currentTimelinePersistenceEpoch(batch.runtime) === batch.epoch && batch.open?.() !== false && matches(batch);
}

/** 只有显式正常离开才能让已接收的结果跨过 epoch，作废后不得重新放行。 */
export function endDisplayBatch(runtime: TimelineRuntime, reason: EndReason): void {
  const batch = batchFor(runtime);
  if (batch && batch.ended !== "invalidate") batch.ended = matches(batch) ? reason : "invalidate";
}

/** 在同一 tail 中只合并相邻、尚未开始的同类补丁。事务按接收顺序折叠，保留中途的解绑等清除语义。 */
function enqueue(batch: Batch, key: string, update: DisplayUpdate): Promise<DisplayResult> {
  if (batch.pending?.key === key) {
    batch.pending.updates.push(update);
    return batch.pending.result;
  }
  const updates = [update];
  const valid = () => batch.ended === "leave" || current(batch);
  const apply: DisplayUpdate = (row, pairedAt) => {
    let next = row;
    let applied = false;
    for (const merge of updates) {
      const value = merge(next, pairedAt);
      if (!value) continue;
      applied = true;
      next = value;
    }
    return applied ? next : undefined;
  };
  const result = enqueueTimelineTask(batch.runtime, async () => {
    if (batch.pending?.updates === updates) batch.pending = undefined;
    const saved = await batch.write(apply, valid);
    return saved === "failed" && current(batch) ? batch.write(apply, valid) : saved;
  });
  batch.pending = { key, updates, result };
  return result;
}

function observeGroup(batch: Batch, { binding, channelKind }: DisplayConfiguration) {
  if (binding === undefined || channelKind) return;
  const group = binding && !binding.stale ? binding.groupId : null;
  if (batch.group !== undefined && batch.group !== group) batch.groupVersion++;
  batch.group = group;
}

/** 前后台共用当前实时写入代次；叶节点推进不改变会话身份。 */
export function sessionStatusPersistence(runtime: TimelineRuntime, isChannelOpen: () => boolean) {
  const batch = batchFor(runtime);
  if (batch) batch.open = isChannelOpen;
  const save = async (status: SessionStatus, updatedAt: number) => {
    if (!batch || !current(batch) || !isChannelOpen()) return false;
    const order = displayOrder();
    const patch = displayConfiguration({ model: status.model, thinking: status.thinking_level, binding: status.provider_binding ?? null });
    observeGroup(batch, patch);
    const snapshot = { context: status.context && { ...status.context }, usage: { ...status.usage },
      branch: safeText(status.branch) ?? null, extensions: safeExtensions(status.extensions), updatedAt };
    const result = await enqueue(batch, "status", (row, pairedAt) => applyDisplay(row, pairedAt, order, patch, snapshot));
    return result === "committed" || result === "unchanged";
  };
  save.revision = () => batch?.revision ?? 0;
  return save;
}

export function saveDisplayConfiguration(runtime: TimelineRuntime, configuration: DisplayConfiguration): void {
  const batch = batchFor(runtime);
  if (!batch || !current(batch)) return;
  const order = displayOrder();
  const patch = displayConfiguration(configuration);
  observeGroup(batch, patch);
  if (!patch.channelKind && (patch.model !== undefined || patch.thinking !== undefined || patch.binding !== undefined)) batch.revision++;
  void enqueue(batch, "configuration", (row, pairedAt) => applyDisplay(row, pairedAt, order, patch));
}

/** Control 已验证订阅；这里只允许原握手、原配对和相应的正式绑定接管真实结果。 */
export function sessionQuotaWriter(runtime: TimelineRuntime, scope: QuotaScope): (changes: readonly QuotaChange[]) => void {
  const batch = batchFor(runtime);
  if (!batch || !current(batch) || batch.scope.deviceId !== scope.deviceId) return () => {};
  const { projectId, groupId, pairedAt } = scope;
  const version = batch.groupVersion;
  const opened = displayOrder();
  let reset: QuotaChange | undefined;
  let pending: { batchId: string; changes: QuotaChange[] } | undefined;
  const merge = (changes: QuotaChange[]): DisplayUpdate => (row, paired) => {
    const display = row.modelDisplay;
    const cutoff = row.displayMeta?.quotaInvalidated;
    if (cutoff && (opened <= cutoff || changes[0].batch <= cutoff)) return;
    if (paired !== pairedAt || !display?.binding || display.binding.stale || display.binding.groupId !== groupId
      || (display.projectId !== undefined && display.projectId !== projectId)) return;
    const previous = readQuota(row.quotaSnapshot);
    // 首发预览的 reset 允许早于正式绑定，但交接写入器必须在绑定确认后建立。
    if (!previous && opened < (row.displayMeta?.bindingOrder ?? "") && changes[0].batch < (row.displayMeta?.bindingOrder ?? "")) return;
    const quotaSnapshot = mergeQuota(previous, { projectId, groupId }, changes);
    if (quotaSnapshot === previous) return row;
    return { ...row, modelDisplay: { ...display, projectId }, quotaSnapshot };
  };
  return changes => {
    if (!current(batch) || batch.groupVersion !== version || batch.group !== groupId) return;
    for (const change of changes) {
      if (change.update.kind === 'reset') {
        if (change.order !== change.batch || (reset && change.batch <= reset.batch)) continue;
        reset = structuredClone(change);
      }
      if (change.batch !== reset?.batch) continue;
      const key = `quota:${opened}:${change.batch}`;
      if (!pending || batch.pending?.key !== key || pending.batchId !== change.batch) {
        // 清单事务可能失败。新一波明细携带原清单重试，已落盘的相同或更新批次由 mergeQuota 忽略。
        pending = { batchId: change.batch, changes: [reset] };
        void enqueue(batch, key, merge(pending.changes));
      }
      if (change.update.kind === 'item') pending.changes.push(structuredClone(change));
    }
  };
}

/** 失效保护原记录，不随旧批次丢弃。握手回退传入握手起点，而不是完成异步检查的时刻。 */
export function scheduleContextInvalidation(runtime: TimelineRuntime, scope: TimelineScope, epoch: number, order: string) {
  const writer = timelineWriter(runtime, epoch);
  if (!writer) return Promise.resolve();
  const batch = batches.get(runtime);
  if (batch?.epoch === epoch) {
    batch.pending = undefined;
    batch.revision++;
  }
  return enqueueTimelineTask(runtime, () => invalidateTimelineSessionContext(scope, order, writer));
}

export function invalidateDisplayContext(runtime: TimelineRuntime): void {
  const scope = runtime.currentScope;
  if (!scope) return;
  void scheduleContextInvalidation(runtime, { ...scope }, currentTimelinePersistenceEpoch(runtime), displayOrder()).catch(() => {});
}
