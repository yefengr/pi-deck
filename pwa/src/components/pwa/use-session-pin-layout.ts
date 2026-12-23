import { useLayoutEffect, useRef, useState } from "react";
import type { UnifiedSession } from "@/lib/pwa/unified-sessions";
import { sessionPinLayout, sessionPinReordered, type SessionPinIntent, type SessionPinLayout } from "./session-pin-layout";

type PinExitState = { layout: SessionPinLayout; active: symbol[]; unpinned: ReadonlySet<string> };

export function useSessionPinLayout(rows: readonly UnifiedSession[], filterId: string | null, pending: ReadonlySet<string> | undefined, submit?: (row: UnifiedSession, pinned: boolean) => boolean) {
  const [intents, setIntents] = useState<ReadonlyMap<string, SessionPinIntent>>(() => new Map());
  const [exit, setExit] = useState<PinExitState | null>(null);
  const [priorPending, setPriorPending] = useState(pending);
  if (priorPending !== pending) {
    setPriorPending(pending);
    if ([...intents.keys()].some(key => !pending?.has(key))) setIntents(new Map([...intents].filter(([key]) => pending?.has(key))));
  }
  const order = useRef(0);
  const previous = useRef<{ filterId: string | null; layout: SessionPinLayout; exit: PinExitState | null } | null>(null);
  const layout = exit?.layout ?? sessionPinLayout(filterId === null ? rows : rows.filter(row => row.deviceId === filterId), intents, pending);
  const animate = () => {
    const prior = previous.current;
    if (!prior || prior.filterId !== filterId) return false;
    // 很快的取消置顶也可能在菜单退出前就落到未加载页，此时仍需要给留下的行补位。
    const unpinnedBeyondPage = prior.exit && !exit && [...prior.exit.unpinned].some(key =>
      !layout.pinned.some(({ row }) => row.key === key) && !layout.regular.some(({ row }) => row.key === key));
    return sessionPinReordered(prior.layout, layout) || !!unpinnedBeyondPage;
  };
  useLayoutEffect(() => { previous.current = { filterId, layout, exit }; });

  const start = (row: UnifiedSession, desired: boolean) => {
    if (!submit?.(row, desired)) return;
    const intent = { desired, order: ++order.current };
    setIntents(current => new Map(current).set(row.key, intent));
    const token = Symbol();
    setExit(current => ({ layout: current?.layout ?? layout, active: [...(current?.active ?? []), token],
      unpinned: !desired ? new Set([...(current?.unpinned ?? []), row.key]) : current?.unpinned ?? new Set() }));
    return () => setExit(current => {
      if (!current?.active.includes(token)) return current;
      const active = current.active.filter(item => item !== token);
      return active.length ? { ...current, active } : null;
    });
  };

  return { ...layout, animate, start };
}
