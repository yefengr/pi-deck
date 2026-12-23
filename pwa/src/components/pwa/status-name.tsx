import { Popover } from "@mantine/core";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useFloatingSafeMiddlewares } from "@/lib/ui/safe-area";
import { swipeBlocked } from "./swipe-guards";

const HOVER_EXIT_MS = 180;
const NAME_OPEN_EVENT = "pwa-status-name-open";
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

function measureBranch(text: string, probe: HTMLElement, width: number) {
  const fits = (candidate: string) => {
    probe.textContent = candidate;
    const measured = probe.getBoundingClientRect().width;
    probe.textContent = "";
    return measured <= width;
  };
  if (fits(text)) return text;
  // 只截 Git；用实际排版测量，保留可辨认的首尾且不切断字素。
  const chars = segmenter ? Array.from(segmenter.segment(text), ({ segment }) => segment) : Array.from(text);
  const shorten = (count: number) => {
    if (count < 2) return "…";
    const head = Math.floor(count / 2);
    return `${chars.slice(0, head).join("")}…${chars.slice(head - count).join("")}`;
  };
  let low = 0;
  let high = chars.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(shorten(mid))) low = mid;
    else high = mid - 1;
  }
  return shorten(low);
}

export function StatusName({ value, middle = false, className, id }: { value: string; middle?: boolean; className?: string; id?: string }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const dropdown = useRef<HTMLDivElement>(null);
  const exitTimer = useRef<number>(null);
  const [fit, setFit] = useState({ value, clipped: false, text: value });
  const [mode, setMode] = useState<"hover" | "pinned" | null>(null);
  const middlewares = useFloatingSafeMiddlewares();
  const clipped = fit.value === value && fit.clipped;
  const opened = Boolean(mode && clipped);
  const cancelExit = useCallback(() => {
    if (exitTimer.current !== null) window.clearTimeout(exitTimer.current);
    exitTimer.current = null;
  }, []);
  const close = useCallback(() => { cancelExit(); setMode(null); }, [cancelExit]);

  useLayoutEffect(() => {
    const element = anchor.current;
    if (!element) return;
    close();
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      if (!width) return;
      const text = probe.current ? measureBranch(value, probe.current, width) : value;
      const clipped = middle ? text !== value : element.scrollWidth > element.clientWidth;
      setFit(current => current.value === value && current.clipped === clipped && current.text === text ? current : { value, clipped, text });
      if (!clipped) close();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    document.fonts.addEventListener("loadingdone", measure);
    measure();
    return () => {
      observer.disconnect();
      document.fonts.removeEventListener("loadingdone", measure);
      cancelExit();
    };
  }, [value, middle, cancelExit, close]);

  useLayoutEffect(() => {
    const element = anchor.current;
    const root = element?.closest<HTMLElement>(".pwa-root");
    if (!opened || !element || !root) return;
    const drawer = element.closest<HTMLElement>(".pwa-session-status-drawer");
    const dismissIfHidden = () => {
      if (element.closest('[inert], [aria-hidden="true"]')) close();
    };
    const observer = new MutationObserver(dismissIfHidden);
    for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
      observer.observe(parent, { attributes: true, attributeFilter: ["inert", "aria-hidden"] });
      if (parent === root) break;
    }
    dismissIfHidden();
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || swipeBlocked(drawer ?? root)) return;
      event.preventDefault();
      event.stopPropagation();
      if (mode === "pinned" && document.activeElement === document.body) element.focus({ preventScroll: true });
      close();
    };
    const lostFocus = (event: FocusEvent) => {
      if (event.target !== element && !(event.target instanceof Node && dropdown.current?.contains(event.target))) close();
    };
    const scroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(element)) close();
    };
    const otherName = (event: Event) => { if ((event as CustomEvent<HTMLElement>).detail !== element) close(); };
    root.addEventListener(NAME_OPEN_EVENT, otherName);
    document.addEventListener("keydown", escape, true);
    document.addEventListener("focusin", lostFocus);
    document.addEventListener("scroll", scroll, true);
    return () => {
      observer.disconnect();
      root.removeEventListener(NAME_OPEN_EVENT, otherName);
      document.removeEventListener("keydown", escape, true);
      document.removeEventListener("focusin", lostFocus);
      document.removeEventListener("scroll", scroll, true);
    };
  }, [opened, mode, close]);

  const open = (next: "hover" | "pinned") => {
    cancelExit();
    if (!clipped) return;
    const element = anchor.current;
    element?.closest(".pwa-root")?.dispatchEvent(new CustomEvent(NAME_OPEN_EVENT, { detail: element }));
    setMode(current => current === "pinned" ? current : next);
  };
  const leave = () => {
    cancelExit();
    const selection = window.getSelection();
    if (selection?.isCollapsed === false && dropdown.current?.contains(selection.anchorNode)) return;
    if (mode === "hover" && !anchor.current?.matches(":focus-visible")) exitTimer.current = window.setTimeout(close, HOVER_EXIT_MS);
  };
  const activate = () => {
    if (window.getSelection()?.isCollapsed === false) return;
    if (mode === "pinned") close();
    else {
      anchor.current?.focus({ preventScroll: true });
      open("pinned");
    }
  };

  return <Popover opened={opened} onDismiss={close} withRoles={false} closeOnEscape={false} position="bottom" offset={6}
    classNames={{ dropdown: "pwa-status-name-full" }} middlewares={middlewares} floatingStrategy="fixed"
    portalProps={{ target: ".pwa-root" }} zIndex="var(--pwa-z-device-panel)" transitionProps={{ duration: 0 }}>
    <Popover.Target>
      <span ref={anchor} id={id} className={`pwa-status-name${className ? ` ${className}` : ""}`} data-cut={clipped || undefined}
        role={clipped ? "button" : undefined} tabIndex={clipped ? 0 : undefined} aria-label={clipped ? value : undefined}
        aria-expanded={clipped ? opened : undefined} data-swipe-ignore={clipped || undefined}
        onPointerEnter={event => { if (event.pointerType === "mouse") open("hover"); }} onPointerLeave={leave}
        onFocus={event => { if (event.currentTarget.matches(":focus-visible")) open("hover"); }}
        onClick={clipped ? activate : undefined} onKeyDown={event => {
          if (!clipped || (event.key !== "Enter" && event.key !== " ") || event.repeat) return;
          event.preventDefault();
          activate();
        }}>
        {fit.value === value ? fit.text : value}
        {middle ? <span ref={probe} className="pwa-status-name-probe" aria-hidden="true" /> : null}
      </span>
    </Popover.Target>
    <Popover.Dropdown ref={dropdown} role="tooltip" data-branch={middle || undefined} data-swipe-ignore onPointerEnter={cancelExit} onPointerLeave={leave}>{value}</Popover.Dropdown>
  </Popover>;
}
