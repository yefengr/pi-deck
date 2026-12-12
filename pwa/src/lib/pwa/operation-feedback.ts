import type { ServerFrame } from "@/lib/pi-deck/protocol-v2/frames";
import type { SessionDraftHandoff } from "./session-draft-handoff";
import type { TimelineViewItem } from "./timeline-runtime";

export type OperationAction = "session_new" | "session_compact" | "session_reload" | "model_set" | "thinking_set";
export const OPERATION_CONFIRMATION_TIMEOUT_MS = 30_000;
export type SubmittedCommandDraft = { key: string; version: number; connectionGeneration: number };
export type PendingSessionAction = {
  id: string;
  sessionId: string;
  action: OperationAction;
  phase: "pending" | "accepted" | "unknown";
  startedAt: number;
  requestedThinking?: string;
  targetSessionId?: string;
  readySessionId?: string;
  dataSessionId?: string;
  draftHandoff?: SessionDraftHandoff;
  /** 首次看到未确认的新会话时拍下版本；重新握手不能覆盖。 */
  draftBaselines?: ReadonlyMap<string, { textVersion: number; attachmentTarget: string; attachmentRevision: number }>;
  /** 只有手打 /compact 会根据关联终态结算草稿。 */
  compactDraft?: SubmittedCommandDraft;
  /** 重载回执仅在发起时的连接代次有效，菜单操作不提交草稿。 */
  reloadRequest?: { connectionGeneration: number; draft?: SubmittedCommandDraft };
  /** 仅 /new 交接期间保留当前可见投影，不作为其他会话的缓存。 */
  projection?: TimelineViewItem[];
};
export type PendingStop = { id: string; groupId: string; sessionId: string; leafId: string | null; startedAt: number; unknown: boolean; accepted?: boolean };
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
  tone: "running" | "neutral";
  busy: boolean;
  /** 同一语义状态共用键：不含翻译、计数或回调。 */
  transitionKey?: string;
  exitImmediately?: boolean;
  action?: OperationHintAction;
};
type OperationHintMessages = {
  creatingSession: string; compacting: string;
  compactCancelled: string; compactFailed: string; unknown: string;
  newUnknown: string; configUnknown: string; stopUnknown: string;
  reloadingSession: string; reloadUnknown: string;
};

/** 新建、重载、停止与配置确认的提示；进行中的压缩由时间线负责。 */
export function operationHint(pending: PendingSessionAction | null, stop: PendingStop | null, messages: OperationHintMessages): OperationHint | null {
  if (pending?.action === "session_new" && pending.phase !== "unknown") return { text: messages.creatingSession, tone: "running", busy: true, transitionKey: "operation:new-pending" };
  if (stop?.unknown) return { text: messages.stopUnknown, tone: "neutral", busy: false, transitionKey: "operation:stop-unknown" };
  if (!pending) return null;
  if (pending.action === "session_new") return { text: messages.newUnknown, tone: "neutral", busy: false, transitionKey: "operation:new-unknown" };
  if (pending.action === "session_compact") return pending.phase === "unknown"
    ? { text: messages.unknown, tone: "neutral", busy: false, transitionKey: "operation:compact-unknown" } : null;
  if (pending.action === "session_reload") return pending.phase === "unknown"
    ? { text: messages.reloadUnknown, tone: "neutral", busy: false, transitionKey: "operation:reload-unknown" }
    : { text: messages.reloadingSession, tone: "running", busy: true, transitionKey: "operation:reload-pending" };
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
  if (frame.type === "action_error") return null;
  if (frame.action === "session_reload") return frame.phase === "accepted" ? { ...pending, phase: "accepted" } : null;
  if (frame.action === "session_compact") return frame.phase === "accepted" ? { ...pending, phase: "accepted" } : null;
  if (frame.action !== "session_new") return null;
  if (pending.readySessionId !== undefined && pending.readySessionId !== pending.sessionId && pending.readySessionId !== frame.session_id) return null;
  const next = { ...pending, phase: "accepted" as const, targetSessionId: frame.session_id };
  return newSessionIsReady(next) ? null : next;
}

export function newSessionIsReady(pending: PendingSessionAction): boolean {
  return pending.action === "session_new" && pending.targetSessionId !== undefined
    && pending.readySessionId === pending.targetSessionId && pending.dataSessionId === pending.targetSessionId;
}

export function observeNewSession(pending: PendingSessionAction | null, sessionId: string, dataReady: boolean): PendingSessionAction | null {
  if (pending?.action !== "session_new") return pending;
  const dataSessionId = dataReady || sessionId === pending.dataSessionId ? sessionId : undefined;
  const next = { ...pending, readySessionId: sessionId, dataSessionId };
  return newSessionIsReady(next) ? null : next;
}

export function newSessionBlocksChat(pending: PendingSessionAction | null, currentSessionId?: string | null): boolean {
  if (pending?.action !== "session_new") return false;
  return pending.phase !== "unknown" || !currentSessionId || currentSessionId === pending.sessionId;
}

export function reloadBlocksChat(pending: PendingSessionAction | null): boolean {
  return pending?.action === "session_reload" && pending.phase !== "unknown";
}

/** 重载结果未知只保留提示，不占用后续会话操作。 */
export function blockingSessionAction(pending: PendingSessionAction | null): OperationAction | null {
  return pending?.action === "session_reload" && pending.phase === "unknown" ? null : pending?.action ?? null;
}

/** 停止只针对当前末轮；排队消息及已正式结束的轮次不能成为停止目标。 */
export function currentRunGroup(items: readonly TimelineViewItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === "pending") continue;
    if (item.kind === "partial") return item.partial.group_id;
    if (!item.event.group_id) continue;
    return item.event.kind === "run_end" ? null : item.event.group_id;
  }
  return null;
}

export function stopHasEnded(stop: PendingStop, items: readonly TimelineViewItem[]): boolean {
  return items.some((item) => item.kind === "event" && item.event.kind === "run_end"
    && item.event.session_id === stop.sessionId && item.event.group_id === stop.groupId);
}
