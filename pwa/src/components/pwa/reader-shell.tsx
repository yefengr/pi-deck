import { useCallback, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ActionIcon, Drawer, Transition } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { ChevronLeft, X } from "lucide-react";
import { useSwipe } from "./use-swipe";
import { useDrawerSwipeClose } from "./use-drawer-swipe-close";
import { PWA_DRAWER_EASE, pwaDrawerTransitions, pwaFadeTransition, useDrawerMoving, usePwaMotionDuration } from "./use-pwa-motion";
import { ReaderLayoutContext } from "./reader-layout";
import { useReaderSurface } from "./reader-session";
import { readerHasOverlay } from "./reader-shared";
import { READER_TOC_DISMISS_EVENT, READER_TOC_POPOVER } from "./use-outside-tap-guard";
import { preserveReaderVideo } from "./reader-media";
import { MOBILE_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { notifyTimelineOverlayExit } from "@/lib/pwa/timeline-viewport-observers";
import "./tool-reader.css";

type ReaderShellProps = {
  opened: boolean;
  onClose: () => void;
  onExitTransitionEnd?: () => void;
  onEnterTransitionEnd?: () => void;
  title: string;
  titleNode?: ReactNode;
  closeLabel: string;
  historyKey: string;
  className?: string;
  describedBy?: string;
  actions?: ReactNode;
  children: ReactNode;
  lightbox?: boolean;
  secondary?: boolean;
  covered?: boolean;
  imageEnter?: boolean;
  publicationId?: string;
  attachmentId?: string;
  onSurface?: (element: HTMLDivElement | null) => void;
};

/** Portal 目标不随布局变化。只移动承载节点，保留滚动容器、选中的源码视图和媒体手势状态。 */
function useReaderMount(heading: string, onSurface: ReaderShellProps["onSurface"]) {
  const [container] = useState(() => {
    const element = document.createElement("div");
    element.className = "pwa-reader-contents";
    return element;
  });
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const restoreMedia = useRef<ReturnType<typeof preserveReaderVideo>>(undefined);
  const position = useRef<{ node: HTMLElement; top: number; left: number } | null>(null);
  const attach = useCallback((next: HTMLDivElement | null) => {
    if (next) {
      next.append(container);
      if (restoreMedia.current) queueMicrotask(restoreMedia.current);
      restoreMedia.current = undefined;
      // Mantine 只为 Drawer.Title 自动设置标签；这里的标题与正文一起迁移。
      next.setAttribute("aria-labelledby", heading);
      const saved = position.current;
      if (saved && container.contains(saved.node)) saved.node.scrollTo(saved.left, saved.top);
      position.current = null;
      const focus = previousFocus.current;
      // Mantine 的焦点陷阱在下一任务才执行。让它也落到原控件，而不是把焦点拉回标题。
      container.querySelector("[data-autofocus]")?.removeAttribute("data-autofocus");
      const restore = focus && container.contains(focus) ? focus : null;
      (restore ?? container.querySelector("h2"))?.setAttribute("data-autofocus", "");
      restore?.focus({ preventScroll: true });
      previousFocus.current = null;
    } else {
      restoreMedia.current = preserveReaderVideo(container);
      const node = container.querySelector<HTMLElement>(".pwa-file-reader-scroll, .pwa-tool-reader-scroll");
      if (node) position.current = { node, top: node.scrollTop, left: node.scrollLeft };
      const focus = document.activeElement;
      previousFocus.current = focus instanceof HTMLElement && container.contains(focus) ? focus : null;
    }
    setSurface(next);
    onSurface?.(next);
  }, [container, heading, onSurface]);
  return { attach, container, surface };
}

export function ReaderShell({ opened, onClose, onExitTransitionEnd, onEnterTransitionEnd, title, titleNode, closeLabel, historyKey, className = "", describedBy, actions, children, lightbox, secondary = false, covered, imageEnter, publicationId, attachmentId, onSurface }: ReaderShellProps) {
  const layout = useContext(ReaderLayoutContext);
  const dock = layout?.split && !lightbox ? layout.target : null;
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY, undefined, { getInitialValueInEffect: false });
  const heading = useId();
  const { container, attach, surface } = useReaderMount(heading, onSurface);
  const { close, instant, skipExit, resetSkipExit } = useReaderSurface(opened, historyKey, surface, onClose, secondary);
  const duration = usePwaMotionDuration(lightbox ? imageEnter ? "--pwa-duration-image-in" : "--pwa-duration-fade" : dock ? "--pwa-duration-sidebar" : "--pwa-duration-drawer");
  const out = usePwaMotionDuration(lightbox ? "--pwa-duration-image-out" : dock ? "--pwa-duration-fade" : "--pwa-duration-drawer-out");
  const motion = useDrawerMoving(opened);
  const { drag, canSwipe } = useDrawerSwipeClose({ surface, opened, direction: "right", requestClose: close, skipExit, resetSkipExit });
  useSwipe(surface, { direction: "right", enabled: opened && mobile && !lightbox, onSwipe: close, canSwipe, drag });
  const enter = () => { motion.onEnterTransitionEnd(); onEnterTransitionEnd?.(); };
  const exit = () => {
    const workspace = surface?.closest<HTMLElement>(".pwa-root") ?? null;
    onExitTransitionEnd?.();
    notifyTimelineOverlayExit(workspace);
  };
  const previousDock = useRef(dock);
  useLayoutEffect(() => {
    if (previousDock.current === dock) return;
    previousDock.current = dock;
    // 断点切换可能中断 Transition，新的已打开表面不会补发进入回调。
    if (opened) enter();
    else if (motion.moving && surface) exit();
  });
  useLayoutEffect(() => {
    if (!opened || !surface) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      if (dock && !surface.contains(document.activeElement)) return;
      const popover = surface.querySelector(READER_TOC_POPOVER);
      if (popover) {
        if (surface.closest("[data-reader-resizing], [data-sidebar-resizing], [inert]") || readerHasOverlay(surface)) return;
        event.preventDefault();
        popover.dispatchEvent(new Event(READER_TOC_DISMISS_EVENT));
        surface.querySelector<HTMLElement>(".pwa-reader-toc-toggle")?.focus({ preventScroll: true });
        return;
      }
      close();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [opened, surface, dock, close]);
  const file = className === "pwa-file-reader";
  const restoreCloseFocus = useRef(false);
  const attachClose = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    // Host 推翻图片提示时，关闭入口从右侧 X 换成左侧返回，不丢失当前焦点。
    if (restoreCloseFocus.current && document.activeElement === document.body) button.focus({ preventScroll: true });
    restoreCloseFocus.current = false;
    return () => { restoreCloseFocus.current = document.activeElement === button; };
  }, []);
  const controls = <>{actions}
    {mobile && !lightbox ? null : <ActionIcon ref={file ? attachClose : undefined} className="pwa-icon-button pwa-tool-reader-close" aria-label={closeLabel} title={closeLabel} onClick={close}><X size={20} /></ActionIcon>}
  </>;
  const props = {
    "aria-labelledby": heading, "aria-describedby": describedBy, inert: covered || undefined,
    "data-publication-id": publicationId, "data-attachment-id": attachmentId,
    "data-pwa-moving": motion.moving || undefined, "data-image-reader": lightbox || undefined,
  };
  const classes = `pwa-tool-reader ${className}`.trim();
  return <>
    {dock ? createPortal(<Transition mounted={opened} transition={pwaFadeTransition} duration={duration} exitDuration={instant ? 0 : out} onEntered={enter} onExited={exit}>
      {style => <div ref={attach} className={classes} role="region" tabIndex={-1} {...props} style={style} />}
    </Transition>, dock) : <Drawer.Root opened={opened} onClose={close} onEnterTransitionEnd={enter} onExitTransitionEnd={exit}
      position="right" size={mobile || lightbox ? "100%" : "var(--pwa-reader-drawer-width)"}
      withinPortal portalProps={{ target: ".pwa-root" }} zIndex="var(--pwa-z-reader)" trapFocus returnFocus={false} closeOnEscape={false}
      transitionProps={{ transition: lightbox ? pwaFadeTransition : pwaDrawerTransitions.right, duration, exitDuration: instant ? 0 : out, timingFunction: PWA_DRAWER_EASE }}>
      <Drawer.Overlay className={lightbox ? "pwa-scrim pwa-file-reader-overlay" : "pwa-scrim"} data-image-reader={lightbox || undefined} data-covered={covered || undefined} />
      <Drawer.Content ref={attach} classNames={{ content: classes }} {...props} aria-label={title} />
    </Drawer.Root>}
    {opened || surface ? createPortal(<>
      <header className={`pwa-topbar pwa-tool-reader-header${file ? " pwa-file-reader-header" : ""}`}>
        {mobile && !lightbox ? <ActionIcon ref={file ? attachClose : undefined} className="pwa-icon-button pwa-topbar-back pwa-tool-reader-close" aria-label={closeLabel} title={closeLabel} onClick={close}><ChevronLeft size={20} /></ActionIcon> : null}
        <h2 id={heading} className="pwa-tool-reader-title" tabIndex={-1} title={title} aria-label={title}>{titleNode ?? title}</h2>
        {file ? controls : <div className="pwa-tool-reader-actions">{controls}</div>}
      </header>
      <div className={`pwa-tool-reader-body${file ? " pwa-file-reader-body" : ""}`}>{children}</div>
    </>, container) : null}
  </>;
}
