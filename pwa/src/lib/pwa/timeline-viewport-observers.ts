import { chatFooterOf, COMPOSER_PANEL_SLOT_SELECTOR, syncChatFooterSpaceDetailed } from "./chat-footer-space";
import type { ViewportInputDirection, ViewportLift } from "./timeline-viewport-coordinator";

export const TIMELINE_GEOMETRY_EVENT = "pwa:timeline-geometry";
const OVERLAY_EXIT = "overlay-exit";

/** Portal 退场不会冒泡经过列表；通知可见性检查，不改变阅读位置。 */
export function notifyTimelineOverlayExit(workspace: HTMLElement | null) {
  workspace?.querySelector(".pwa-message-list")?.dispatchEvent(new CustomEvent(TIMELINE_GEOMETRY_EVENT, { detail: { reason: OVERLAY_EXIT } }));
}

const EXCLUSIONS = ".pwa-earlier, .pwa-earlier-loading, .pwa-bottom-sentinel, .pwa-chat-empty-slot";
const TOUCH_READ_THRESHOLD = 4;
const UPWARD_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);
const DOWNWARD_KEYS = new Set(["ArrowDown", "PageDown", "End"]);

function keyDirection(event: KeyboardEvent): ViewportInputDirection | null {
  if (UPWARD_KEYS.has(event.key)) return "up";
  if (DOWNWARD_KEYS.has(event.key)) return "down";
  if (event.key === " ") return event.shiftKey ? "up" : "down";
  return null;
}
type Events = {
  geometry(activity: boolean, added?: number): void;
  /**
   * 过程组开始收起：removed 为预计收回的高度，duration 为收起时长加兜底，live 为本轮仍在运行；只是预期，不是位置终点。
   * lift 为组头在可见区上方的距离与实际收起时长。
   */
  collapse(removed: number, duration: number, live: boolean, lift?: ViewportLift): void;
  resize(): void;
  /** 明确的滚动输入及其方向；down 表示内容朝最新方向移动。 */
  interrupt(direction: ViewportInputDirection): void;
  input(): void;
  /** 任何触摸（含拖动）、滚轮、按键或指针输入；只表示用户正在接管位置，不判断方向。 */
  engage(): void;
  /** 列表上是否仍有触摸或滚动条指针按着；全部抬起或取消后为 false。 */
  touch(active: boolean): void;
};

/** 只报告事件与差分观察目标；不作任何意图或过程交接决策。 */
export class TimelineViewportObservers {
  private observer: ResizeObserver | null;
  private elements = new Set<Element>();
  private snapshot: { elements: Element[]; classes: (string | null)[] } | null = null;
  private footer: HTMLElement | null = null;
  private panelSlot: HTMLElement | null = null;
  private footerMutation: MutationObserver | null;
  private cleanup: () => void;

