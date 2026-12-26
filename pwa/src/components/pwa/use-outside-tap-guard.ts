import { useEffect } from "react";
import { readerHasOverlay } from "./reader-shared";

export const COMPOSER_INLINE_DISMISS_EVENT = "pwa-composer-inline-dismiss";
export const READER_TOC_DISMISS_EVENT = "pwa-reader-toc-dismiss";
export const READER_TOC_POPOVER = '.pwa-reader-toc[data-layout="popover"]:not([inert])';
const INLINE_PANEL = '[data-composer-inline-panel="open"]';
/** 没有遮罩的浮层；Modal 与 Drawer 自带遮罩，不在此列。 */
const FLOATING = `.mantine-Menu-dropdown, .mantine-Popover-dropdown, ${INLINE_PANEL}, ${READER_TOC_POPOVER}`;
/** 松手后合成的 click 最迟在这段时间内到达；过后撤销拦截，避免误吞之后的点按。 */
const CLICK_FOLLOW_MS = 700;

const swallowed = new WeakSet<Event>();
const pointerDownOverlays = new WeakSet<Event>();

/** 捕获阶段记录按下瞬间的浮层；同步关闭后，横滑仍须阻断同一次手势。 */
export function pointerDownHadOverlay(event: Event): boolean {
  return pointerDownOverlays.has(event);
}

/** 本次按下是否属于「只关闭浮层」的外部点按；按压反馈据此不显示按下态。 */
export function outsideTapSwallowed(event: Event): boolean {
  return swallowed.has(event);
}

function openFloating(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(FLOATING)].filter((element) =>
    !element.closest('[inert], [aria-hidden="true"]') && element.getClientRects().length > 0
    && !(element.matches(READER_TOC_POPOVER) && readerHasOverlay(element.closest(".pwa-tool-reader"))));
}

function allowedTarget(top: HTMLElement, target: Element): boolean {
  const scope = top.getAttribute("data-composer-overlay-scope");
  const composerTrigger = target.closest("[data-composer-overlay-trigger]");
  // 五入口只认最上层的 Provider，绝不回落到通用展开态触发器例外。
  if (composerTrigger) return Boolean(scope && scope === composerTrigger.getAttribute("data-composer-overlay-trigger"));
  if (top.contains(target)) return true;
  if (top.matches(`${INLINE_PANEL}[data-composer-slash-typed="true"]`)) {
    const input = target.closest(".pwa-composer-input");
    return Boolean(scope && input?.getAttribute("data-composer-overlay-scope") === scope);
  }
  if (top.matches(INLINE_PANEL)) return false;
  const trigger = target.closest('[aria-expanded="true"]');
  if (!trigger) return false;
  const controls = trigger.getAttribute("aria-controls")?.split(/\s+/);
  const labelledBy = top.getAttribute("aria-labelledby")?.split(/\s+/);
  return Boolean((top.id && controls?.includes(top.id)) || (trigger.id && labelledBy?.includes(trigger.id)));
}

/**
 * 触屏点外只关闭最上层，不把合成 click 传给下方控件；内嵌面板显式关闭，Portal 仍由 Mantine 关闭。
 * touchend 取消默认行为以阻止点击与移焦，捕获阶段继续拦截仍然到达的 click；纵向拖动滚动照常。
 * 阅读器目录也接收鼠标与触控笔的点外关闭通知，但不吞 click。
 */
export function useOutsideTapGuard(): void {
  useEffect(() => {
    let armed = false;
    let timer: number | null = null;
    const disarm = () => {
      armed = false;
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    };
    const down = (event: PointerEvent) => {
      disarm();
      // 先冻结，再通知关闭；useSwipe 的冒泡监听不得误把同一次按下视为无浮层起手。
      const top = openFloating().at(-1);
      if (top) pointerDownOverlays.add(event);
      if (!top || !event.isPrimary || !(event.target instanceof Element) || allowedTarget(top, event.target)) return;
      if (top.matches(READER_TOC_POPOVER)) top.dispatchEvent(new Event(READER_TOC_DISMISS_EVENT));
      if (event.pointerType !== "touch") return;
      // 命令详情在内嵌面板上方，遮罩和内容都交给 Modal 处理。
      if (top.matches(INLINE_PANEL) && event.target.closest(".pwa-skill-modal")) return;
      armed = true;
      swallowed.add(event);
      if (top.matches(INLINE_PANEL)) top.dispatchEvent(new CustomEvent(COMPOSER_INLINE_DISMISS_EVENT, { bubbles: true }));
    };
    const touchEnd = (event: TouchEvent) => {
      if (armed && event.cancelable) event.preventDefault();
    };
    const up = () => {
      if (!armed || timer !== null) return;
      timer = window.setTimeout(disarm, CLICK_FOLLOW_MS);
    };
    const click = (event: MouseEvent) => {
      if (!armed) return;
      disarm();
      event.preventDefault();
      event.stopPropagation();
    };
    document.addEventListener("pointerdown", down, { capture: true, passive: true });
    document.addEventListener("touchend", touchEnd, { capture: true, passive: false });
    document.addEventListener("pointerup", up, { capture: true, passive: true });
    document.addEventListener("pointercancel", disarm, { capture: true, passive: true });
    document.addEventListener("click", click, true);
    return () => {
      disarm();
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("touchend", touchEnd, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", disarm, true);
      document.removeEventListener("click", click, true);
    };
  }, []);
}
