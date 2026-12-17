import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { pwaContentEasing, usePwaMotionDuration } from "./use-pwa-motion";

type Hint = "live" | "history" | null;

/** 退场期间保留布局但不显示新增行，结束时用同一时钟放出气泡、活动区或已到的输出。 */
export function useEmptyHintExit(hint: Hint, hasContent: boolean, listRef: RefObject<HTMLDivElement | null>) {
  const [state, setState] = useState(() => ({ hint, leaving: false }));
  const leaving = state.hint === hint ? state.leaving : hint === null && hasContent && state.hint === "live";
  if (state.hint !== hint) setState({ hint, leaving });
  const slotRef = useRef<HTMLDivElement | null>(null);
  const exitDuration = usePwaMotionDuration("--pwa-duration-empty-out");
  const enterDuration = usePwaMotionDuration("--pwa-duration-message-in");
  useLayoutEffect(() => {
    const slot = slotRef.current;
    const list = listRef.current;
    if (hint !== "live" || !slot || !list) return;
    const saveCenter = () => {
      if (slot.hasAttribute("data-leaving")) return;
      const center = slot.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop + slot.clientHeight / 2;
      slot.style.setProperty("--pwa-empty-center", `${center}px`);
    };
    saveCenter();
    const observer = new ResizeObserver(saveCenter);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [hint, listRef]);
  useLayoutEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setState((current) => ({ ...current, leaving: false })), exitDuration);
    return () => clearTimeout(timer);
  }, [exitDuration, leaving]);
  const previousLeaving = useRef(false);
  useLayoutEffect(() => {
    const wasLeaving = previousLeaving.current;
    previousLeaving.current = leaving;
    const list = listRef.current;
    if (!wasLeaving || leaving || !hasContent || !list) return;
    const easing = pwaContentEasing(list);
    for (const node of list.querySelectorAll<HTMLElement>(":scope > :not(.pwa-chat-empty-slot, .pwa-worktree-source, .pwa-earlier, .pwa-earlier-loading, .pwa-timeline-notice:not(.pwa-timeline-gap), [aria-hidden='true'])")) {
      node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: enterDuration, easing, composite: "replace" });
    }
  }, [enterDuration, hasContent, leaving, listRef]);
  return { leaving, shownHint: hint ?? (leaving ? "live" : null), slotRef };
}
