import { useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
import { BackgroundCompletionNotices, type BackgroundCompletionInput, type BackgroundCompletionNoticeSets } from "./background-completion-notices";
import { chatFooterOf } from "./chat-footer-space";
import type { PwaDeviceRecord } from "./db";
import { projectTimeline } from "./timeline-presentation";
import type { TimelineViewItem } from "./timeline-runtime";
import { TIMELINE_GEOMETRY_EVENT } from "./timeline-viewport-observers";

type CompletionInput = Omit<BackgroundCompletionInput, "devices"> & {
  devices: readonly PwaDeviceRecord[];
  viewingKey: string | null;
  items: readonly TimelineViewItem[];
  listRef: { current: HTMLDivElement | null };
};

type CompletionNotices = BackgroundCompletionNoticeSets & { noteReply: (key: string, event: TimelineEvent) => void };
type RunEnd = Extract<TimelineEvent, { kind: "run_end" }>;

function visibleRow(list: HTMLDivElement, row: HTMLElement): boolean {
  if (row.closest("[hidden], [aria-hidden='true'], [inert]") || getComputedStyle(row).visibility !== "visible"
    || row.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return false;
  const view = window.visualViewport;
  const listBounds = list.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  const top = Math.max(listBounds.top, box.top, view?.offsetTop ?? 0);
  const bottom = Math.min(listBounds.bottom, box.bottom, (view?.offsetTop ?? 0) + (view?.height ?? window.innerHeight));
  const left = Math.max(listBounds.left, box.left, view?.offsetLeft ?? 0);
  const right = Math.min(listBounds.right, box.right, (view?.offsetLeft ?? 0) + (view?.width ?? window.innerWidth));
  if (top >= bottom || left >= right) return false;
  const x = (left + right) / 2;
  const footer = chatFooterOf(list)?.getBoundingClientRect();
  const visibleBottom = footer && x >= footer.left && x < footer.right && top < footer.bottom ? Math.min(bottom, footer.top) : bottom;
  if (top >= visibleBottom) return false;
  // 浮层可能盖住列表但不改变它的滚动几何；只在可见交叉区确实命中回复时确认已读。
  return row.contains(document.elementFromPoint(x, (top + visibleBottom) / 2));
}

function replySelectors(events: readonly TimelineEvent[], end: RunEnd): string[] {
  const turn = CSS.escape(end.group_id);
  const completionSelector = `[data-viewport-completion=${turn}]`;
  const endIndex = events.indexOf(end);
  // 即使失败行在缺口另一侧，也不能把这轮中断当成一般正文结束。
  const interruptedAfterFailure = end.status === "interrupted" && events.some((event, index) =>
    index < endIndex && event.kind === "provider_error" && event.group_id === end.group_id);
  let nextSeq = end.event_seq;
  let hasProcess = false;
  for (let i = endIndex - 1; i >= 0; i--) {
    const event = events[i]!;
    if (nextSeq !== undefined && event.event_seq !== nextSeq - 1) return [];
    nextSeq = event.event_seq;
    if (event.kind === "run_end") break;
    if (event.group_id !== end.group_id) continue;
    if (event.kind === "provider_error") {
      // 失败必须能从正式结束连续回溯到对应的那次尝试，不能由同组更早的正文或错误代替。
      if (end.status === "error") return end.event_seq === undefined ? [] : [`.pwa-message.provider_error[data-viewport-row=${CSS.escape(event.event_id)}]`];
      if (end.status === "interrupted") return end.event_seq === undefined ? [] : [completionSelector];
      // 成功轮只认最后一次失败之后的回复或过程。
      break;
    }
    if (event.kind === "tool") hasProcess = true;
    if (event.kind !== "assistant") continue;
    if (end.status === "error") return [];
    if (interruptedAfterFailure) continue;
    const projected = projectTimeline([{ kind: "event", event }]).entries;
    const reply = projected.flatMap(entry => entry.kind === "text"
      ? [`.pwa-message.assistant:not(.partial)[data-viewport-turn=${turn}][data-viewport-row=${CSS.escape(entry.key)}]`] : []);
    if (reply.length) return reply;
    if (projected.length) hasProcess = true;
  }
  // 只有过程的轮次没有正文行；正式结束标记是现有时间线对应这轮的可见结尾。
  return hasProcess && end.status !== "error" && !interruptedAfterFailure ? [completionSelector] : [];
}

export function useBackgroundCompletionNotices({ ownerId, devices, sessions, viewingKey, items, listRef }: CompletionInput): CompletionNotices {
  const [notices] = useState(() => new BackgroundCompletionNotices());
  const completed = useSyncExternalStore(notices.subscribe, notices.getSnapshot, notices.getSnapshot);
  const noteReply = useCallback((key: string, event: TimelineEvent) => { notices.noteReply(key, event); }, [notices]);
  const events = useMemo(() => {
    if (!viewingKey) return [];
    const sessionId = viewingKey.split("\0")[2];
    return items.flatMap(item => item.kind === "event" && item.event.session_id === sessionId ? [item.event] : []);
  }, [items, viewingKey]);
  useLayoutEffect(() => { notices.update({ ownerId, devices, sessions }); }, [devices, notices, ownerId, sessions]);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!viewingKey || !events.length || !list) return;
    // 记录已核实时间线的边界；无需为没有提醒的正文安装观察器。
    notices.matchingEnd(viewingKey, events);
    if (!completed.completedSessionKeys.has(viewingKey)) return;
    let frame: number | undefined;
    let previousEnd: RunEnd | undefined;
    let selectors: string[] = [];
    const check = () => {
      frame = undefined;
      if (document.hidden || listRef.current !== list || !list.isConnected || list.hasAttribute("data-preparing")) return;
      const end = notices.matchingEnd(viewingKey, events);
      if (!end) return;
      if (end !== previousEnd) {
        previousEnd = end;
        selectors = replySelectors(events, end);
      }
      const visible = selectors.some(selector => {
        const row = list.querySelector<HTMLElement>(selector);
        return row !== null && visibleRow(list, row);
      });
      if (visible) notices.acknowledge(viewingKey, end);
    };
    const schedule = () => { frame ??= requestAnimationFrame(check); };
    const listEvents = ["scroll", TIMELINE_GEOMETRY_EVENT, "transitionend", "animationend"];
    for (const type of listEvents) list.addEventListener(type, schedule, { passive: true });
    const prepare = new MutationObserver(schedule);
    prepare.observe(list, { attributes: true, attributeFilter: ["data-preparing"] });
    document.addEventListener("visibilitychange", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      for (const type of listEvents) list.removeEventListener(type, schedule);
      prepare.disconnect();
      document.removeEventListener("visibilitychange", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [completed.completedSessionKeys, events, listRef, notices, ownerId, viewingKey]);
  return { ...completed, noteReply };
}
