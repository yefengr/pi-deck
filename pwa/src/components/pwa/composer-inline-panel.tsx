import { createContext, forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { showScrollHint } from "@/lib/ui/scroll-indicator";
import { hasKeyboardOverlay, ignoreShortcutEvent } from "@/lib/pwa/keyboard-shortcuts";
import { pwaContentEasing, pwaMotionShiftDisabled, usePwaMotionDuration } from "./use-pwa-motion";
import { COMPOSER_INLINE_DISMISS_EVENT } from "./use-outside-tap-guard";
import type { ComposerOverlay } from "./composer-overlay";
import "./composer-inline-panel.css";

export type InlinePanelKind = Extract<ComposerOverlay, "commands" | "model">;
export type ComposerInlinePanelHandle = {
  forceClose: () => void;
  focusItem: (last?: boolean) => boolean;
  element: () => HTMLDivElement | null;
};

type Props = {
  opened: InlinePanelKind | null;
  providerId: string;
  id: string;
  label: string;
  scopeKey?: string;
  slashTyped: boolean;
  skipExit: boolean;
  viewKey?: string;
  children: ReactNode;
  onDismiss: (immediate?: boolean) => void;
  onExited: () => void;
  onActiveChange?: (active: boolean) => void;
};

export const ComposerPanelFrozenContext = createContext(false);
type Snapshot = { kind: InlinePanelKind; label: string; children: ReactNode };
const MAX_PANEL_HEIGHT = 288;
const VIEWPORT_FRACTION = 0.36;
const FALLBACK_HIT_TARGET = 44;
const number = (style: CSSStyleDeclaration, name: string) => Number.parseFloat(style.getPropertyValue(name)) || 0;

export const COMPOSER_COLUMN_SELECTOR = ".pwa-workspace-column, .pwa-workspace-body";
export function composerHintLayer(card: HTMLElement) {
  return card.closest(".pwa-composer")?.querySelector<HTMLElement>(".pwa-composer-hint-layer");
}

export function composerViewportBounds(card: HTMLElement) {
  const viewport = window.visualViewport;
  const viewportTop = viewport?.offsetTop ?? 0;
  const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
  const column = card.closest(COMPOSER_COLUMN_SELECTOR)?.getBoundingClientRect();
  const safeTop = viewportTop + number(getComputedStyle(document.documentElement), "--pwa-safe-top");
  return { top: Math.max(column?.top ?? safeTop, safeTop), bottom: Math.min(column?.bottom ?? viewportBottom, viewportBottom) };
}

/** 所有锚点都用绘制坐标；卡片中的临时高度先扣掉，固定装饰只在此扣一次。 */
export function composerPanelAvailableHeight(card: HTMLElement, openingList = false): number {
  const { top, bottom } = composerViewportBounds(card);
  const rect = card.getBoundingClientRect();
  const slot = card.querySelector<HTMLElement>(".pwa-composer-panel-slot");
  const slotHeight = slot?.getBoundingClientRect().height ?? 0;
  const fixedHeight = rect.height - slotHeight;
  const tray = card.closest(".pwa-composer")?.querySelector<HTMLElement>(":scope > .pwa-chat-target-tray-slot");
  const aboveCard = (tray?.getBoundingClientRect().height ?? 0) + (composerHintLayer(card)?.getBoundingClientRect().height ?? 0);
  const style = getComputedStyle(card);
  const panel = slot?.querySelector<HTMLElement>(".pwa-composer-inline-panel");
  const decoration = panel ? (() => {
    const computed = getComputedStyle(panel);
    const clip = panel.parentElement!;
    const clipStyle = getComputedStyle(clip);
    return number(computed, "padding-top") + number(computed, "padding-bottom")
      + number(clipStyle, "border-bottom-width") + number(clipStyle, "margin-bottom");
  })() : number(style, "--pwa-space-xs") * 2 + number(style, "--pwa-hairline");
  const anchor = rect.bottom - fixedHeight;
  if (rect.bottom > bottom || anchor - aboveCard < top) return 0;
  // dvh 不等同于缩放后的 visualViewport.height；用真实 dvh 探针读取 CSS 的设计上限。
  const probe = document.createElement("div");
  probe.style.height = "100dvh";
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  card.append(probe);
  const dvh = probe.getBoundingClientRect().height;
  probe.remove();
  const available = Math.floor(Math.min(MAX_PANEL_HEIGHT, VIEWPORT_FRACTION * dvh, anchor - aboveCard - top - decoration));
  const hitTarget = number(style, "--pwa-hit-target") || FALLBACK_HIT_TARGET;
  const scroll = panel?.querySelector<HTMLElement>(".pwa-composer-inline-panel-scroll");
  // 滚区内留白包含在 border-box 限高中，不再当作外层装饰重复扣除。
  const scrollPadding = scroll ? number(getComputedStyle(scroll), "padding-bottom") : number(style, "--pwa-space-xs");
  const header = scroll?.querySelector<HTMLElement>(".pwa-command-subview-header");
  const headerHeight = openingList ? hitTarget : header?.getBoundingClientRect().height ?? 0;
  return available >= headerHeight + hitTarget + scrollPadding ? available : 0;
}

/** 聚焦只滚自己的滚区，不让裁切层或主工作区被浏览器连带滚动。 */
export function focusComposerPanelItem(scroll: HTMLElement, item: HTMLElement) {
  item.focus({ preventScroll: true });
  revealComposerPanelItem(scroll, item);
}

function revealComposerPanelItem(scroll: HTMLElement, item: HTMLElement) {
  const bounds = scroll.getBoundingClientRect();
  const row = item.getBoundingClientRect();
  const sticky = scroll.querySelector<HTMLElement>(".pwa-command-subview-header, .pwa-command-back");
  if (sticky?.contains(item)) return;
  const stickyHeight = sticky && getComputedStyle(sticky).position === "sticky" ? sticky.getBoundingClientRect().height : 0;
  const top = bounds.top + stickyHeight;
  const bottom = bounds.bottom - number(getComputedStyle(scroll), "padding-bottom");
  // 轮廓落在完整行内；向上取整，避免分数像素下被粘性标题或滚区截边。
  if (row.top < top) scroll.scrollTop -= Math.ceil(top - row.top);
  else if (row.bottom > bottom) scroll.scrollTop += Math.ceil(row.bottom - bottom);
}

function panelItems(scroll: HTMLElement | null) {
  return [...scroll?.querySelectorAll<HTMLButtonElement>("[data-composer-panel-item]:not(:disabled):not([inert] *)") ?? []];
}

function topComposerPanel(slot: HTMLElement) {
  const overlays = [...document.querySelectorAll<HTMLElement>('.mantine-Menu-dropdown, .mantine-Popover-dropdown, [data-composer-inline-panel="open"], [role="dialog"], [role="alertdialog"]')]
    .filter(element => !element.closest('[inert], [aria-hidden="true"]') && element.getClientRects().length && getComputedStyle(element).visibility !== "hidden");
  const layer = (element: HTMLElement) => {
    let current: HTMLElement | null = element;
    while (current) {
      const value = Number.parseInt(getComputedStyle(current).zIndex, 10);
      if (Number.isFinite(value)) return value;
      current = current.parentElement;
    }
    return 0;
  };
  return overlays.sort((a, b) => layer(a) - layer(b)).at(-1) === slot;
}

/** 自有退出时钟：普通退场保留快照；强关和 reduce 同步清空并交接。 */
export const ComposerInlinePanel = forwardRef<ComposerInlinePanelHandle, Props>(function ComposerInlinePanel({
  opened, providerId, id, label, scopeKey, slashTyped, skipExit, viewKey, children, onDismiss, onExited, onActiveChange,
}, ref) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const clipRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const animationRef = useRef<Animation | null>(null);
  const resizeRef = useRef<(() => void) | null>(null);
  const current = useRef({ onDismiss, onExited, onActiveChange, opened });
  useLayoutEffect(() => { current.current = { onDismiss, onExited, onActiveChange, opened }; });
  const exitDuration = usePwaMotionDuration("--pwa-duration-collapse-out");
  const resizeDuration = usePwaMotionDuration("--pwa-duration-menu-resize");
  const viewDuration = usePwaMotionDuration("--pwa-duration-menu-view");
  const clearTimer = () => { if (timerRef.current !== null) clearTimeout(timerRef.current); timerRef.current = null; };
  const forceClose = () => {
    clearTimer();
    animationRef.current?.cancel();
    if (slotRef.current) { slotRef.current.style.display = "none"; slotRef.current.inert = true; }
    setSnapshot(null);
    current.current.onActiveChange?.(false);
    current.current.onExited();
  };
  useImperativeHandle(ref, () => ({
    forceClose,
    element: () => slotRef.current,
    focusItem: (last = false) => {
      const scroll = scrollRef.current;
      const items = panelItems(scroll);
      const item = items[last ? items.length - 1 : 0];
      if (!scroll || !item || slotRef.current?.inert) return false;
      focusComposerPanelItem(scroll, item);
      return true;
    },
  }));
  const live = opened ? { kind: opened, label, children } : null;
  const rendered = live ?? snapshot;

  useLayoutEffect(() => {
    if (!opened) return;
    clearTimer();
    slotRef.current?.style.removeProperty("display");
    setSnapshot({ kind: opened, label, children });
  }, [opened, label, children]);
  useLayoutEffect(() => {
    clearTimer();
    if (opened || !snapshot) return;
    if (skipExit || pwaMotionShiftDisabled(slotRef.current!)) { forceClose(); return; }
    animationRef.current?.cancel();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setSnapshot(null);
    }, exitDuration);
    return clearTimer;
    // 关闭后的内容与入口冻结；异步回包不重置退出时钟。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, scopeKey, skipExit, exitDuration]);

  const wasActive = useRef(false);
  useLayoutEffect(() => {
    const active = rendered !== null;
    if (wasActive.current === active) return;
    wasActive.current = active;
    current.current.onActiveChange?.(active);
    if (!active) current.current.onExited();
  }, [rendered]);
  useLayoutEffect(() => () => {
    clearTimer();
    animationRef.current?.cancel();
    current.current.onActiveChange?.(false);
  }, [scopeKey]);

  useEffect(() => {
    const slot = slotRef.current;
    if (!opened || !slot) return;
    const dismiss = () => current.current.onDismiss();
    const outside = (event: PointerEvent) => {
      if (event.pointerType === "touch" || !topComposerPanel(slot)) return;
      const target = event.target;
      if (!(target instanceof Element) || slot.contains(target)) return;
      if (target.closest("[data-composer-overlay-trigger]")?.getAttribute("data-composer-overlay-trigger") === providerId) return;
      if (slashTyped && target.closest(".pwa-composer-input")?.getAttribute("data-composer-overlay-scope") === providerId) return;
      dismiss();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || ignoreShortcutEvent(event) || hasKeyboardOverlay(document, slot)) return;
      event.preventDefault();
      dismiss();
    };
    slot.addEventListener(COMPOSER_INLINE_DISMISS_EVENT, dismiss);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      slot.removeEventListener(COMPOSER_INLINE_DISMISS_EVENT, dismiss);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [opened, providerId, slashTyped]);

  useLayoutEffect(() => {
    const slot = slotRef.current;
    const card = slot?.closest<HTMLElement>(".pwa-composer-card");
    if (!opened || !card || !slot) return;
    let lastHeight: number | null = null;
    let rafId: number | null = null;
    const measure = () => {
      const height = composerPanelAvailableHeight(card);
      if (!height) { current.current.onDismiss(true); return; }
      if (height === lastHeight) return;
      lastHeight = height;
      slot.style.setProperty("--pwa-composer-panel-max-height", `${height}px`);
    };
    const scheduleMeasure = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => { rafId = null; measure(); });
    };
    measure();
    const observer = new ResizeObserver(scheduleMeasure);
    const targets = [card.closest(COMPOSER_COLUMN_SELECTOR), card, card.closest(".pwa-composer"), composerHintLayer(card), slot.querySelector(".pwa-command-subview-header")];
    targets.forEach(target => { if (target) observer.observe(target); });
    const mutation = new MutationObserver(scheduleMeasure);
    mutation.observe(document.documentElement, { attributes: true, attributeFilter: ["data-soft-keyboard"] });
    const footer = card.closest(".pwa-chat-footer");
    let frame: number | null = null;
    const track = () => { measure(); frame = requestAnimationFrame(track); };
    const start = (event: Event) => {
      if ((event as TransitionEvent).propertyName !== "transform" || event.target !== footer || frame !== null) return;
      frame = requestAnimationFrame(track);
    };
    const end = (event: Event) => {
      if ((event as TransitionEvent).propertyName !== "transform" || event.target !== footer) return;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      measure();
    };
    footer?.addEventListener("transitionrun", start);
    footer?.addEventListener("transitionend", end);
    footer?.addEventListener("transitioncancel", end);
    window.visualViewport?.addEventListener("resize", scheduleMeasure);
    window.visualViewport?.addEventListener("scroll", scheduleMeasure);
    window.addEventListener("resize", scheduleMeasure);
    return () => {
      observer.disconnect(); mutation.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (frame !== null) cancelAnimationFrame(frame);
      footer?.removeEventListener("transitionrun", start);
      footer?.removeEventListener("transitionend", end);
      footer?.removeEventListener("transitioncancel", end);
      window.visualViewport?.removeEventListener("resize", scheduleMeasure);
      window.visualViewport?.removeEventListener("scroll", scheduleMeasure);
      window.removeEventListener("resize", scheduleMeasure);
    };
  }, [opened, scopeKey, viewKey]);

  const isOpen = opened !== null;
  useLayoutEffect(() => {
    const clip = clipRef.current;
    const panel = clip?.firstElementChild as HTMLElement | null;
    const slot = slotRef.current;
    if (!clip || !panel || !slot || !isOpen) return;
    animationRef.current?.cancel();
    let stable = false;
    let disposed = false;
    let frame: number;
    const naturalHeight = () => panel.getBoundingClientRect().height + number(getComputedStyle(clip), "border-bottom-width");
    let height = naturalHeight();
    // starting-style 需等绘制才建立 CSS transition；先让外层独占展开，反向重开也等待它结束。
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const opening = slot.getAnimations().filter(animation => animation instanceof CSSTransition && animation.transitionProperty === "grid-template-rows");
        void Promise.allSettled(opening.map(animation => animation.finished)).then(() => {
          if (disposed) return;
          height = naturalHeight();
          stable = true;
        });
      });
    });
    const resize = () => {
      const next = naturalHeight();
      if (height === next) return;
      const from = animationRef.current?.playState === "running" ? clip.getBoundingClientRect().height : height;
      animationRef.current?.cancel();
      height = next;
      if (!stable || pwaMotionShiftDisabled(clip) || typeof clip.animate !== "function") return;
      animationRef.current = clip.animate([{ height: `${from}px` }, { height: `${next}px` }], { duration: resizeDuration, easing: pwaContentEasing(clip) });
    };
    // React 提交与异步内容变高都在绘制前启动；只观察自然内容，并按目标高度去重，避免祖先补间递归。
    resizeRef.current = resize;
    let resizeFrame = 0;
    const observer = new ResizeObserver(() => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => { resizeFrame = 0; resize(); });
    });
    observer.observe(panel);
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(resizeFrame);
      resizeRef.current = null;
      observer.disconnect();
      animationRef.current?.cancel();
      animationRef.current = null;
    };
  }, [isOpen, resizeDuration]);
  useLayoutEffect(() => { resizeRef.current?.(); });
  const awaitingChoices = useRef(false);
  const previousModelView = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const previous = previousModelView.current;
    previousModelView.current = opened === "model" ? viewKey : undefined;
    const scroll = scrollRef.current;
    if (!opened || !scroll) return;
    awaitingChoices.current = viewKey === "models" && !scroll.querySelector(".pwa-command-choice");
    const selected = scroll.querySelector<HTMLElement>("[data-selected]:not([inert] *)");
    if (selected) revealComposerPanelItem(scroll, selected);
    else scroll.scrollTop = 0;
    showScrollHint(scroll);
    if (pwaMotionShiftDisabled(scroll)) return;
    // 模型子页互斥挂载，不能从全透明起步，否则会闪过一帧空面板。
    const swap = previous && opened === "model" && previous !== viewKey;
    const shift = viewKey === "settings" ? "calc(-1 * var(--pwa-overlay-shift))" : "var(--pwa-overlay-shift)";
    const from = swap ? { opacity: "var(--pwa-opacity-enter)", transform: `translateX(${shift})` } : { opacity: 0 };
    const animation = scroll.firstElementChild?.animate?.([from, { opacity: 1, transform: "none" }],
      { duration: viewDuration, easing: pwaContentEasing(scroll) });
    return () => animation?.cancel();
  }, [opened, viewKey, viewDuration]);
  useLayoutEffect(() => {
    // 首次打开时目录可能还没到。只补定位一次，续页、重刷和键盘浏览都不抢位置。
    const scroll = scrollRef.current;
    if (!opened || !awaitingChoices.current || !scroll?.querySelector(".pwa-command-choice")) return;
    awaitingChoices.current = false;
    if (scroll.scrollTop || scroll.querySelector(".pwa-command-row:focus")) return;
    const selected = scroll.querySelector<HTMLElement>("[data-selected]");
    if (selected) revealComposerPanelItem(scroll, selected);
    showScrollHint(scroll);
  }, [opened, children]);

  if (!rendered) return null;
  return <div ref={slotRef} id={id} className="pwa-composer-grow pwa-composer-panel-slot" role="region" aria-label={rendered.label}
    data-presence={opened ? "present" : "leaving"} inert={!opened} aria-hidden={!opened || undefined}
    data-composer-inline-panel={opened ? "open" : undefined} data-composer-overlay-scope={providerId}
    data-composer-slash-typed={opened === "commands" && slashTyped ? "true" : undefined}>
    <div ref={clipRef} className="pwa-composer-inline-panel-clip"><div className="pwa-composer-inline-panel">
      <div ref={scrollRef} className="pwa-composer-inline-panel-scroll" onFocus={event => {
        if (event.target.matches("[data-composer-panel-item]:focus-visible")) revealComposerPanelItem(event.currentTarget, event.target);
      }} onKeyDown={event => {
        if (ignoreShortcutEvent(event.nativeEvent) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
          || (event.target instanceof HTMLInputElement && event.target.type === "range")) return;
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        const scroll = event.currentTarget;
        // Portal 弹窗的合成事件同样冒泡到面板，不能劫持弹窗内的导航键。
        if (!scroll.contains(event.target as Node)) return;
        const items = panelItems(scroll);
        if (!items.length) return;
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
          : (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
        event.preventDefault();
        focusComposerPanelItem(scroll, items[next]);
      }}><ComposerPanelFrozenContext.Provider value={!opened}>{rendered.children}</ComposerPanelFrozenContext.Provider></div>
    </div></div>
  </div>;
});
