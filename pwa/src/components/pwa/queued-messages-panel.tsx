import { useEffect, useLayoutEffect, useRef } from "react";
import { QueuedMessages, type QueuedMessageView } from "./queued-messages";
import type { UploadPresentation } from "./user-message";
import type { QueuedRestoreView } from "./use-queued-restore";
import { useI18n, type Messages } from "@/lib/i18n";
import type { PeerChannel } from "@/lib/pi-deck/peer-channel";
import { QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS, type TimelinePending, type TimelineRuntime, type TimelineRuntimeChange, type TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { isQueuedMessage } from "@/lib/pwa/queued-message-display";

export { isQueuedMessage };

/** 排队区单行的展示状态：只由 pending 字段推导，正式排队区与开发展厅共用，保证两处显示一致。 */
export function queuedMessageView(item: TimelinePending, q: Messages["queued"]): QueuedMessageView {
  const status = item.insertionStatus === "unconfirmed" ? q.unconfirmed
    : item.insertionStatus === "waiting" ? q.inserting
      : item.delivery === "unknown_delivery" ? q.waitingReconnect
        : item.queuedAction === "cancel" ? q.cancelling
          : item.queueId ? q.queued : q.sending;
  return {
    id: item.clientRequestId,
    text: item.text,
    images: item.images,
    attachments: item.attachments,
    attachmentCount: item.attachmentCount,
    status,
    ...(status === q.queued ? { waiting: true } : {}),
    ...(status === q.inserting || status === q.cancelling || status === q.sending ? { pending: true } : {}),
    ...(item.insertionStatus === "unconfirmed" ? { notice: q.unconfirmedNotice, attention: true, dismissible: true } : {}),
    canManage: item.insertionStatus === undefined && item.cancelable === true && item.delivery !== "unknown_delivery",
    canInsert: item.insertable,
    busy: item.queuedAction !== undefined || item.insertionStatus !== undefined,
  };
}

function nearestInsertionDeadline(items: TimelineViewItem[]): number | null {
  let deadline: number | null = null;
  for (const item of items) {
    if (item.kind !== "pending" || item.insertionStatus !== "waiting" || item.insertionRequestedAt === undefined) continue;
    const candidate = item.insertionRequestedAt + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS;
    deadline = deadline === null ? candidate : Math.min(deadline, candidate);
  }
  return deadline;
}

type QueuedMessagesPanelProps = {
  items: TimelineViewItem[];
  upload?: UploadPresentation;
  isOnline: boolean;
  /** Pi 是否正在运行：插入要等本轮下一个边界才开始，运行期间不判定未确认。 */
  isWorking?: boolean;
  runtimeRef: { current: TimelineRuntime };
  channelRef: { current: PeerChannel | null };
  applyChange: (change: TimelineRuntimeChange) => void;
  onError: (message: string) => void;
  insertionGroupId?: string;
  getInsertionGroupId?: () => string | undefined;
  onPrepareCancel?: (item: TimelinePending) => ((requestId: string) => void) | null;
  onCancelNotSent?: (requestId: string) => void;
  restores?: QueuedRestoreView[];
  onRestore?: (id: string) => void;
  onDiscardRestore?: (id: string) => void;
  /** React 提交后的排队成员快照，使用原始 pending.id，包含折叠项。 */
  onCommit?: (ids: ReadonlySet<string>) => void;
  onActiveChange?: (active: boolean) => void;
};

export function QueuedMessagesPanel({ items, upload, isOnline, isWorking = false, runtimeRef, channelRef, applyChange, onError, onCommit, onActiveChange,
  insertionGroupId, getInsertionGroupId, onPrepareCancel, onCancelNotSent, restores, onRestore, onDiscardRestore }: QueuedMessagesPanelProps) {
  const q = useI18n().t.queued;
  const queued = items.filter(isQueuedMessage).filter((item) => !item.insertionNoticeDismissed);
  // 在渲染时复制 ID，提交时不再读取可能已被 Runtime 原位修改的对象。
  const queuedIds = new Set(queued.map((item) => item.id));
  useLayoutEffect(() => { onCommit?.(queuedIds); });
  useLayoutEffect(() => () => { onCommit?.(new Set()); }, [onCommit]);
  const wasWorkingRef = useRef(isWorking);
  const runEndedAtRef = useRef<number | null>(null);
  useEffect(() => {
    if (isWorking) wasWorkingRef.current = true;
    else if (wasWorkingRef.current) {
      wasWorkingRef.current = false;
      runEndedAtRef.current = Date.now();
    }
  }, [isWorking]);
  useEffect(() => {
    if (isWorking) return;
    const requested = nearestInsertionDeadline(items);
    if (requested === null) return;
    // 运行结束后再给完整确认窗口：长回复可能超过固定时长，本轮结束时插入才会开始。
    const deadline = Math.max(requested, (runEndedAtRef.current ?? 0) + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS);
    const now = Date.now();
    if (deadline <= now) {
      applyChange(runtimeRef.current.expireQueuedInsertions(now));
      return;
    }
    const timer = window.setTimeout(() => applyChange(runtimeRef.current.expireQueuedInsertions()), deadline - now);
    return () => window.clearTimeout(timer);
  }, [applyChange, isWorking, items, runtimeRef]);

  const act = (requestId: string, action: "insert" | "cancel") => {
    const runtime = runtimeRef.current;
    const channel = channelRef.current;
    if (!isOnline || !channel) return;
    // 点击必须作用于画面显示的那一轮，不能用刚到达、还没呈现的下一轮替代。
    if (action === "insert" && (!insertionGroupId || getInsertionGroupId?.() !== insertionGroupId)) return;
    const item = queued.find(candidate => candidate.clientRequestId === requestId);
    if (!item) return;
    const register = action === "cancel" ? onPrepareCancel?.(item) : undefined;
    if (register === null) return;
    const prepared = runtime.actOnQueued(requestId, action, action === "insert" ? insertionGroupId : undefined);
    if (!prepared) return;
    register?.(prepared.frame.id);
    // Runtime 同步锁定，阻止同一次渲染内的连点；发送失败才释放。
    applyChange(prepared.change);
    if (channel.send(prepared.frame)) return;
    if (action === "cancel") onCancelNotSent?.(prepared.frame.id);
    applyChange(runtime.releaseQueuedAction(prepared.frame.id));
    onError(q.sendFailed);
  };
  return <QueuedMessages
    items={queued.map((item) => ({ ...queuedMessageView(item, q), canInsert: Boolean(insertionGroupId && item.insertable) }))}
    upload={upload}
    restores={restores}
    onRestore={onRestore}
    onDiscardRestore={onDiscardRestore}
    isOnline={isOnline}
    onActiveChange={onActiveChange}
    onInsert={(requestId) => act(requestId, "insert")}
    onCancel={(requestId) => act(requestId, "cancel")}
    onDismissNotice={(requestId) => applyChange(runtimeRef.current.dismissQueuedInsertionNotice(requestId))}
  />;
}
