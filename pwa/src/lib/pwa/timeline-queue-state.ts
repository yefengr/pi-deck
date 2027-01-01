import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from "@pi-air/protocol/session";
import { MAX_ID_CHARS, MAX_QUEUED_MESSAGES } from "../pi-air/protocol-v2/schema";
import type { ClientFrame, ServerFrame } from "../pi-air/protocol-v2/frames";
import type { QueuedCancellation, TimelinePending, TimelineRuntimeChange, TimelineScope } from "./timeline-runtime";
import type { QueueItem } from "./timeline-queue-snapshot";

type QueueResult = Extract<ServerFrame, { type: "queued_message_result" }>;
type Row = { item: QueueItem; view: TimelinePending; local: boolean };
type Operation = { row: Row; action: "insert" | "cancel"; requestedAt: number; leafId: string | null };
type Outcome = Pick<TimelineRuntimeChange, "cancelledQueued" | "queueError">;

// 队列的内部键永远不落在合法 client_request_id 的值域内，也绝不用于私有查账。
function sharedView(item: QueueItem): TimelinePending {
  const key = `queue:${item.id}`.padStart(MAX_ID_CHARS + 1, "~");
  return { kind: "pending", id: `queue:${item.id}`, clientRequestId: key, requestId: key,
    senderRef: item.sender_ref, text: item.text, createdAt: item.created_at, delivery: "accepted" };
}

export function clearQueueAction(view: TimelinePending): void {
  delete view.queuedAction;
  delete view.queuedActionRequestId;
  delete view.insertionStatus;
  delete view.insertionRequestedAt;
  delete view.insertionNoticeDismissed;
}

function leave(view: TimelinePending): void {
  view.queued = false;
  view.cancelable = false;
  delete view.insertable;
  delete view.queueExpected;
}

export function markInsertionUnconfirmed(view: TimelinePending): void {
  view.insertionStatus = "unconfirmed";
  view.cancelable = false;
  delete view.queuedAction;
}

/** 共享行与操作只在当前订阅有效。私有投递由 Runtime 独立持有，只有精确关联时才复用其展示对象。 */
export class TimelineQueue {
  private rows = new Map<string, Row>();
  private readonly operations = new Map<string, Operation>();
  private readonly notices = new Map<string, TimelinePending>();
  private readonly restores = new Map<string, TimelinePending>();
  private readonly withdrawn = new WeakSet<TimelinePending>();
  private readonly settledRequests = new Set<string>();
  private readonly settledTargets = new Set<string>();
  private identity?: string;

  attach(scope: TimelineScope): void {
    const identity = JSON.stringify([scope.deviceId, scope.endpointId, scope.runtimeInstanceId, scope.sessionId, scope.selfSenderRef]);
    if (identity !== this.identity) {
      this.settledRequests.clear();
      this.settledTargets.clear();
      this.restores.clear();
    }
    this.identity = identity;
  }

  disconnect(clear = false): void {
    for (const { view } of this.rows.values()) leave(view);
    for (const { row: { view } } of this.operations.values()) {
      if (view.insertionStatus) markInsertionUnconfirmed(view);
      delete view.queuedAction;
      delete view.queuedActionRequestId;
    }
    this.operations.clear();
    this.notices.clear();
    this.rows.clear();
    if (clear) {
      this.identity = undefined;
      this.restores.clear();
      this.settledRequests.clear();
      this.settledTargets.clear();
    }
  }

  lock(): void {
    for (const { view } of this.rows.values()) view.cancelable = false;
  }

  /** 正式关联或原投递终态可能先于一份仍在传输的旧队列。直到下一份快照不含该项前禁止复活。 */
  settle(view: TimelinePending): void {
    this.settledRequests.add(view.clientRequestId);
    if (view.queueId) this.retire(view.queueId);
    leave(view);
    clearQueueAction(view);
  }

  private retire(target: string): void {
    this.settledTargets.add(target);
    this.rows.delete(target);
    this.notices.delete(target);
  }

  replace<T extends TimelinePending>(items: QueueItem[], scope: TimelineScope, findLocal: (key: string) => T | undefined,
    bind: (pending: T) => void, missing: (pending: T) => void): void {
    const next = new Map<string, Row>();
    const presentRequests = new Set<string>();
    const presentTargets = new Set<string>();
    for (const item of items) {
      const request = item.sender_ref === scope.selfSenderRef ? item.client_request_id : undefined;
      if (request) presentRequests.add(request);
      presentTargets.add(item.id);
      if (this.settledTargets.has(item.id) || (request && this.settledRequests.has(request))) continue;
      const local = request ? findLocal(request) : undefined;
      if (local && (local.messageId || local.delivery === "cancelled" || this.withdrawn.has(local)
        || (local.queueId && local.queueId !== item.id))) continue;
      const operation = [...this.operations.values()].find(candidate => candidate.row.item.id === item.id);
      const view = local ?? operation?.row.view ?? sharedView(item);
      if (!operation) clearQueueAction(view);
      if (local) bind(local);
      this.notices.delete(item.id);
      view.queued = true;
      view.queueId = item.id;
      view.text = item.text;
      view.attachmentCount = item.attachment_count;
      view.cancelable = !operation && item.editable;
      view.insertable = item.insertable;
      delete view.queueExpected;
      next.set(item.id, { view, item, local: Boolean(local) });
    }
    for (const { view, item, local } of this.rows.values()) {
      if (next.has(item.id)) continue;
      leave(view);
      if (local) {
        const pending = findLocal(view.clientRequestId);
        if (pending === view) missing(pending);
      } else if (view.insertionStatus) this.notices.set(item.id, view);
    }
    for (const key of this.settledRequests) if (!presentRequests.has(key)) this.settledRequests.delete(key);
    for (const key of this.settledTargets) if (!presentTargets.has(key)) this.settledTargets.delete(key);
    this.rows = next;
  }

