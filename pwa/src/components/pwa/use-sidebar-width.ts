import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { DESKTOP_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { pointerDownHadOverlay } from "./use-outside-tap-guard";
import { parseSidebarWidth, sidebarWidthCap, SIDEBAR_DEFAULT_WIDTH, SIDEBAR_KEYBOARD_STEP, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_WIDTH_KEY } from "@/lib/ui/sidebar-width";

type WorkspaceSpace = { width: number; safeLeft: number; safeRight: number; desktop: boolean };

function useWorkspaceSpace(rootRef: RefObject<HTMLDivElement | null>) {
  const [space, setSpace] = useState<WorkspaceSpace>({ width: 0, safeLeft: 0, safeRight: 0, desktop: false });
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const media = window.matchMedia(DESKTOP_LAYOUT_QUERY);
    // 将 env()/可组合的安全区变量解析为像素，同时观察安全区变化（不要求工作区盒子改变尺寸）。
    const probe = document.createElement("div");
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText = "position:absolute;inline-size:0;block-size:0;box-sizing:content-box;visibility:hidden;pointer-events:none;padding-left:var(--pwa-safe-left);padding-right:var(--pwa-safe-right)";
    root.append(probe);
    const measure = () => {
      const style = getComputedStyle(probe);
      const next = {
        width: root.getBoundingClientRect().width,
        safeLeft: parseFloat(style.paddingLeft) || 0,
        safeRight: parseFloat(style.paddingRight) || 0,
        desktop: media.matches,
      };
      setSpace((previous) => previous.width === next.width && previous.safeLeft === next.safeLeft && previous.safeRight === next.safeRight && previous.desktop === next.desktop ? previous : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    observer.observe(probe, { box: "border-box" });
    media.addEventListener("change", measure);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", measure);
      window.removeEventListener("resize", measure);
      probe.remove();
    };
  }, [rootRef]);
  return space;
}

type WidthPreference = { key: string; parse: (stored: string | null) => number | null; reset: number | null; min: number; direction: 1 | -1 };

function readPreference({ key, parse }: WidthPreference): number | null {
  try { return parse(typeof window === "undefined" ? null : window.localStorage.getItem(key)); }
  catch { return parse(null); }
}

function writePreference(key: string, width: number | null) {
  try {
    if (width === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(width));
  } catch { /* 禁止存储时仍保留本页操作。 */ }
}

function clampWidth(width: number, min: number, max: number): number {
  return Math.max(min, Math.min(width, max));
}

type Drag = { pointerId: number; target: HTMLElement; startWidth: number; width: number; dispose: () => void };

function startDrag(event: PointerEvent<HTMLDivElement>, width: number, direction: 1 | -1, clamp: (width: number) => number, preview: (width: number) => void, finish: (commit: boolean) => void): Drag {
  const target = event.currentTarget;
  const startX = event.clientX;
  const pointerId = event.pointerId;
  event.preventDefault();
  // 指针拖动不需要键盘焦点；主动 focus 会让浏览器把透明命中区当作键盘目标并画出宽焦点框。
  target.setPointerCapture(pointerId);
  const body = document.body;
  const previous = ["cursor", "user-select"].map((name) => [name, body.style.getPropertyValue(name), body.style.getPropertyPriority(name)]);
  body.style.setProperty("cursor", "col-resize");
  body.style.setProperty("user-select", "none");
  const move = (next: globalThis.PointerEvent) => {
    if (next.pointerId !== pointerId) return;
    drag.width = clamp(width + direction * (next.clientX - startX));
    preview(drag.width);
  };
  const end = (next: globalThis.PointerEvent) => { if (next.pointerId === pointerId) finish(next.type === "pointerup"); };
  const cancel = () => finish(false);
  const hidden = () => { if (document.hidden) cancel(); };
  const escape = (next: globalThis.KeyboardEvent) => {
    if (next.key !== "Escape") return;
    next.preventDefault();
    next.stopPropagation();
    cancel();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  window.addEventListener("blur", cancel);
  document.addEventListener("visibilitychange", hidden);
  document.addEventListener("keydown", escape, true);
  target.addEventListener("lostpointercapture", cancel);
  const drag: Drag = { pointerId, target, startWidth: width, width, dispose: () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    window.removeEventListener("blur", cancel);
    document.removeEventListener("visibilitychange", hidden);
    document.removeEventListener("keydown", escape, true);
    target.removeEventListener("lostpointercapture", cancel);
    for (const [name, value, priority] of previous) { if (value) body.style.setProperty(name, value, priority); else body.style.removeProperty(name); }
  } };
  return drag;
}

