import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ActionIcon } from "@mantine/core";
import { List } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { DocumentHeading } from "./file-text-content";
import { pwaMotionShiftDisabled, usePwaMotionDuration } from "./use-pwa-motion";
import { pwaSpringProgress } from "@/lib/ui/motion";
import "./reader-document.css";

export type ReaderTocProps = { headings: readonly DocumentHeading[]; scroll: HTMLElement | null; partial?: boolean };

const PREFERENCE_KEY = "pi-deck-reader-toc";
const DEFAULT_OPEN_WIDTH = 640;
const SIDE_LAYOUT_WIDTH = 540;
// 源码视图和分屏／抽屉切换都复用当前阅读器的正文容器。
const defaultsByBody = new WeakMap<HTMLElement, boolean>();

function readPreference() {
  try {
    const stored = localStorage.getItem(PREFERENCE_KEY);
    return stored === "open" ? true : stored === "closed" ? false : null;
  } catch { return null; }
}

function useReaderTocLayout(body: HTMLElement | null) {
  const [layout, setLayout] = useState<{ body: HTMLElement; side: boolean; defaultOpened: boolean }>();
  useLayoutEffect(() => {
    if (!body) return;
    const measure = () => {
      const width = body.closest(".pwa-tool-reader")?.getBoundingClientRect().width;
      if (!width) return;
      const defaultOpened = defaultsByBody.get(body) ?? (width >= DEFAULT_OPEN_WIDTH);
      defaultsByBody.set(body, defaultOpened);
      const side = width >= SIDE_LAYOUT_WIDTH;
      setLayout(previous => previous?.body === body && previous.side === side ? previous : { body, side, defaultOpened });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [body]);
  return layout?.body === body ? layout : undefined;
}

function headingElement(scroll: HTMLElement, id: string) {
  const element = scroll.ownerDocument.getElementById(id);
  return element && scroll.contains(element) ? element : null;
}

export function ReaderToc({ headings, scroll, partial = false }: ReaderTocProps) {
  const { t } = useI18n();
  const tocId = useId();
  const body = scroll?.parentElement ?? null;
  const layout = useReaderTocLayout(headings.length >= 2 ? body : null);
  const scrollDuration = usePwaMotionDuration("--pwa-duration-scroll-latest");
  const [preference, setPreference] = useState(readPreference);
  const opened = !!body && !!layout && (preference ?? layout.defaultOpened);
  const [active, setActive] = useState<string>();
  const glideFrame = useRef<number | null>(null);
  const destination = useRef<{ id: string; top: number; headings: readonly DocumentHeading[] } | null>(null);
  const stopGlide = useCallback(() => {
    if (glideFrame.current !== null) cancelAnimationFrame(glideFrame.current);
    glideFrame.current = null;
    destination.current = null;
  }, []);
  useEffect(() => {
    if (!scroll) return;
    scroll.addEventListener("wheel", stopGlide, { passive: true });
    scroll.addEventListener("touchstart", stopGlide, { passive: true });
    scroll.addEventListener("pointerdown", stopGlide, { passive: true });
    return () => {
      stopGlide();
      scroll.removeEventListener("wheel", stopGlide);
      scroll.removeEventListener("touchstart", stopGlide);
      scroll.removeEventListener("pointerdown", stopGlide);
    };
  }, [scroll, stopGlide]);
  const tocScroll = useRef<HTMLDivElement>(null);
  const updateActive = useCallback(() => {
    if (!scroll || glideFrame.current !== null) return;
    const top = scroll.getBoundingClientRect().top + scroll.clientTop;
    const target = destination.current;
    if (target?.headings === headings && Math.abs(scroll.scrollTop - target.top) <= 1) {
      // 末尾章节可能无法对齐顶边；只要刚跳到的标题还在正文视野内，就保持这一选择。
      const targetTop = headingElement(scroll, target.id)?.getBoundingClientRect().top;
      if (targetTop !== undefined && targetTop >= top - 1 && targetTop < top + scroll.clientHeight) return;
    }
    destination.current = null;
    const atBottom = scroll.scrollTop > 0 && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1;
    const current = atBottom ? headings.at(-1) : headings.findLast(heading => {
      const element = headingElement(scroll, heading.id);
      return element && element.getBoundingClientRect().top <= top + 1;
    });
    setActive((current ?? headings[0])?.id);
  }, [scroll, headings]);
  useEffect(() => {
    if (!scroll) return;
    const frame = requestAnimationFrame(updateActive);
    scroll.addEventListener("scroll", updateActive, { passive: true });
    const observer = new ResizeObserver(updateActive);
    observer.observe(scroll);
    if (scroll.firstElementChild) observer.observe(scroll.firstElementChild);
    return () => { cancelAnimationFrame(frame); scroll.removeEventListener("scroll", updateActive); observer.disconnect(); };
  }, [scroll, updateActive]);
  useLayoutEffect(() => {
    const container = tocScroll.current;
    const selected = container?.querySelector<HTMLElement>('[aria-current="location"]');
    if (!opened || !container || !selected) return;
    const revealActive = () => {
      const bounds = container.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      // 只移动目录自身，不让 scrollIntoView 带动阅读器或页面。
      if (layout.side) {
        if (item.top < bounds.top || item.height > bounds.height) container.scrollTop += Math.round(item.top - bounds.top);
        else if (item.bottom > bounds.bottom) container.scrollTop += Math.ceil(item.bottom - bounds.bottom);
      } else {
        if (item.left < bounds.left) container.scrollLeft -= Math.ceil(bounds.left - item.left);
        else if (item.right > bounds.right) container.scrollLeft += Math.ceil(item.right - bounds.right);
      }
    };
    revealActive();
    const observer = new ResizeObserver(revealActive);
    observer.observe(container);
    observer.observe(selected);
    return () => observer.disconnect();
  }, [opened, layout, active, headings]);
  if (headings.length < 2) return null;
  const jump = (heading: DocumentHeading) => {
    if (!scroll) return;
    const target = headingElement(scroll, heading.id);
    if (!target) return;
    const top = Math.max(0, Math.min(scroll.scrollHeight - scroll.clientHeight, scroll.scrollTop + target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientTop));
    stopGlide();
    destination.current = { id: heading.id, top, headings };
    if (pwaMotionShiftDisabled(scroll) || scrollDuration <= 0) scroll.scrollTo({ top, behavior: "auto" });
    else {
      const from = scroll.scrollTop;
      let start: number | null = null;
      const step = (now: number) => {
        if (!scroll.isConnected) { glideFrame.current = null; return; }
        start ??= now;
        const progress = pwaSpringProgress((now - start) / scrollDuration);
        scroll.scrollTo({ top: from + (top - from) * progress, behavior: "auto" });
        glideFrame.current = progress < 1 ? requestAnimationFrame(step) : null;
      };
      glideFrame.current = requestAnimationFrame(step);
    }
    setActive(heading.id);
  };
  const toggle = () => {
    const next = !opened;
    setPreference(next);
    try { localStorage.setItem(PREFERENCE_KEY, next ? "open" : "closed"); } catch { /* 当次开关仍可使用 */ }
  };
  return <>
    <ActionIcon className="pwa-icon-button pwa-reader-toc-toggle" aria-label={t.files.contents} title={opened ? t.files.closeContents : t.files.contents}
      aria-expanded={opened} aria-controls={opened ? tocId : undefined} onClick={toggle}><List size={20} aria-hidden="true" /></ActionIcon>
    {opened ? createPortal(<nav id={tocId} className="pwa-reader-toc" data-layout={layout.side ? "side" : "strip"} aria-label={t.files.contents}>
      <div className="pwa-reader-toc-head" aria-hidden="true">{t.files.contents}</div>
      <div ref={tocScroll} className="pwa-reader-toc-scroll">
        {headings.map(heading => <button key={heading.id} type="button" className="pwa-reader-toc-item" title={heading.text} data-level={heading.level}
          data-reader-current={heading.id === active ? "true" : undefined} aria-current={heading.id === active ? "location" : undefined}
          onClick={() => jump(heading)}>{heading.text}</button>)}
      </div>
      {partial ? <div className="pwa-reader-toc-notice">{t.files.partialContents}</div> : null}
    </nav>, body) : null}
  </>;
}
