import { useLayoutEffect, useRef, type RefObject } from "react";
import { pinEntries } from "./session-pin-layout";
import type { useSessionPinLayout } from "./use-session-pin-layout";

type Anchor = { key: string; offset: number };
type Nodes = Map<string, HTMLDivElement>;

// offsetTop 使用滚动区的布局坐标，不把在途 FLIP 的瞬时位移算进下一次校准。
function capture(list: HTMLElement, nodes: Nodes, retained: Set<string>, moving: ReadonlySet<string>): Anchor | undefined {
  if (list.scrollTop <= 0 || !list.clientHeight) return;
  let nearest: Anchor | undefined;
  let distance = Infinity;
  for (const [key, node] of nodes) {
    if (!retained.has(key) || moving.has(key)) continue;
    const offset = node.offsetTop - list.scrollTop;
    const delta = offset + node.offsetHeight <= 0 ? Math.abs(offset) : Math.max(0, offset);
    if (delta >= distance) continue;
    distance = delta;
    nearest = { key, offset };
    if (!distance) break;
  }
  return nearest;
}

export function useNavigationAnchor(root: RefObject<HTMLElement | null>, nodes: RefObject<Nodes>,
  layout: ReturnType<typeof useSessionPinLayout>, restoreScrollTop?: number) {
  const before = useRef<Anchor | undefined>(undefined);
  const restoring = useRef(restoreScrollTop);
  // 注册在 useFlipLayout 之前：新布局先补偿真实高度差，然后才测量换位终点。
  useLayoutEffect(() => {
    restoring.current = restoreScrollTop;
    const anchor = before.current;
    before.current = undefined;
    const list = root.current;
    const row = anchor && nodes.current.get(anchor.key);
    if (!list || !anchor || !row) return;
    const top = Math.max(0, Math.min(list.scrollHeight - list.clientHeight, row.offsetTop - anchor.offset));
    if (Math.abs(top - list.scrollTop) >= 0.5) list.scrollTo({ top, behavior: "instant" });
  });
  return () => {
    const list = root.current;
    if (!list || !layout.changed || restoreScrollTop !== undefined && restoring.current !== restoreScrollTop) return;
    before.current = capture(list, nodes.current, new Set(pinEntries(layout).map(({ row }) => row.key)), layout.movingKeys);
  };
}
