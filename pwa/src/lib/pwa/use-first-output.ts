import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isQueuedMessage } from "./queued-message-display";
import { USER_MESSAGE_CONFIRMATION_TIMEOUT_MS, type TimelinePending, type TimelineRuntimeChange, type TimelineScope, type TimelineViewItem } from "./timeline-runtime";

type Wait = { scope: TimelineScope; clientRequestId: string; requestId: string; messageId?: string; groupId?: string };
type VisibleScope = Pick<TimelineScope, "deviceId" | "endpointId" | "runtimeInstanceId" | "sessionId" | "channelId">;

function sameVisibleScope(a: VisibleScope, b: VisibleScope | null): b is VisibleScope {
  return b !== null && a.deviceId === b.deviceId && a.endpointId === b.endpointId && a.runtimeInstanceId === b.runtimeInstanceId
    && a.sessionId === b.sessionId && a.channelId === b.channelId;
}

function sameScope(a: TimelineScope, b: TimelineScope | null): boolean {
  return b !== null && sameVisibleScope(a, b) && a.selfSenderRef === b.selfSenderRef;
}

function canWait(pending: TimelinePending): boolean {
  return !pending.scopeInvalid && pending.delivery !== "failed" && pending.delivery !== "unknown_delivery"
    && pending.delivery !== "cancelled" && !isQueuedMessage(pending);
}

export function hasFirstOutput(wait: Wait, displayed: readonly TimelineViewItem[]): boolean {
  const user = wait.messageId === undefined ? undefined : displayed.find((item) => item.kind === "event" && item.event.kind === "user"
    && item.event.session_id === wait.scope.sessionId && wait.messageId === item.event.message_id);
  const group = wait.groupId ?? (user?.kind === "event" ? user.event.group_id : undefined);
  if (!group) return false;
  return displayed.some((item) => {
    if (item.kind === "pending") return false;
    const value = item.kind === "event" ? item.event : item.partial;
    if (value.session_id !== wait.scope.sessionId || value.group_id !== group) return false;
    if (value.kind === "tool" || value.kind === "run_end" || value.kind === "provider_error") return true;
    if (value.kind !== "assistant" && value.kind !== "thinking") return false;
    return value.blocks?.some((block) => block.type === "thinking" || Boolean(block.text.trim()))
      ?? (value.kind === "thinking" || ("delta" in value && Boolean(value.delta?.trim())));
  });
}

/** 立即态只跟踪本端一次已成功提交；不修改投递状态或远端运行状态。 */
export function useFirstOutput() {
  const current = useRef<Wait | null>(null);
  const [wait, setWait] = useState<Wait | null>(null);
  const publish = useCallback((next: Wait | null) => { current.current = next; setWait(next); }, []);
  const end = useCallback(() => { if (current.current) publish(null); }, [publish]);
  const begin = useCallback((scope: TimelineScope, pending: TimelinePending) => {
    if (!canWait(pending) || current.current && sameScope(current.current.scope, scope)) return;
    publish({ scope, clientRequestId: pending.clientRequestId, requestId: pending.requestId, messageId: pending.messageId, groupId: pending.groupId });
  }, [publish]);
  const observe = useCallback((change: TimelineRuntimeChange, scope: TimelineScope | null) => {
    const waiting = current.current;
    if (!waiting) return;
    if (!sameScope(waiting.scope, scope) || change.handledCommand === waiting.clientRequestId) { end(); return; }
    const matches = (value: Pick<Wait, "clientRequestId" | "requestId">) => value.clientRequestId === waiting.clientRequestId && value.requestId === waiting.requestId;
    const pending = change.items.find((item): item is TimelinePending => item.kind === "pending" && matches(item));
    if (pending && !canWait(pending)) { end(); return; }
    const observed = change.observedSends?.find((entry) => matches(entry) && sameScope(entry.scope, scope));
    const messageId = observed?.messageId ?? pending?.messageId ?? waiting.messageId;
    const groupId = observed?.groupId ?? pending?.groupId ?? waiting.groupId;
    if (!pending && messageId === undefined && groupId === undefined) { end(); return; }
    if (messageId !== waiting.messageId || groupId !== waiting.groupId) publish({ ...waiting, messageId, groupId });
  }, [end, publish]);
  const attempt = wait?.requestId;
  useEffect(() => {
    if (!attempt) return;
    const timer = setTimeout(() => { if (current.current?.requestId === attempt) end(); }, USER_MESSAGE_CONFIRMATION_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [attempt, end]);
  return { wait, begin, observe, end };
}

/** 只有显示队列真正发布这个轮次的活动，或当前连接失效，才结束立即态。 */
export function useWaitingForFirstOutput(wait: Wait | null, scope: VisibleScope | null, displayed: readonly TimelineViewItem[], end: () => void): boolean {
  const waiting = wait !== null && sameVisibleScope(wait.scope, scope) && !hasFirstOutput(wait, displayed);
  useLayoutEffect(() => { if (wait && !waiting) end(); }, [end, wait, waiting]);
  return waiting;
}
