import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { pwaContentEasing, usePwaMotionDuration } from "./use-pwa-motion";
import { CONTENT_ENTER_OPACITY } from "./use-timeline-enter-fade";

/** 切换在导航退出动画结束后执行；超过这段余量仍未切换，视为关闭被拒绝或手势回弹。 */
const SWITCH_FALLBACK_MS = 1000;

type PendingSwitch = { mode: "drawer" | "out"; animation: Animation | null; next?: () => void };

/**
 * 切换电脑、Pi 或历史时旧会话先淡出，再换上新内容，桌面与移动端遵循同一节奏。
 * 移动导航随抽屉退出以同一时长与曲线淡出（begin）；没有导航退出的入口先以 switch-out 淡出再切换（run）。
 * 目标真正切换时由调用方在同一次提交中撤销淡出；没有切换（拒绝关闭、回弹、待确认）时恢复原状。
 */
export function useSwitchOutFade(listRef: RefObject<HTMLElement | null>, fallbackRef?: RefObject<HTMLElement | null>) {
  const drawerDuration = usePwaMotionDuration("--pwa-duration-drawer-out");
  const fadeDuration = usePwaMotionDuration("--pwa-duration-switch-out");
  const restoreDuration = usePwaMotionDuration("--pwa-duration-fade");
  const pendingRef = useRef<PendingSwitch | null>(null);
  const restoreRef = useRef<Animation | null>(null);
  // 卡片只跟随正文退场与取消，不参与切换完成条件。
  const statusRef = useRef<HTMLDivElement>(null);
  const statusFade = useRef<Animation | null>(null);
  const timerRef = useRef<number | null>(null);
  const [switching, setSwitching] = useState(false);
  // 用户提交可能和选行发生在同一次 DOM 提交前，不能只依赖渲染状态。
  const isSwitchPending = useCallback(() => pendingRef.current !== null, []);
  const clear = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    const pending = pendingRef.current;
    pendingRef.current = null;
    pending?.animation?.cancel();
    statusFade.current?.cancel();
    statusFade.current = null;
    restoreRef.current?.cancel();
    restoreRef.current = null;
  }, []);
  const settle = useCallback(() => {
    clear();
    setSwitching(false);
  }, [clear]);
  const restore = useCallback(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    const list = listRef.current ?? fallbackRef?.current;
    if (!list || (pending.animation?.effect as KeyframeEffect | null)?.target !== list) { settle(); return; }
    const status = statusRef.current;
    const opacity = Number(getComputedStyle(list).opacity);
    const statusOpacity = status ? Number(getComputedStyle(status).opacity) : 1;
    settle();
    const timing = { duration: restoreDuration, easing: pwaContentEasing(list) };
    if (opacity < 1) restoreRef.current = list.animate([{ opacity }, { opacity: 1 }], timing);
    if (status && statusOpacity < 1) statusFade.current = status.animate([{ opacity: statusOpacity }, { opacity: 1 }], timing);
  }, [fallbackRef, listRef, restoreDuration, settle]);
  const fadeOut = useCallback((duration: number): Animation | null => {
    const list = listRef.current ?? fallbackRef?.current;
    if (!list || typeof list.animate !== "function") return null;
    const easing = pwaContentEasing(list);
    // 与新内容用同一交接位；未完成的入场从当前画面退场，不回跳到全亮。
    const fade = (node: HTMLElement, previous: Animation | null) => {
      const opacity = Number(getComputedStyle(node).opacity);
      previous?.cancel();
      return node.animate([{ opacity }, { opacity: Math.min(opacity, CONTENT_ENTER_OPACITY) }], { duration, easing, fill: "forwards" });
    };
    if (statusRef.current) statusFade.current = fade(statusRef.current, statusFade.current);
    const animation = fade(list, restoreRef.current);
    restoreRef.current = null;
    return animation;
  }, [fallbackRef, listRef]);
  const begin = useCallback(() => {
    const current = pendingRef.current;
    if (current?.mode === "drawer") return;
    // 导航接手时撤回桌面目标，保留已经开始的淡出；没有 WAAPI，抽屉仍会延后切换。
    const pending: PendingSwitch = { mode: "drawer", animation: current?.animation ?? fadeOut(drawerDuration) };
    pendingRef.current = pending;
    setSwitching(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      if (pendingRef.current === pending) restore();
    }, drawerDuration + SWITCH_FALLBACK_MS);
  }, [drawerDuration, fadeOut, restore]);
  const run = useCallback((next: () => void) => {
    const current = pendingRef.current;
    if (current && (current.mode === "drawer" || !current.next)) {
      next();
      return;
    }
    if (current) {
      // 快速改选只换交接动作，不提前提交，也不重开时钟。
      current.next = next;
      return;
    }
    const animation = fadeOut(fadeDuration);
    if (!animation) {
      next();
      return;
    }
    const pending: PendingSwitch = { mode: "out", animation, next };
    pendingRef.current = pending;
    setSwitching(true);
    animation.finished.then(() => {
      if (pendingRef.current !== pending) return;
      const commit = pending.next;
      pending.next = undefined;
      // 目标通常在下一次布局提交收尾。未提交时也要恢复，不把后续选择挂在已完成的动画上。
      timerRef.current = window.setTimeout(() => {
        if (pendingRef.current === pending) restore();
      }, fadeDuration);
      commit?.();
    }, () => {
      if (pendingRef.current === pending) settle();
    });
  }, [fadeDuration, fadeOut, restore, settle]);
  useEffect(() => clear, [clear]);
  return { begin, run, settle, restore, switching, isSwitchPending, statusRef };
}
