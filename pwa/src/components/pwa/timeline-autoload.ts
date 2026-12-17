import { chatFooterOf, effectiveFooterHeight } from "@/lib/pwa/chat-footer-space";

export const AUTO_LOAD_EARLIER_THRESHOLD_PX = 400;
export const AUTO_LOAD_EARLIER_SCREENS = 2;
export const INPUT_IDLE_MS = 180;
const TOUCH_THRESHOLD_PX = 4;
type Direction = "up" | "down";

export function readableHeight(list: HTMLElement) {
  const footer = chatFooterOf(list);
  return Math.max(0, list.clientHeight - (footer ? effectiveFooterHeight(footer) : 0));
}

export function nearTop(list: HTMLElement) {
  return list.scrollTop <= Math.max(AUTO_LOAD_EARLIER_THRESHOLD_PX, readableHeight(list) * AUTO_LOAD_EARLIER_SCREENS);
}

export function contentHeight(list: HTMLElement) {
  const rows = list.querySelectorAll<HTMLElement>(":scope > [data-viewport-row]");
  if (!rows.length) return 0;
  return rows[rows.length - 1]!.getBoundingClientRect().bottom - rows[0]!.getBoundingClientRect().top;
}

function keyDirection(event: KeyboardEvent, list: HTMLElement): Direction | undefined {
  if (event.altKey || event.metaKey || event.ctrlKey || event.defaultPrevented) return;
  if (event.target !== list && event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
  if (["ArrowUp", "PageUp", "Home"].includes(event.key)) return "up";
  if (["ArrowDown", "PageDown", "End"].includes(event.key)) return "down";
  if (event.key === " " && event.target === list) return event.shiftKey ? "up" : "down";
}

export function observeIntent(list: HTMLElement, note: (direction: Direction, repeat: boolean) => void, clear: () => void) {
  let lastWheel = -Infinity;
  let wheelDirection: Direction | undefined;
  let lastWheelTop = 0;
  let finger: { id: number; y: number; direction?: Direction } | undefined;
  const wheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.defaultPrevented || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    const direction = event.deltaY < 0 ? "up" : "down";
    const now = performance.now();
    // 持续输入可以一路从远处滚到边缘；前插后从新位置再上翻算新的一次。
    const repositioned = direction === "up" ? list.scrollTop > lastWheelTop + 1 : list.scrollTop < lastWheelTop - 1;
    note(direction, now - lastWheel <= INPUT_IDLE_MS && direction === wheelDirection && !repositioned);
    lastWheelTop = list.scrollTop;
    lastWheel = now;
    wheelDirection = direction;
  };
  const key = (event: KeyboardEvent) => {
    const direction = keyDirection(event, list);
    if (direction) note(direction, event.repeat);
  };
  // 原生滑块拖动不产生 wheel；仅在列表本身被鼠标按住时按实际位移判断方向，排除松手后的锚点回写。
  let drag: { id: number; top: number; direction?: Direction } | undefined;
  const press = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || event.button !== 0 || event.target !== list) return;
    drag = { id: event.pointerId, top: list.scrollTop };
  };
  const dragged = () => {
    if (!drag || list.scrollTop === drag.top) return;
    const direction = list.scrollTop < drag.top ? "up" : "down";
    drag.top = list.scrollTop;
    note(direction, drag.direction === direction);
    drag.direction = direction;
  };
  const release = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    if (event.type === "pointerup") dragged();
    drag = undefined;
  };
  const start = (event: TouchEvent) => {
    const touch = event.touches[0];
    finger = touch && event.touches.length === 1 ? { id: touch.identifier, y: touch.clientY } : undefined;
    clear();
  };
  const move = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!finger || event.touches.length !== 1 || touch?.identifier !== finger.id) { finger = undefined; clear(); return; }
    const delta = touch.clientY - finger.y;
    if (Math.abs(delta) < TOUCH_THRESHOLD_PX) return;
    const direction = delta > 0 ? "up" : "down";
    if (direction === "down" || !finger.direction || finger.direction === direction) note(direction, !!finger.direction);
    else clear();
    finger.direction = direction;
    finger.y = touch.clientY;
  };
  const end = () => { finger = undefined; };
  const cancel = () => { end(); clear(); };
  list.addEventListener("wheel", wheel, { passive: true });
  list.addEventListener("keydown", key);
  list.addEventListener("pointerdown", press);
  list.addEventListener("scroll", dragged, { passive: true });
  window.addEventListener("pointerup", release);
  window.addEventListener("pointercancel", release);
  list.addEventListener("touchstart", start, { passive: true });
  list.addEventListener("touchmove", move, { passive: true });
  list.addEventListener("touchend", end, { passive: true });
  list.addEventListener("touchcancel", cancel, { passive: true });
  return () => {
    list.removeEventListener("wheel", wheel);
    list.removeEventListener("keydown", key);
    list.removeEventListener("pointerdown", press);
    list.removeEventListener("scroll", dragged);
    window.removeEventListener("pointerup", release);
    window.removeEventListener("pointercancel", release);
    list.removeEventListener("touchstart", start);
    list.removeEventListener("touchmove", move);
    list.removeEventListener("touchend", end);
    list.removeEventListener("touchcancel", cancel);
  };
}