/** 左右分隔共享拖动取消和持久化；浏览器限宽只影响本次显示。 */
export function useStoredPanelWidth(spec: WidthPreference, cap: number, defaultWidth: number, enabled: boolean) {
  const [preference, setPreference] = useState(() => readPreference(spec));
  const [preview, setPreview] = useState<number | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const capRef = useRef(cap);
  useLayoutEffect(() => { capRef.current = cap; }, [cap]);
  const clamp = useCallback((width: number) => clampWidth(width, spec.min, capRef.current), [spec.min]);
  const save = useCallback((width: number | null) => {
    setPreference(width);
    writePreference(spec.key, width);
  }, [spec.key]);
  const finish = useCallback((commit: boolean) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    drag.dispose();
    if (drag.target.hasPointerCapture(drag.pointerId)) drag.target.releasePointerCapture(drag.pointerId);
    setPreview(null);
    // 触及当前边界或静止点按都不覆盖较宽偏好。
    const next = clamp(drag.width);
    if (commit && next !== clamp(drag.startWidth)) save(next);
  }, [clamp, save]);

  useLayoutEffect(() => {
    const storage = (event: StorageEvent) => {
      if (event.key !== spec.key && event.key !== null) return;
      try { if (event.storageArea && event.storageArea !== window.localStorage) return; }
      catch { /* storage getter 被禁用时继续使用安全读取与默认值。 */ }
      finish(false);
      setPreference(readPreference(spec));
    };
    window.addEventListener("storage", storage);
    return () => window.removeEventListener("storage", storage);
  }, [finish, spec]);
  useLayoutEffect(() => () => finish(false), [enabled, finish]);

  const width = clampWidth(preview ?? preference ?? defaultWidth, spec.min, cap);
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!enabled || dragRef.current || !event.isPrimary || event.button !== 0) return;
    if (event.pointerType === "touch" && pointerDownHadOverlay(event.nativeEvent)) return;
    dragRef.current = startDrag(event, width, spec.direction, clamp, setPreview, finish);
    setPreview(width);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!enabled || dragRef.current) return;
    const step = spec.direction * SIDEBAR_KEYBOARD_STEP;
    const next = event.key === "ArrowLeft" ? width - step : event.key === "ArrowRight" ? width + step : event.key === "Home" ? spec.min : event.key === "End" ? cap : null;
    if (next === null) return;
    event.preventDefault();
    const clamped = clampWidth(next, spec.min, cap);
    if (clamped !== width) save(clamped);
  };
  return { width, cap, dragging: preview !== null, enabled, onPointerDown, onKeyDown, onDoubleClick: () => { if (enabled) { finish(false); save(spec.reset); } } };
}

const sidebarPreference: WidthPreference = { key: SIDEBAR_WIDTH_KEY, parse: parseSidebarWidth, reset: SIDEBAR_DEFAULT_WIDTH, min: SIDEBAR_MIN_WIDTH, direction: 1 };

export function useSidebarWidth(rootRef: RefObject<HTMLDivElement | null>, enabled: boolean, flushLayout = false) {
  const space = useWorkspaceSpace(rootRef);
  // 正式会话栏贴边且与分屏独立；旧演示保留悬浮框及现有主区宽度预算。
  const cap = flushLayout || !space.desktop ? SIDEBAR_MAX_WIDTH : sidebarWidthCap(space.width, space.safeLeft, space.safeRight);
  return { ...useStoredPanelWidth(sidebarPreference, cap, SIDEBAR_DEFAULT_WIDTH, enabled && space.desktop), space };
}
