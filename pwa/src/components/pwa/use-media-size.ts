import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { TIMELINE_GEOMETRY_EVENT } from "@/lib/pwa/timeline-viewport-observers";

export function useMediaSize() {
  const root = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ width: 0, viewportHeight: 0 });
  useLayoutEffect(() => {
    const element = root.current;
    const parent = element?.parentElement;
    if (!parent) return;
    const update = (width: number) => {
      // 用布局视口，不跟随软键盘和手势缩放改变后的 visualViewport。
      const viewportHeight = parent.ownerDocument.documentElement.clientHeight;
      setSize(previous => previous.width === width && previous.viewportHeight === viewportHeight ? previous : { width, viewportHeight });
    };
    const measure = () => {
      const style = getComputedStyle(parent);
      update(Math.max(0, parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)));
    };
    // 不观察有限宽的卡片自身：等比收窄后的尺寸不是聊天栏可用宽度。
    const observer = new ResizeObserver(([entry]) => { if (entry) update(entry.contentRect.width); });
    observer.observe(parent);
    window.addEventListener("resize", measure);
    measure();
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
  }, []);
  return { root, ...size };
}

export function useMediaGeometry(root: RefObject<HTMLElement | null>, geometry: string) {
  useLayoutEffect(() => {
    root.current?.dispatchEvent(new Event(TIMELINE_GEOMETRY_EVENT, { bubbles: true }));
  }, [root, geometry]);
}