  project(local: TimelinePending[]): TimelinePending[] {
    const queue = [...this.rows.values()].map(row => row.view);
    const privateRows = local.filter(view => !view.queued && !this.restores.has(view.clientRequestId));
    return [...queue, ...privateRows, ...this.notices.values(), ...this.restores.values()];
  }

  hidden(view: TimelinePending): boolean { return this.withdrawn.has(view); }

  prepare(scope: TimelineScope, key: string, action: Operation["action"], id: string, groupId?: string): ClientFrame | null {
    const row = [...this.rows.values()].find(({ view }) => view.clientRequestId === key);
    if (!row || !row.view.cancelable || row.view.queuedAction || row.view.insertionStatus || row.view.messageId
      || row.view.delivery === "unknown_delivery" || this.operations.size >= MAX_QUEUED_MESSAGES) return null;
    const base = { protocol_version: WIRE_SESSION_VERSION, id, channel_id: scope.channelId, session_id: scope.sessionId,
      leaf_id: scope.leafId, target_id: row.item.id };
    const requestedAt = Date.now();
    let frame: ClientFrame;
    if (action === "insert") {
      if (!groupId || !row.item.insertable || row.item.attachment_count) return null;
      frame = { ...base, type: "queued_message_steer", group_id: groupId };
      row.view.insertionStatus = "waiting";
      row.view.insertionRequestedAt = requestedAt;
    } else frame = { ...base, type: "queued_message_clear" };
    row.view.queuedAction = action;
    row.view.queuedActionRequestId = id;
    this.operations.set(id, { action, row, requestedAt, leafId: scope.leafId });
    return frame;
  }

  release(id: string): void {
    const operation = this.operations.get(id);
    if (!operation) return;
    this.operations.delete(id);
    this.notices.delete(operation.row.item.id);
    clearQueueAction(operation.row.view);
  }

  get oldestOperationAt(): number | undefined {
    return this.operations.values().next().value?.requestedAt;
  }

  expireInsertions(cutoff: number): void {
    for (const { requestedAt, row: { view } } of this.operations.values()) {
      if (requestedAt <= cutoff && view.insertionStatus === "waiting") markInsertionUnconfirmed(view);
    }
  }

  dismiss(view: TimelinePending): void {
    if (view.insertionStatus !== "unconfirmed") return;
    if (view.queueId && this.rows.has(view.queueId)) {
      // 只能忽略提示，不能隐藏电脑仍列出的等待项。重新同步前不允许重复操作。
      delete view.insertionStatus;
      delete view.insertionRequestedAt;
      view.cancelable = false;
      return;
    }
    view.insertionNoticeDismissed = true;
    if (view.queueId) this.notices.delete(view.queueId);
  }

  fail(id: string, queueError: NonNullable<Outcome["queueError"]>): Outcome | undefined {
    const operation = this.operations.get(id);
    if (!operation) return;
    this.operations.delete(id);
    const { row: { item, view }, action } = operation;
    if (queueError === "unknown_delivery" && action === "insert" && view.insertionStatus) {
      markInsertionUnconfirmed(view);
      delete view.queuedActionRequestId;
    } else {
      clearQueueAction(view);
      this.notices.delete(item.id);
      view.cancelable = queueError === "not_applied" && this.rows.get(item.id)?.item.editable === true;
    }
    return { queueError };
  }

  receive(frame: QueueResult): Outcome {
    const id = frame.in_reply_to;
    const operation = this.operations.get(id);
    // 回包复述请求的 leaf；本地 tip 可能已被新的正式事件推进。
    if (!operation || frame.target_id !== operation.row.item.id || frame.leaf_id !== operation.leafId) return {};
    if (frame.status === "not_applied" || frame.status === "unknown_delivery") return this.fail(id, frame.status)!;
    if ((frame.status === "cancelled") !== (operation.action === "cancel")) return {};
    const { item, view, local } = operation.row;
    this.release(id);
    if (frame.status !== "cancelled") {
      // 交给 Pi 不等于已产生正式消息；仍在最近快照中的行保持只读，等出队快照或原回执。
      this.settledTargets.add(item.id);
      if (local && !view.messageId) view.lastEvidenceAt = Date.now();
      view.cancelable = false;
      return {};
    }
    if (view.messageId) return {};
    this.retire(item.id);
    leave(view);
    // 正文来自点击时的完整快照；原发送端的附件和投递回执均不能成为本窗的草稿凭据。
    const cancellation: QueuedCancellation = { requestId: id, clientRequestId: view.clientRequestId, text: item.text,
      ...(frame.attachments && { uploadScope: frame.attachments.upload_scope, attachments: frame.attachments.items }) };
    if (local) this.withdrawn.add(view);
    this.restores.set(view.clientRequestId, { kind: "pending", id: `cancelled:${id}`, requestId: id,
      clientRequestId: view.clientRequestId, createdAt: item.created_at, delivery: "cancelled", text: item.text,
      attachments: cancellation.attachments, attachmentCount: item.attachment_count, queued: false, cancelable: false });
    return { cancelledQueued: [cancellation] };
  }

  confirm(ids: readonly string[]): void {
    for (const id of ids) this.restores.delete(id);
  }
}
