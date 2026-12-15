import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ServerFrame } from "@/lib/pi-deck/protocol-v2/frames";
import { actionReply, newSessionIsReady, observeNewSession, OPERATION_CONFIRMATION_TIMEOUT_MS, stopStillPending, type ExecutionSnapshot, type PendingSessionAction, type PendingStop } from "./operation-feedback";

export type DisconnectActionsOptions = { preserveSessionNew?: boolean };

/** 复用调用方的 request id 与连接作用域；ref 是同步门禁，state 只负责呈现。 */
export function useSessionActions(onNewSessionReady?: (pending: PendingSessionAction, sessionId: string) => void) {
  const onReadyRef = useRef(onNewSessionReady);
  useLayoutEffect(() => { onReadyRef.current = onNewSessionReady; }, [onNewSessionReady]);
  const [pendingAction, setActionState] = useState<PendingSessionAction | null>(null);
  const pendingActionRef = useRef<PendingSessionAction | null>(null);
  const [stopRequest, setStopState] = useState<PendingStop | null>(null);
  const stopRequestRef = useRef<PendingStop | null>(null);
  const executionRef = useRef<ExecutionSnapshot | null>(null);
  const [canStop, setCanStop] = useState(false);
  const setPendingAction = useCallback((next: PendingSessionAction | null) => {
    pendingActionRef.current = next;
    setActionState(next);
  }, []);
  const setStopRequest = useCallback((next: PendingStop | null) => {
    stopRequestRef.current = next;
    setStopState(next);
  }, []);
  const observeExecution = useCallback((frame: ExecutionSnapshot | null) => {
    executionRef.current = frame;
    setCanStop(Boolean(frame?.group_id || frame?.background_active));
    const stop = stopRequestRef.current;
    if (frame && stop && !stopStillPending(stop, frame)) setStopRequest(null);
  }, [setStopRequest]);
  const receiveAction = useCallback((frame: Extract<ServerFrame, { type: "action_ok" | "action_error" }>) => {
    const previous = pendingActionRef.current;
    const next = actionReply(previous, frame);
    if (previous !== next) {
      setPendingAction(next);
      if (previous && next === null && frame.type === "action_ok" && frame.action === "session_new"
        && newSessionIsReady({ ...previous, targetSessionId: frame.session_id })) onReadyRef.current?.(previous, frame.session_id);
    }
  }, [setPendingAction]);
  const observeSession = useCallback((sessionId: string, dataReady: boolean) => {
    const previous = pendingActionRef.current;
    if (previous?.action !== "session_new" || previous.readySessionId === sessionId && (!dataReady || previous.dataSessionId === sessionId)) return;
    const next = observeNewSession(previous, sessionId, dataReady);
    setPendingAction(next);
    if (next === null) onReadyRef.current?.(previous, sessionId);
  }, [setPendingAction]);
  const disconnectActions = useCallback((options?: DisconnectActionsOptions) => {
    const pending = pendingActionRef.current;
    if (pending && pending.phase !== "unknown" && !(options?.preserveSessionNew && pending.action === "session_new")) {
      setPendingAction({ ...pending, phase: "unknown" });
    }
    observeExecution(null);
    const stop = stopRequestRef.current;
    if (stop && !stop.unknown) setStopRequest({ ...stop, unknown: true });
  }, [observeExecution, setPendingAction, setStopRequest]);
  const resetActions = useCallback(() => {
    setPendingAction(null);
    setStopRequest(null);
    observeExecution(null);
  }, [observeExecution, setPendingAction, setStopRequest]);
  useEffect(() => {
    if (!pendingAction || pendingAction.phase === "unknown") return;
    const requestId = pendingAction.id;
    const timer = window.setTimeout(() => {
      const current = pendingActionRef.current;
      if (current?.id === requestId) setPendingAction({ ...current, phase: "unknown" });
    }, Math.max(0, OPERATION_CONFIRMATION_TIMEOUT_MS - (Date.now() - pendingAction.startedAt)));
    return () => window.clearTimeout(timer);
  }, [pendingAction, setPendingAction]);
  useEffect(() => {
    if (!stopRequest || stopRequest.unknown) return;
    const requestId = stopRequest.id;
    const timer = window.setTimeout(() => {
      const current = stopRequestRef.current;
      if (current?.id === requestId) setStopRequest({ ...current, unknown: true });
    }, Math.max(0, OPERATION_CONFIRMATION_TIMEOUT_MS - (Date.now() - stopRequest.startedAt)));
    return () => window.clearTimeout(timer);
  }, [setStopRequest, stopRequest]);
  return { pendingAction, pendingActionRef, setPendingAction, receiveAction, observeSession, canStop, executionRef, observeExecution, stopRequest, stopRequestRef, setStopRequest, disconnectActions, resetActions };
}
