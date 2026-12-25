import type { ServerFrame } from "@/lib/pi-deck/protocol-v2/frames";
import type { TimelineViewItem } from "./timeline-runtime";
import type { MessageWithdrawRequest } from "./message-withdraw";

export type OperationAction = "session_compact" | "session_reload" | "model_set" | "thinking_set" | "session_message_withdraw";
export const OPERATION_CONFIRMATION_TIMEOUT_MS = 30_000;
export type SubmittedCommandDraft = { key: string; version: number; connectionGeneration: number };
export type PendingSessionAction = {
  id: string;
  sessionId: string;
  action: OperationAction;
  phase: "pending" | "accepted" | "unknown";
  startedAt: number;
  requestedThinking?: string;
  /** 只有手打 /compact 会根据关联终态结算草稿。 */
  compactDraft?: SubmittedCommandDraft;
  /** 重载回执仅在发起时的连接代次有效，菜单操作不提交草稿。 */
  reloadRequest?: { connectionGeneration: number; draft?: SubmittedCommandDraft };
  withdrawRequest?: MessageWithdrawRequest;
};
export type PendingStop = { id: string; groupId?: string; sessionId: string; leafId: string | null; startedAt: number; unknown: boolean; accepted?: boolean };
export type CompactionActivity = { sessionId: string; status: "running" | "completed" | "failed" | "cancelled" | "unknown" };
/** 本地、不持久化的时间线提示；afterSeq 为发生时的最后一条正式记录。 */
export type CompactionNotice = { id: string; sessionId: string; afterSeq: number; kind: "failed" | "cancelled" | "unknown" };

/** 输入区提示行的文字操作（如连接问题的「立即重试」）。 */
export type OperationHintAction = { label: string; onAction: () => void; disabled?: boolean };
/** 输入区提示行：进行中的操作只由旋转图标表达，文字保持中性色。 */
export type OperationHint = {
  text: string;
  /** 追加在提示文字之后，窄屏只省略前文，保留剩余秒数和单位。 */
  countdown?: { seconds: number; suffix: string };
  tone: "running" | "neutral" | "error" | "warning";
  busy: boolean;
  /** 同一语义状态共用键：不含翻译、计数或回调。 */
  transitionKey?: string;
  exitImmediately?: boolean;
  action?: OperationHintAction;
};
type OperationHintMessages = {
  compacting: string;
  compactCancelled: string; compactFailed: string; unknown: string;
  configUnknown: string; stopUnknown: string;
  reloadingSession: string; reloadUnknown: string;
  withdrawingMessage: string; withdrawUnknown: string;
};

/** 重载、停止与配置确认的提示；进行中的压缩由时间线负责。 */
export function operationHint(pending: PendingSessionAction | null, stop: PendingStop | null, messages: OperationHintMessages): OperationHint | null {
  if (stop?.unknown) return { text: messages.stopUnknown, tone: "neutral", busy: false, transitionKey: "operation:stop-unknown" };
  if (!pending) return null;
  if (pending.action === "session_compact") return pending.phase === "unknown"
    ? { text: messages.unknown, tone: "neutral", busy: false, transitionKey: "operation:compact-unknown" } : null;
  if (pending.action === "session_reload") return pending.phase === "unknown"
    ? { text: messages.reloadUnknown, tone: "neutral", busy: false, transitionKey: "operation:reload-unknown" }
    : { text: messages.reloadingSession, tone: "running", busy: true, transitionKey: "operation:reload-pending" };
  if (pending.action === "session_message_withdraw") return pending.phase === "unknown"
    ? { text: messages.withdrawUnknown, tone: "neutral", busy: false, transitionKey: "operation:withdraw-unknown" }
    : { text: messages.withdrawingMessage, tone: "running", busy: true, transitionKey: "operation:withdraw-pending" };
  if ((pending.action === "model_set" || pending.action === "thinking_set") && pending.phase === "unknown") {
    return { text: messages.configUnknown, tone: "neutral", busy: false, transitionKey: "operation:config-unknown" };
  }
  return null;
}

/** 压缩终态种类；文案在渲染时按当前语言取，切换语言不需要重建提示。 */
export function compactionTerminalKind(activity: CompactionActivity | null): CompactionNotice["kind"] | null {
  if (!activity) return null;
  return activity.status === "failed" || activity.status === "cancelled" || activity.status === "unknown" ? activity.status : null;
}

export function actionReply(pending: PendingSessionAction | null, frame: Extract<ServerFrame, { type: "action_ok" | "action_error" }>): PendingSessionAction | null {
  if (!pending || frame.in_reply_to !== pending.id || frame.action !== pending.action) return pending;
  if (pending.action === "session_reload" && (pending.phase === "unknown" || (frame.type === "action_ok" && frame.action === "session_reload" && frame.session_id !== pending.sessionId))) return pending;
  if (pending.action === "session_message_withdraw") {
    const request = pending.withdrawRequest;
    if (!request || request.completed || pending.phase === "unknown" || frame.target_channel_id !== request.channelId) return pending;
    if (frame.type === "action_error") return null;
    if (frame.action !== "session_message_withdraw" || frame.session_id !== request.sessionId || frame.message_id !== request.messageId) return pending;
    if (frame.phase === "cancelled") return null;
    // completed 和 reset 是两帧；结果已消费，但新分支尚不可写。
    return { ...pending, phase: "accepted", withdrawRequest: frame.phase === "completed" ? { ...request, completed: true } : request };
  }
  if (frame.type === "action_error") return null;
  if (frame.action === "session_reload") return frame.phase === "accepted" ? { ...pending, phase: "accepted" } : null;
  if (frame.action === "session_compact") return frame.phase === "accepted" ? { ...pending, phase: "accepted" } : null;
  return null;
}

export function reloadBlocksChat(pending: PendingSessionAction | null): boolean {
  return pending?.action === "session_reload" && pending.phase !== "unknown";
}

export function withdrawBlocksChat(pending: PendingSessionAction | null, connectionGeneration?: number): boolean {
  return pending?.action === "session_message_withdraw" && (pending.phase !== "unknown" || pending.withdrawRequest?.completed === true
    || (connectionGeneration !== undefined && pending.withdrawRequest?.connectionGeneration === connectionGeneration));
}

/** 重载、撤回结果未知只保留提示，不占用后续会话操作。 */
export function blockingSessionAction(pending: PendingSessionAction | null): OperationAction | null {
  if (pending?.phase === "unknown" && (pending.action === "session_reload" || (pending.action === "session_message_withdraw" && !withdrawBlocksChat(pending)))) return null;
  return pending?.action ?? null;
}

export type ExecutionSnapshot = Extract<ServerFrame, { type: "session_ready" | "execution_state" }>;

/** 握手重新确认实际状态；上一轮的等待不跟到新回复或仅剩的后台执行。 */
export function stopStillPending(stop: PendingStop, frame: ExecutionSnapshot): boolean {
  return frame.type === "execution_state" && !stop.unknown && stop.sessionId === frame.session_id
    && stop.groupId === frame.group_id && (frame.group_id !== undefined || frame.background_active);
}

export function stopHasEnded(stop: PendingStop, items: readonly TimelineViewItem[]): boolean {
  return items.some((item) => item.kind === "event" && item.event.kind === "run_end"
    && item.event.session_id === stop.sessionId && item.event.group_id === stop.groupId);
}