  constructor(readonly list: HTMLDivElement, events: Events) {
    // 输入区浮在列表之上：先按其高度同步列表底部留白，再报告尺寸变化，协调层读到的几何已包含新留白。
    // 跟随时贴底与其他尺寸变化一样合并到下一帧；输入区上沿以上的尾部留白足以容纳这一帧的增量。
    this.observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => {
      const { changed } = syncChatFooterSpaceDetailed(list, this.footer);
      const footerOnly = entries.every(({ target }) => target === this.footer || target === this.panelSlot);
      if (footerOnly && !changed) return;
      events.resize();
    });
    // 插槽可独立于时间线挂载；只在目标身份变化时测量，避免草稿测量副本等 DOM 变动唤醒协调器。
    this.footerMutation = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => {
      if (this.refreshFooter()) events.resize();
    });
    if (list.parentElement) this.footerMutation?.observe(list.parentElement, { childList: true });
    const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
    const geometry = (event: Event) => {
      const detail = event instanceof CustomEvent ? event.detail : null;
      if (detail?.reason === OVERLAY_EXIT) return;
      if (detail?.reason === "collapse") {
        const lift = detail.lift && typeof detail.lift === "object" ? { distance: finite(detail.lift.distance), duration: finite(detail.lift.duration) } : undefined;
        events.collapse(finite(detail.removed), finite(detail.duration), detail.live === true, lift);
        return;
      }
      const added = typeof detail?.added === "number" && Number.isFinite(detail.added) ? Math.max(0, detail.added) : 0;
      events.geometry(detail?.reason === "activity", added);
    };
    const input = (event: Event) => { if (event.target instanceof HTMLTextAreaElement) events.input(); };
    const wheel = (event: WheelEvent) => { events.engage(); if (event.deltaY !== 0) events.interrupt(event.deltaY < 0 ? "up" : "down"); };
    const key = (event: KeyboardEvent) => {
      const direction = keyDirection(event);
      if (!direction) return;
      events.engage(); events.interrupt(direction);
    };
    let pointerHeld = false;
    let touchHeld = false;
    const held = () => events.touch(pointerHeld || touchHeld);
    const pointer = (event: PointerEvent) => {
      events.engage();
      if (event.pointerType === "mouse" && event.target === list) { pointerHeld = true; held(); events.interrupt("unknown"); }
    };
    const pointerEnd = () => { if (pointerHeld) { pointerHeld = false; held(); } };
    let touch: { id: number; y: number } | null = null;
    const start = (event: TouchEvent) => {
      events.engage();
      touchHeld = event.touches.length > 0;
      held();
      const first = event.touches[0];
      touch = event.touches.length === 1 ? { id: first.identifier, y: first.clientY } : null;
    };
    const move = (event: TouchEvent) => {
      // 拖动中的每一步都是用户在定位：前插保护若在按下之后才开启，也不能把它当成系统覆盖拉回。
      events.engage();
      const first = event.touches[0];
      if (event.touches.length !== 1 || first.identifier !== touch?.id) { touch = null; return; }
      // 手指向下拖动让内容向上回看；手指向上拖动朝最新方向。
      const moved = first.clientY - touch.y;
      if (Math.abs(moved) > TOUCH_READ_THRESHOLD) { touch = null; events.interrupt(moved > 0 ? "up" : "down"); }
    };
    const end = (event: TouchEvent) => { touch = null; touchHeld = event.touches.length > 0; held(); };
    const main = list.closest(".pwa-main");
    list.addEventListener(TIMELINE_GEOMETRY_EVENT, geometry);
    list.addEventListener("wheel", wheel, { passive: true });
    list.addEventListener("keydown", key);
    list.addEventListener("pointerdown", pointer);
    window.addEventListener("pointerup", pointerEnd);
    window.addEventListener("pointercancel", pointerEnd);
    list.addEventListener("touchstart", start, { passive: true });
    list.addEventListener("touchmove", move, { passive: true });
    list.addEventListener("touchend", end, { passive: true });
    list.addEventListener("touchcancel", end, { passive: true });
    main?.addEventListener("input", input, true);
    this.cleanup = () => {
      list.removeEventListener(TIMELINE_GEOMETRY_EVENT, geometry);
      list.removeEventListener("wheel", wheel);
      list.removeEventListener("keydown", key);
      list.removeEventListener("pointerdown", pointer);
      window.removeEventListener("pointerup", pointerEnd);
      window.removeEventListener("pointercancel", pointerEnd);
      list.removeEventListener("touchstart", start);
      list.removeEventListener("touchmove", move);
      list.removeEventListener("touchend", end);
      list.removeEventListener("touchcancel", end);
      main?.removeEventListener("input", input, true);
    };
  }

  refresh(): void {
    this.refreshFooter();
    const children = this.list.children;
    const snapshot = this.snapshot;
    const className = (element: Element) => element instanceof HTMLElement ? element.className : null;
    if (snapshot && snapshot.elements.length === children.length &&
        [...children].every((child, index) => snapshot.elements[index] === child && snapshot.classes[index] === className(child))) return;
    const elements = [...children];
    const next = new Set<Element>([this.list]);
    for (const child of elements) if (child instanceof HTMLElement && !child.matches(EXCLUSIONS)) next.add(child);
    for (const element of this.elements) if (!next.has(element)) this.observer?.unobserve(element);
    // 列表只观察外框：底部留白随输入区同步时不改变外框，不会在同一轮观察中再次触发、产生观察循环。
    for (const element of next) if (!this.elements.has(element)) this.observer?.observe(element, element === this.list ? { box: "border-box" } : undefined);
    this.elements = next;
    this.snapshot = { elements, classes: elements.map(className) };
  }

  /** 输入区与插槽都可独立替换；双观察源覆盖外框不变、插槽与草稿等量反向变化的情况。 */
  private refreshFooter(): boolean {
    const footer = chatFooterOf(this.list);
    const panelSlot = footer?.querySelector<HTMLElement>(COMPOSER_PANEL_SLOT_SELECTOR) ?? null;
    if (footer === this.footer && panelSlot === this.panelSlot) return false;
    if (footer !== this.footer) {
      if (this.footer) this.observer?.unobserve(this.footer);
      this.footer = footer;
      if (footer) this.observer?.observe(footer, { box: "border-box" });
      this.footerMutation?.disconnect();
      if (this.list.parentElement) this.footerMutation?.observe(this.list.parentElement, { childList: true });
      if (footer) this.footerMutation?.observe(footer, { childList: true, subtree: true });
    }
    if (panelSlot !== this.panelSlot) {
      if (this.panelSlot) this.observer?.unobserve(this.panelSlot);
      this.panelSlot = panelSlot;
      if (panelSlot) this.observer?.observe(panelSlot, { box: "border-box" });
    }
    return syncChatFooterSpaceDetailed(this.list, footer).changed;
  }

  disconnect(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.footerMutation?.disconnect();
    this.footerMutation = null;
    this.cleanup();
    this.elements.clear();
    this.snapshot = null;
    this.footer = null;
    this.panelSlot = null;
  }
}
