import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from "@pi-air/protocol/session";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Messages } from "@/lib/i18n";
import type { PeerChannel } from "@/lib/pi-air/peer-channel";
import type { ServerFrame } from "@/lib/pi-air/protocol-v2/frames";
import { OPERATION_CONFIRMATION_TIMEOUT_MS, type OperationHint } from "./operation-feedback";

type Channel = Pick<PeerChannel, "channelId" | "closed" | "send">;
type Scope = { channelId: string; sessionId: string; leafId: string | null };
type Waiting = Extract<ServerFrame, { type: "retry_state"; status: "waiting" }> & { deadline: number };
type CancelPhase = "pending" | "accepted" | "forbidden" | "unconfirmed";
type CancelAttempt = { id: string; phase: CancelPhase; timer: ReturnType<typeof setTimeout> };
type Subscription = { channel: Channel; id: string; sessionId: string; revision: number; waiting: Waiting | null; cancel: CancelAttempt | null };
type View = { waiting: Waiting; seconds: number; cancel: CancelPhase | undefined };
type RetryMessages = Messages["agentRetry"];

const MS_PER_SECOND = 1_000;
const REQUEST_ID_PREFIX = "agent-retry:";

function clearCancel(subscription: Subscription) {
  if (subscription.cancel) clearTimeout(subscription.cancel.timer);
  subscription.cancel = null;
}

function secondsLeft(waiting: Waiting): number {
  return Math.max(0, Math.ceil((waiting.deadline - performance.now()) / MS_PER_SECOND));
}

export function useAgentRetry(id: () => string, getCancelScope: (channel: Channel) => Scope | null, messages: RetryMessages) {
  const active = useRef<Subscription | null>(null);
  const [view, setView] = useState<View | null>(null);

  const resetSubscription = useCallback(() => {
    if (active.current) clearCancel(active.current);
    active.current = null;
  }, []);
  useEffect(() => resetSubscription, [resetSubscription]);

  const clear = useCallback(() => {
    resetSubscription();
    setView(null);
  }, [resetSubscription]);

  const publish = useCallback(({ waiting, cancel }: Subscription) => {
    setView(waiting ? { waiting, seconds: secondsLeft(waiting), cancel: cancel?.phase } : null);
  }, []);

  const subscribe = useCallback((channel: Channel, scope: Scope) => {
    clear();
    const subscription = { channel, id: `${REQUEST_ID_PREFIX}${id()}`, sessionId: scope.sessionId, revision: -1, waiting: null, cancel: null };
    // 先绑定再发送，兼容同步到达的快照或旧端协议错误。
    active.current = subscription;
    channel.send({ protocol_version: WIRE_SESSION_VERSION, type: "retry_subscribe", id: subscription.id, channel_id: scope.channelId, session_id: scope.sessionId, leaf_id: scope.leafId });
  }, [clear, id]);

  const settleCancel = useCallback((subscription: Subscription, attempt: CancelAttempt, phase: CancelPhase) => {
    if (active.current !== subscription || subscription.cancel !== attempt || attempt.phase !== "pending") return;
    clearTimeout(attempt.timer);
    attempt.phase = phase;
    publish(subscription);
  }, [publish]);

  const receive = useCallback((frame: ServerFrame, channel: Channel): boolean => {
    const subscription = active.current;
    if (frame.type === "protocol_error") {
      if (!frame.in_reply_to?.startsWith(REQUEST_ID_PREFIX)) return false;
      // 订阅错误和晚到的取消错误不能落入通用会话报错；只有当前取消请求可更新提示。
      if (subscription?.channel === channel && subscription.cancel?.id === frame.in_reply_to) settleCancel(subscription, subscription.cancel, "unconfirmed");
      return true;
    }
    if (frame.type !== "retry_state" && frame.type !== "retry_cancel_result") return false;
    if (subscription?.channel !== channel || frame.target_channel_id !== channel.channelId
      || frame.session_id !== subscription.sessionId || frame.subscription_id !== subscription.id) return true;
    if (frame.type === "retry_state") {
      if (frame.revision <= subscription.revision) return true;
      subscription.revision = frame.revision;
      if (frame.status === "idle" || subscription.waiting?.retry_id !== frame.retry_id || subscription.cancel?.phase === "unconfirmed") clearCancel(subscription);
      subscription.waiting = frame.status === "waiting" ? { ...frame, deadline: performance.now() + frame.remaining_ms } : null;
      publish(subscription);
      return true;
    }
    const attempt = subscription.cancel;
    if (subscription.waiting?.retry_id !== frame.retry_id || !attempt || attempt.id !== frame.in_reply_to || attempt.phase !== "pending") return true;
    if (frame.result === "not_waiting") {
      clearCancel(subscription);
      subscription.waiting = null;
      publish(subscription);
    } else {
      settleCancel(subscription, attempt, frame.result);
    }
    return true;
  }, [publish, settleCancel]);

  const subscriptionId = view?.waiting.subscription_id;
  const retryId = view?.waiting.retry_id;
  const cancel = useCallback(() => {
    const subscription = active.current;
    const current = subscription?.waiting;
    if (!subscription || !current || subscription.id !== subscriptionId || current.retry_id !== retryId
      || !current.can_cancel || !secondsLeft(current) || subscription.cancel || subscription.channel.closed) return;
    const scope = getCancelScope(subscription.channel);
    if (!scope || scope.channelId !== subscription.channel.channelId || scope.sessionId !== subscription.sessionId) return;
    const attempt: CancelAttempt = {
      id: `${REQUEST_ID_PREFIX}${id()}`, phase: "pending",
      timer: setTimeout(() => settleCancel(subscription, attempt, "unconfirmed"), OPERATION_CONFIRMATION_TIMEOUT_MS),
    };
    subscription.cancel = attempt;
    publish(subscription);
    if (!subscription.channel.send({ protocol_version: WIRE_SESSION_VERSION, type: "retry_cancel", id: attempt.id, channel_id: scope.channelId, session_id: scope.sessionId,
      leaf_id: scope.leafId, subscription_id: subscription.id, retry_id: current.retry_id })) settleCancel(subscription, attempt, "unconfirmed");
  }, [getCancelScope, id, publish, retryId, settleCancel, subscriptionId]);

  const waiting = view?.waiting;
  useEffect(() => {
    if (!waiting) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const seconds = secondsLeft(waiting);
      setView((current) => current?.waiting === waiting && current.seconds !== seconds ? { ...current, seconds } : current);
      if (seconds > 0) timer = setTimeout(tick, Math.max(1, waiting.deadline - performance.now() - (seconds - 1) * MS_PER_SECOND));
    };
    tick();
    return () => clearTimeout(timer);
  }, [waiting]);

  let hint: OperationHint | null = null;
  if (view && view.seconds > 0) {
    const { waiting, seconds, cancel: phase } = view;
    const feedback = phase === "forbidden" ? messages.forbidden : phase === "unconfirmed" ? messages.unconfirmed : null;
    const transitionKey = phase ? `agent-retry:cancel-${phase}` : waiting.can_cancel ? "agent-retry:cancelable" : "agent-retry:waiting";
    hint = {
      text: feedback ?? messages.waitingPrefix(waiting.attempt, waiting.max_attempts),
      countdown: feedback ? undefined : { seconds, suffix: messages.secondsSuffix },
      tone: feedback ? "neutral" : "running", busy: !feedback, transitionKey,
      action: waiting.can_cancel && (!phase || phase === "pending") ? { label: messages.cancel, onAction: cancel, disabled: phase === "pending" } : undefined };
  }
  return { clear, subscribe, receive, hint };
}
