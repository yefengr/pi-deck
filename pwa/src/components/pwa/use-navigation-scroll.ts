import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ScrollIdleGate } from "@/lib/pwa/scroll-idle-gate";
import type { ChatNavigation } from "./session-navigation";
import { observeIntent } from "./timeline-autoload";
import { DRAWER_DRAGGING_ATTRIBUTE } from "./use-drawer-swipe-close";

const PREFETCH_SCREENS = 0.5;
const ROUNDING_PX = 1;
const blocked = `[inert], [${DRAWER_DRAGGING_ATTRIBUTE}]`;

type Paging = ChatNavigation["paging"];
const readable = (list: HTMLElement) => !document.hidden && list.clientHeight > 0 && !list.closest(blocked);
const remaining = (list: HTMLElement) => list.scrollHeight - list.clientHeight - list.scrollTop;

/** 无结构变化时不因高速滚动重绘整张清单；有变更时只等待会移动可见行的部分。 */
function createReading() {
  const gate = new ScrollIdleGate({ now: () => performance.now(),
    setTimeout: (run, ms) => window.setTimeout(run, ms), clearTimeout: id => window.clearTimeout(id) });
  const listeners = new Set<() => void>();
  let scrolling: HTMLElement | undefined;
  const release = () => {
    scrolling = undefined;
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    affects(first: number, moved: (index: number) => boolean) {
      if (!scrolling || first < 0) return false;
      const rows = scrolling.querySelectorAll<HTMLElement>(".pwa-chat-session-row");
      const top = scrolling.scrollTop, bottom = top + scrolling.clientHeight;
      for (let i = first; i < rows.length; i++) {
        const row = rows[i];
        if (row.offsetTop >= bottom) break;
        if (row.offsetTop + row.offsetHeight > top && moved(i)) return true;
      }
      return false;
    },
    engage(list: HTMLElement, touch?: boolean) {
      if (touch === undefined) gate.scrolled(); else gate.touch(touch);
      if (scrolling === list) return;
      scrolling = list;
      gate.defer(release);
    },
    reset() { gate.dispose(); if (scrolling) release(); },
  };
}
export type NavigationReading = ReturnType<typeof createReading>;

function listen(list: HTMLElement, reading: NavigationReading, read: () => void) {
  let downward = false;
  let lastTop = list.scrollTop;
  let forwardTab = false;
  let tabTimer: number | undefined;
  let touch: Touch | undefined;
  let horizontal = false;
  const clear = () => { downward = false; };
  const engage = (touch?: boolean) => reading.engage(list, touch);
  const request = () => {
    if (!downward || !readable(list) || list.scrollTop < 0 || remaining(list) < -ROUNDING_PX
      || remaining(list) > list.clientHeight * PREFETCH_SCREENS) return;
    clear();
    read();
  };
  const cleanup = observeIntent(list, (direction) => {
    engage();
    downward = !horizontal && direction === "down";
    if (downward) request();
  }, clear);
  const idle = reading.subscribe(clear);
  const scroll = () => {
    const top = list.scrollTop;
    const moved = top > lastTop && lastTop >= 0;
    lastTop = top;
    engage();
    if (moved) request(); else clear();
  };
  const start = (event: TouchEvent) => {
    touch = event.touches[0];
    horizontal = false;
    engage(true);
  };
  const move = (event: TouchEvent) => {
    const next = event.touches[0];
    if (next && touch) horizontal = Math.abs(next.clientX - touch.clientX) > Math.abs(next.clientY - touch.clientY);
  };
  const end = (event: TouchEvent) => {
    if (event.touches.length) return;
    horizontal = false;
    touch = undefined;
    engage(false);
  };
  const key = (event: KeyboardEvent) => {
    forwardTab = event.key === "Tab" && !event.shiftKey && !event.defaultPrevented;
    window.clearTimeout(tabTimer);
    if (forwardTab) tabTimer = window.setTimeout(() => { forwardTab = false; });
  };
  const focus = () => {
    if (!forwardTab) return;
    downward = true;
    engage();
    request();
  };
  const inputs = new AbortController();
  const options = { signal: inputs.signal, passive: true };
  list.addEventListener("touchstart", start, options);
  list.addEventListener("touchmove", move, { ...options, capture: true });
  list.addEventListener("touchend", end, options);
  list.addEventListener("touchcancel", end, options);
  list.addEventListener("scroll", scroll, options);
  document.addEventListener("keydown", key, options);
  list.addEventListener("focusin", focus, options);
  return () => { window.clearTimeout(tabTimer); inputs.abort(); cleanup(); idle(); reading.reset(); };
}

export function useNavigationScroll(root: RefObject<HTMLElement | null>, paging: Paging, active: boolean, count: number, restoreScrollTop?: number, scopeKey?: string) {
  const [visible, setVisible] = useState(false);
  const [reading] = useState(createReading);
  const latest = useRef(paging);
  const requested = useRef(false);
  const report = paging?.setVisible;
  const load = useCallback(() => {
    const current = latest.current;
    if (!current?.more || current.loading || current.failed || requested.current) return;
    requested.current = true;
    current.load();
  }, []);
  useLayoutEffect(() => { latest.current = paging; });
  useLayoutEffect(() => { requested.current = false; }, [count, paging?.loading, paging?.more, paging?.failed, scopeKey]);
  useLayoutEffect(() => {
    const list = root.current;
    if (!list || !active) return;
    let shown = false;
    let frame = 0;
    const check = () => {
      const next = readable(list);
      if (shown !== next) {
        shown = next;
        setVisible(next);
        report?.(next);
      }
      cancelAnimationFrame(frame);
      if (shown) frame = requestAnimationFrame(() => {
        if (!latest.current?.manualOnly && readable(list) && list.scrollHeight <= list.clientHeight) load();
      });
    };
    const size = new ResizeObserver(check);
    size.observe(list);
    const observer = new MutationObserver(check);
    for (let el: HTMLElement | null = list; el; el = el.parentElement) {
      observer.observe(el, { attributeFilter: ["inert", DRAWER_DRAGGING_ATTRIBUTE] });
    }
    document.addEventListener("visibilitychange", check);
    check();
    return () => {
      document.removeEventListener("visibilitychange", check);
      size.disconnect(); observer.disconnect(); cancelAnimationFrame(frame);
      // 未取得可见权的容器不能盖掉新布局中已打开的导航。
      if (shown) { report?.(false); setVisible(false); }
    };
  }, [root, active, report, load]);
  useLayoutEffect(() => {
    const list = root.current;
    if (!visible || !active || !list) return;
    return listen(list, reading, load);
  }, [root, active, visible, restoreScrollTop, scopeKey, reading, load]);
  useLayoutEffect(() => {
    const list = root.current;
    if (!active || !visible || !list || !paging?.more || paging.manualOnly || paging.loading || paging.failed) return;
    const frame = requestAnimationFrame(() => {
      if (readable(list) && list.scrollHeight <= list.clientHeight) load();
    });
    return () => cancelAnimationFrame(frame);
  }, [root, active, visible, count, paging?.more, paging?.manualOnly, paging?.loading, paging?.failed, scopeKey, load]);
  return { visible: active && visible, reading };
}
