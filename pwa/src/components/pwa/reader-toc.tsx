import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ActionIcon, Transition } from "@mantine/core";
import { List } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { MOBILE_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import type { DocumentHeading } from "./file-text-content";
import { readerFocusable } from "./reader-shared";
import { READER_TOC_DISMISS_EVENT } from "./use-outside-tap-guard";
import { pwaMotionShiftDisabled, usePwaMenuTransition, usePwaMotionDuration } from "./use-pwa-motion";
import { pwaSpringProgress } from "@/lib/ui/motion";
import "./reader-document.css";

export type ReaderTocProps = { headings: readonly DocumentHeading[]; scroll: HTMLElement | null; partial?: boolean };

const PREFERENCE_KEY = "pi-deck-reader-toc";
const SIDE_LAYOUT_WIDTH = 760;

function readSidePreference() {
  try { return localStorage.getItem(PREFERENCE_KEY) !== "closed"; }
  catch { return true; }
}

function useReaderTocLayout(body: HTMLElement | null) {
  const [layout, setLayout] = useState<{ body: HTMLElement; side: boolean; opened: boolean }>();
  useLayoutEffect(() => {
    if (!body) return;
    const mobile = window.matchMedia(MOBILE_LAYOUT_QUERY);
    // 由浏览器解析 env()/calc()，安全区单独变化时也会触发测量。分屏已把右安全区归零。
    const probe = document.createElement("div");
    probe.style.cssText = "position:absolute;inset:0 var(--pwa-safe-right) auto 0;height:0;visibility:hidden;pointer-events:none";
    body.append(probe);
    let previous: boolean | undefined;
    const measure = () => {
      const side = !mobile.matches && probe.getBoundingClientRect().width >= SIDE_LAYOUT_WIDTH;
      if (side === previous) return;
      previous = side;
      setLayout({ body, side, opened: side && readSidePreference() });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(probe);
    mobile.addEventListener("change", measure);
    return () => {
      observer.disconnect();
      mobile.removeEventListener("change", measure);
      probe.remove();
    };
  }, [body]);
  const setOpened = useCallback((opened: boolean) => {
    if (layout?.side) {
      try { localStorage.setItem(PREFERENCE_KEY, opened ? "open" : "closed"); } catch { /* 本次选择仍生效 */ }
    }
    setLayout(previous => previous && { ...previous, opened });
  }, [layout?.side]);
  return { side: layout?.side, opened: layout?.body === body && layout.opened, setOpened };
}

function headingElement(scroll: HTMLElement, id: string) {
  const element = scroll.ownerDocument.getElementById(id);
  return element && scroll.contains(element) ? element : null;
}

function useChapters(scroll: HTMLElement | null, headings: readonly DocumentHeading[]) {
  const scrollDuration = usePwaMotionDuration("--pwa-duration-scroll-latest");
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
  return { active: active ?? headings[0]?.id, jump };
}

function useRevealChapter(opened: boolean, active: string | undefined, headings: readonly DocumentHeading[]) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = list.current;
    const selected = container?.querySelector<HTMLElement>('[aria-current="location"]');
    if (!opened || !container || !selected) return;
    const revealActive = () => {
      // 只滚目录，用布局坐标避免浮层缩放和 scrollIntoView 影响正文位置。
      const top = selected.offsetTop;
      const bottom = top + selected.offsetHeight;
      if (top < container.scrollTop || selected.offsetHeight > container.clientHeight) container.scrollTop = top;
      else if (bottom > container.scrollTop + container.clientHeight) container.scrollTop = bottom - container.clientHeight;
    };
    revealActive();
    const observer = new ResizeObserver(revealActive);
    observer.observe(container);
    observer.observe(selected);
    return () => observer.disconnect();
  }, [opened, active, headings]);
  return list;
}

type PanelProps = Pick<ReaderTocProps, "headings" | "partial"> & {
  id: string;
  active?: string;
  opened: boolean;
  trigger: RefObject<HTMLButtonElement | null>;
  select: (heading: DocumentHeading) => void;
  dismiss: (event: Event) => void;
  style?: CSSProperties;
};

