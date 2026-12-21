import { useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { pwaContentEasing, usePwaMotionDuration } from "./use-pwa-motion";

/** 内容接管骨架时的起始可见度（与 --pwa-opacity-enter 同值）：骨架在同一帧卸载，从 0 起步会出现完全空白的一帧。 */
export const CONTENT_ENTER_OPACITY = 0.32;

function fadeIn(list: HTMLElement, duration: number) {
  if (typeof list.animate !== "function") return;
  list.animate([{ opacity: CONTENT_ENTER_OPACITY }, { opacity: 1 }], { duration, easing: pwaContentEasing(list) });
}

export type TimelineEntry = { generation: number; start: (list: HTMLElement) => void };

/** 消费工作区自己的接入代次；共享记录跨列表分支挂载，冷启动接管不另开代次。 */
export function useWorkspaceTimelineEntry(generation: number, key: string | number = generation): TimelineEntry {
  const played = useRef({ generation: 0, key: 0 as string | number });
  const duration = usePwaMotionDuration("--pwa-duration-content");
  return useMemo(() => ({ generation, start: (list: HTMLElement) => {
    if (played.current.generation >= generation) return;
    const repeat = played.current.key === key;
    played.current = { generation, key };
    if (!repeat) fadeIn(list, duration);
  } }), [duration, generation, key]);
}

/**
 * 会话内容在加载中的空列表里首次出现时整体淡入，切换 Pi 后新内容不再硬切；
 * 骨架在内容到达的同一帧卸载，因此淡入从约 1/3 可见度起始，避免交接处出现全空帧。
 * 已有内容的增量更新、空会话里发出首条消息都不重播。时长取 --pwa-duration-content，减少动态效果时缩短为通用淡化。
 */
export function useTimelineEnterFade(listRef: RefObject<HTMLElement | null>, empty: boolean, loading: boolean, preparing: RefObject<boolean>, entry?: TimelineEntry) {
  const duration = usePwaMotionDuration("--pwa-duration-content");
  const awaitingRef = useRef(false);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (preparing.current) { awaitingRef.current = true; return; }
    if (entry) {
      if (list && (!empty || !loading)) entry.start(list);
      return;
    }
    if (empty && loading) { awaitingRef.current = true; return; }
    if (!awaitingRef.current) return;
    awaitingRef.current = false;
    if (list) fadeIn(list, duration);
  }, [duration, empty, entry, listRef, loading, preparing]);
}
