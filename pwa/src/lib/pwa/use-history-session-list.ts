import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { listTimelineSessions, type TimelineSessionSummary } from "./timeline-store";

type UseHistorySessionListOptions = {
  deviceId: string | null;
  allDevices?: boolean;
  pairingScope?: string;
  onError: (message: string) => void;
  onSessionsLoaded: (sessions: TimelineSessionSummary[]) => void;
};

type HistorySessionList = {
  historySessions: TimelineSessionSummary[];
  historyReady: boolean;
  historyListStatus: "idle" | "loading" | "success" | "error";
  refreshHistory: () => Promise<void>;
  invalidateHistoryList: () => void;
};

/** Keeps local history reads scoped to the computer that started them. */
export function useHistorySessionList({ deviceId, allDevices = false, pairingScope, onError, onSessionsLoaded }: UseHistorySessionListOptions): HistorySessionList {
  const scope = allDevices ? pairingScope ?? "all" : deviceId;
  const [loaded, setLoaded] = useState<{ scope: string; sessions: TimelineSessionSummary[] }>();
  const [readState, setReadState] = useState<{ deviceId: string | null; status: HistorySessionList["historyListStatus"] }>({ deviceId: null, status: "idle" });
  const scopeRef = useRef(scope);
  const requestGenerationRef = useRef(0);
  const mountedRef = useRef(false);
  const onErrorRef = useRef(onError);
  const onSessionsLoadedRef = useRef(onSessionsLoaded);
  useLayoutEffect(() => {
    requestGenerationRef.current += 1;
    scopeRef.current = scope;
  }, [scope]);
  useLayoutEffect(() => {
    onErrorRef.current = onError;
    onSessionsLoadedRef.current = onSessionsLoaded;
  }, [onError, onSessionsLoaded]);

  const invalidateHistoryList = useCallback(() => {
    requestGenerationRef.current += 1;
  }, []);

  const refreshHistory = useCallback(async () => {
    const requestedDeviceId = scope;
    // 切换数据范围后不再采纳原查询的结果。
    if (requestedDeviceId !== scopeRef.current) return;
    const requestGeneration = ++requestGenerationRef.current;
    const isCurrentRequest = () => mountedRef.current
      && requestGeneration === requestGenerationRef.current
      && requestedDeviceId === scopeRef.current;

    await Promise.resolve();
    if (!isCurrentRequest()) return;
    if (!requestedDeviceId) {
      setLoaded(undefined);
      setReadState({ deviceId: null, status: "idle" });
      return;
    }
    setReadState({ deviceId: requestedDeviceId, status: "loading" });
    try {
      const sessions = await listTimelineSessions(allDevices ? undefined : requestedDeviceId);
      if (!isCurrentRequest()) return;
      setLoaded({ scope: requestedDeviceId, sessions });
      setReadState({ deviceId: requestedDeviceId, status: "success" });
      onSessionsLoadedRef.current(sessions);
    } catch {
      if (isCurrentRequest()) {
        setReadState({ deviceId: requestedDeviceId, status: "error" });
        onErrorRef.current("Could not read saved conversations.");
      }
    }
  }, [allDevices, scope]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestGenerationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => { void refreshHistory(); }, 0);
    return () => window.clearTimeout(timer);
  }, [refreshHistory]);

  const historySessions = useMemo(
    () => loaded?.scope !== scope ? [] : allDevices ? loaded.sessions : loaded.sessions.filter((session) => session.deviceId === deviceId),
    [allDevices, deviceId, loaded, scope],
  );

  const historyListStatus = !scope ? "idle" : readState.deviceId !== scope ? "loading" : readState.status;
  return { historySessions, historyReady: loaded?.scope === scope, historyListStatus, refreshHistory, invalidateHistoryList };
}