function TocPanel({ id, active, opened, headings, partial, trigger, select, dismiss, style }: PanelProps) {
  const { t } = useI18n();
  const panel = useRef<HTMLElement>(null);
  const list = useRevealChapter(opened, active, headings);
  const popover = !!style;
  useLayoutEffect(() => {
    const nav = panel.current;
    const button = trigger.current;
    const body = nav?.parentElement;
    if (!opened || !body || !nav || !button) return;
    if (popover || document.activeElement === button) {
      (nav.querySelector<HTMLElement>('[aria-current="location"]') ?? nav.querySelector("button"))?.focus({ preventScroll: true });
    }
    if (!popover) return;
    const position = () => {
      const right = body.getBoundingClientRect().right - button.getBoundingClientRect().right;
      nav.style.setProperty("--pwa-toc-anchor-right", `${right}px`);
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(body);
    observer.observe(button);
    const header = button.closest("header");
    if (header) observer.observe(header);
    const title = header?.querySelector("h2");
    if (title) observer.observe(title);
    nav.addEventListener(READER_TOC_DISMISS_EVENT, dismiss);
    return () => {
      observer.disconnect();
      nav.removeEventListener(READER_TOC_DISMISS_EVENT, dismiss);
    };
  }, [popover, opened, trigger, dismiss]);
  return <nav ref={panel} id={id} className={popover ? "pwa-reader-toc pwa-menu-motion" : "pwa-reader-toc"} aria-label={t.files.contents}
    data-layout={popover ? "popover" : "side"} data-position={popover ? "bottom-end" : undefined} style={style} inert={!opened} aria-hidden={!opened || undefined}>
    <div className="pwa-reader-toc-head" aria-hidden="true">{t.files.contents}</div>
    <div ref={list} className="pwa-reader-toc-scroll">
      {headings.map(heading => <button key={heading.id} type="button" className="pwa-reader-toc-item" title={heading.text} data-level={heading.level}
        data-reader-current={heading.id === active ? "true" : undefined} aria-current={heading.id === active ? "location" : undefined}
        onClick={() => select(heading)}>{heading.text}</button>)}
    </div>
    {partial ? <div className="pwa-reader-toc-notice">{t.files.partialContents}</div> : null}
  </nav>;
}

export function ReaderToc({ headings, scroll, partial = false }: ReaderTocProps) {
  const { t } = useI18n();
  const id = useId();
  const body = headings.length >= 2 ? scroll?.parentElement ?? null : null;
  const { side, opened, setOpened } = useReaderTocLayout(body);
  const { active, jump } = useChapters(scroll, headings);
  const trigger = useRef<HTMLButtonElement>(null);
  const transition = usePwaMenuTransition();
  const dismiss = useCallback((event?: Event) => {
    setOpened(false);
    // 鼠标点外时不能把已转移到链接、输入框等控件的焦点拉回阅读器。
    const panel = event?.currentTarget;
    if (panel instanceof HTMLElement && !panel.contains(document.activeElement) && readerFocusable(document.activeElement)) return;
    trigger.current?.focus({ preventScroll: true });
  }, [setOpened]);
  if (headings.length < 2) return null;
  const select = (heading: DocumentHeading) => {
    jump(heading);
    if (!side) dismiss();
  };
  const props = { id, active, opened, headings, partial, trigger, select, dismiss };
  return <>
    <ActionIcon ref={trigger} className="pwa-icon-button pwa-reader-toc-toggle" aria-label={t.files.contents} title={opened ? t.files.closeContents : t.files.contents}
      aria-expanded={opened} aria-controls={opened ? id : undefined} onClick={() => opened ? dismiss() : setOpened(true)}><List size={20} aria-hidden="true" /></ActionIcon>
    {body && createPortal(side ? opened && <TocPanel {...props} /> : <Transition mounted={opened} {...transition}>
      {style => <TocPanel {...props} style={style} />}
    </Transition>, body)}
  </>;
}
