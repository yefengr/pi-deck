import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { CompletionRecord } from "@pi-air/protocol/control";
import type { TimelineEvent } from "@/lib/pi-air/protocol-v2/schema";
import { workspaceSessionKey } from "./active-selection-keys";
import { BackgroundCompletionNotices, type BackgroundCompletionInput, type BackgroundCompletionNoticeSets, type CompletionSelection } from "./background-completion-notices";
import { completionIntentStore } from "./completion-read-intents";
import { matchingCompletionEnd, replySelectors, usesStandaloneCompletionMarker, visibleCompletionElement } from "./completion-visibility";
import type { TimelineViewItem } from "./timeline-runtime";
import { TIMELINE_GEOMETRY_EVENT } from "./timeline-viewport-observers";
import type { UnifiedSessions } from "./use-unified-sessions";
import { usePageActivity } from "./use-page-activity";

type CompletionInput = BackgroundCompletionInput & Pick<UnifiedSessions, "getControlClient" | "deviceReads"> & {
  viewingKey: string | null;
  items: readonly TimelineViewItem[];
  listRef: { current: HTMLDivElement | null };
  selected: CompletionSelection | null;
};

type CompletionNotices = BackgroundCompletionNoticeSets & {
  noteReply: (key: string, event: TimelineEvent) => void;
  completion: CompletionRecord | null;
  markerRef: RefObject<HTMLElement | null>;
  noteNotificationClick: (clickedAt: number) => void;
};

export function useBackgroundCompletionNotices({ ownerId, devices, sessions, viewingKey, items, listRef,
  selected, getControlClient, deviceReads }: CompletionInput): CompletionNotices {
  const [notices] = useState(() => new BackgroundCompletionNotices(completionIntentStore));
  const completed = useSyncExternalStore(notices.subscribe, notices.getSnapshot, notices.getSnapshot);
  const { active, sample, noteNotificationClick } = usePageActivity(notices.report, notices.refresh);
  const markerRef = useRef<HTMLElement>(null);
  const getClientRef = useRef(getControlClient);
  const getClient = useCallback((deviceId: string) => getClientRef.current(deviceId), []);
  const denied = useMemo(() => new Set([...deviceReads].filter(([, read]) => read.error === "unauthorized"
    || read.slotError === "unauthorized" || read.projectError === "unauthorized").map(([id]) => id)), [deviceReads]);

  const { deviceId, slotId, sessionId } = selected ?? {};
  const selection = useMemo(() => deviceId && slotId && sessionId ? { deviceId, slotId, sessionId } : null, [deviceId, slotId, sessionId]);
  const selectedKey = selection && workspaceSessionKey(selection.deviceId, selection.slotId, selection.sessionId);
  const completion = selectedKey ? completed.records.get(selectedKey) ?? null : null;
  const noteReply = useCallback((key: string, event: TimelineEvent) => {
    if (event.kind !== "run_end") return;
    const [device, slot, session] = key.split("\0");
    if (device && slot && session === event.session_id && key === workspaceSessionKey(device, slot, session)) notices.refresh(device);
  }, [notices]);
  const selectors = useMemo(() => {
    if (!completion?.unread || completion.kind !== "run" || completion.empty || !viewingKey || viewingKey !== selectedKey) return [];
    const events = items.flatMap(item => item.kind === "event" && item.event.session_id === completion.session_id ? [item.event] : []);
    const end = matchingCompletionEnd(events, completion);
    return end ? replySelectors(events, end) : [];
  }, [completion, items, selectedKey, viewingKey]);

  useLayoutEffect(() => {
    getClientRef.current = getControlClient;
    notices.update({ ownerId, devices, sessions }, getClient, denied, sample);
  }, [denied, devices, getClient, getControlClient, notices, ownerId, sample, sessions]);
  useLayoutEffect(() => () => notices.close(), [notices]);
  useLayoutEffect(() => {
    if (!active || !selection || !completion?.unread) return;
    const standalone = usesStandaloneCompletionMarker(completion);
    if (!standalone && !selectors.length) return;
    let frame: number | undefined;
    const check = () => {
      frame = undefined;
      // 休眠恢复和失焦可能先于 React 提交，同一帧再次核实实际窗口活动。
      if (!sample().active) return;
      const list = listRef.current;
      const marker = markerRef.current;
      const visible = standalone ? marker !== null && marker.dataset.completionId === completion.result_id
        && marker.dataset.completionRevision === String(completion.revision) && visibleCompletionElement(marker, list)
        : list?.isConnected && selectors.some(selector => {
          const row = list.querySelector<HTMLElement>(selector);
          return row !== null && visibleCompletionElement(row, list);
        });
      if (visible) notices.acknowledge(selection, completion);
    };
    const schedule = () => { frame ??= requestAnimationFrame(check); };
    // Portal、侧栏和没有 MessageList 的故障提示也可能在不滚动列表时进入或退出可见区。
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true,
      attributeFilter: ["class", "style", "aria-hidden", "hidden", "inert", "open", "data-preparing", "data-completion-id", "data-completion-revision"] });
    const events = ["scroll", TIMELINE_GEOMETRY_EVENT, "transitionend", "transitioncancel", "animationend", "animationcancel"];
    for (const event of events) document.addEventListener(event, schedule, { capture: true, passive: true });
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
      for (const event of events) document.removeEventListener(event, schedule, true);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [active, completion, listRef, notices, sample, selection, selectors]);
  return { completedSessionKeys: completed.completedSessionKeys, completedDeviceIds: completed.completedDeviceIds,
    noteReply, completion, markerRef, noteNotificationClick };
}
