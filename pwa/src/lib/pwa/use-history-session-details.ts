import { useCallback, useEffect, useRef } from "react";
import type { PeerChannel } from "@/lib/pi-deck/peer-channel";
import { getPwaDatabase, makePwaDeviceId, type PwaEndpointRecord } from "./db";
import type { TimelineRuntime, TimelineScope } from "./timeline-runtime";
import { makeTimelineScopeId, saveTimelineSessionName, type TimelineScope as PersistedTimelineScope } from "./timeline-store";
import { currentTimelinePersistenceEpoch, timelineWriter } from "./timeline-persistence";
import { safeText } from "./safe-display";
import type { HistoryWriter } from "./history-cache-record";

type MutableRef<T> = { current: T };
type Options = {
  endpoint: PwaEndpointRecord | null;
  runtimeRef: MutableRef<TimelineRuntime>;
  channelRef: MutableRef<PeerChannel | null>;
  helloRequestRef: MutableRef<string | null>;
  onSaved: () => Promise<void>;
  onError: (message: string) => void;
};

/** 发现元数据只提供诊断信息，真正的会话名只接受会话或控制层报告。 */
export function useHistorySessionDetails({ endpoint, runtimeRef, channelRef, helloRequestRef, onSaved, onError }: Options) {
  const endpointRef = useRef(endpoint);
  const callbacksRef = useRef({ onSaved, onError });
  const epochRef = useRef(0);
  const pendingRef = useRef(Promise.resolve());
  const scheduledDetailsRef = useRef(new WeakMap<HistoryWriter, string>());

  useEffect(() => { callbacksRef.current = { onSaved, onError }; }, [onSaved, onError]);

  const rememberSessionDetails = useCallback((scope: TimelineScope) => {
    const current = endpointRef.current;
    if (!current?.online || current.deviceId !== scope.deviceId || current.endpointId !== scope.endpointId
      || current.runtimeInstanceId !== scope.runtimeInstanceId || channelRef.current?.channelId !== scope.channelId
      || helloRequestRef.current !== null) return;
    const model = safeText(current.model?.trim());
    const thinking = safeText(current.thinking?.trim());
    if (!model && !thinking) return;
    const runtime = runtimeRef.current;
    const liveEpoch = currentTimelinePersistenceEpoch(runtime);
    const writer = timelineWriter(runtime, liveEpoch);
    const write = writer?.display;
    if (!writer || !write || writer.target?.id !== makeTimelineScopeId(scope)
      || writer.target.runtimeInstanceId !== scope.runtimeInstanceId || writer.target.channelId !== scope.channelId) return;
    const signature = JSON.stringify([model, thinking]);
    if (scheduledDetailsRef.current.get(writer) === signature) return;
    scheduledDetailsRef.current.set(writer, signature);
    const epoch = epochRef.current;
    const valid = () => epoch === epochRef.current && runtime === runtimeRef.current && currentTimelinePersistenceEpoch(runtime) === liveEpoch
      && runtime.currentScope?.sessionId === scope.sessionId && runtime.currentScope.channelId === scope.channelId
      && runtime.currentScope.deviceId === scope.deviceId && runtime.currentScope.endpointId === scope.endpointId
      && runtime.currentScope.runtimeInstanceId === scope.runtimeInstanceId
      && channelRef.current?.channelId === scope.channelId && !channelRef.current.closed && helloRequestRef.current === null
      && endpointRef.current?.online === true && endpointRef.current.runtimeInstanceId === scope.runtimeInstanceId
      && endpointRef.current.deviceId === scope.deviceId && endpointRef.current.endpointId === scope.endpointId;
    pendingRef.current = pendingRef.current.then(async () => {
      // 已有运行状态不等于确认过模型；清除过的字段即使当前为空也不能用发现信息补回。
      const result = await write((row, pairedAt) => {
        const meta = row.displayMeta;
        const id = row.modelDisplay?.modelId;
        const fillModel = model && !row.model && !id && !meta?.modelOrder;
        const matches = !current.model?.trim() || fillModel || (model && (model === row.model || model === id));
        const fillThinking = thinking && !row.thinking && !meta?.thinkingOrder && matches;
        if (!fillModel && !fillThinking) return row;
        return { ...row, displayMeta: meta ?? { pairedAt }, ...(fillModel && { model }), ...(fillThinking && { thinking }) };
      }, valid);
      if (result === "failed") throw new Error("Could not update local history.");
      if (result === "invalid" && scheduledDetailsRef.current.get(writer) === signature) scheduledDetailsRef.current.delete(writer);
      if (result === "committed" && valid()) await callbacksRef.current.onSaved();
    }).catch(() => {
      if (epoch !== epochRef.current) return;
      if (scheduledDetailsRef.current.get(writer) === signature) scheduledDetailsRef.current.delete(writer);
      callbacksRef.current.onError("Could not update local history.");
    });
  }, [channelRef, helloRequestRef, runtimeRef]);

  useEffect(() => {
    endpointRef.current = endpoint;
    const scope = runtimeRef.current.currentScope;
    if (scope) rememberSessionDetails(scope);
  }, [endpoint, runtimeRef, rememberSessionDetails]);

  const rememberSessionName = useCallback((scope: PersistedTimelineScope, name: string | undefined, isCurrent: () => boolean) => {
    const epoch = epochRef.current;
    const key = makeTimelineScopeId(scope);
    const generation = getPwaDatabase().sessions.get(key).then(row => row?.cacheGeneration).catch(() => undefined);
    pendingRef.current = pendingRef.current.then(async () => {
      const expected = await generation;
      if (!expected || epoch !== epochRef.current || !isCurrent()) return;
      const db = getPwaDatabase();
      await db.transaction("rw", [db.devices, db.sessions], async () => {
        if (!await db.devices.get(makePwaDeviceId(scope.deviceId)) || (await db.sessions.get(key))?.cacheGeneration !== expected || !isCurrent()) return;
        await saveTimelineSessionName(scope, name);
      });
      if (epoch === epochRef.current) await callbacksRef.current.onSaved();
    }).catch(() => {
      if (epoch === epochRef.current) callbacksRef.current.onError("Could not update local history.");
    });
  }, []);

  const invalidateSessionDetails = useCallback(async () => {
    epochRef.current += 1;
    scheduledDetailsRef.current = new WeakMap();
    await pendingRef.current;
  }, []);

  useEffect(() => () => { epochRef.current += 1; }, []);

  return { rememberSessionDetails, rememberSessionName, invalidateSessionDetails };
}
