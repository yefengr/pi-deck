import { useRef, useState, useSyncExternalStore } from "react";
import type { UnifiedSession } from "@/lib/pwa/unified-sessions";
import type { ChatNavigation } from "./session-navigation";
import { beforePinMotion, firstMovedRow, hydratePinLayout, pinAppearance, pinEntries, samePinOrder, sessionPinLayout,
  sessionPinReordered, type SessionPinIntent, type SessionPinLayout } from "./session-pin-layout";
import type { NavigationReading } from "./use-navigation-scroll";

type Commit = {
  layout: SessionPinLayout;
  visible: boolean;
  token?: symbol;
  exits: ReadonlyMap<symbol, string>;
  deferred: ReadonlySet<string>;
  measured: boolean;
};
const emptyKeys = new Set<string>();

function motionKeys(last: Commit, visible: boolean, exits: Commit["exits"], motion: ChatNavigation["pinMotion"]) {
  if (!visible || !last.visible) return emptyKeys;
  const keys = new Set(last.deferred);
  if (motion && motion.token !== last.token) for (const key of motion.keys) keys.add(key);
  for (const [token, key] of exits) if (!last.exits.has(token)) keys.add(key);
  return keys;
}

function sameAppearance(a: SessionPinLayout, b: SessionPinLayout) {
  if (!samePinOrder(a, b)) return false;
  const next = pinEntries(b);
  return pinEntries(a).every(({ row, localOrder }, index) => {
    const other = next[index].row;
    return localOrder === next[index].localOrder && row.pinnedAt === other.pinnedAt && row.createdAt === other.createdAt
      && row.title === other.title && row.projectName === other.projectName && row.launchWorktreeName === other.launchWorktreeName
      && row.navigationWorkspace?.name === other.navigationWorkspace?.name && row.navigationWorkspace?.removed === other.navigationWorkspace?.removed;
  });
}

function crossingPage(before: SessionPinLayout, next: SessionPinLayout, keys: ReadonlySet<string>) {
  const oldPinned = new Set(before.pinned.map(({ row }) => row.key));
  const newPinned = new Set(next.pinned.map(({ row }) => row.key));
  return [...keys].some(key => oldPinned.has(key) !== newPinned.has(key));
}

export function useSessionPinLayout(chat: ChatNavigation, visible: boolean, reading: NavigationReading) {
  const { sessions, computerFilter: { deviceId }, pinMotion, pinPendingKeys: pending } = chat;
  const [intents, setIntents] = useState<ReadonlyMap<string, SessionPinIntent>>(() => new Map());
  const [exits, setExits] = useState<Commit["exits"]>(() => new Map());
  const [priorPending, setPriorPending] = useState(pending);
  if (priorPending !== pending) {
    setPriorPending(pending);
    if ([...intents.keys()].some(key => !pending?.has(key))) setIntents(new Map([...intents].filter(([key]) => pending?.has(key))));
  }
  const order = useRef(0);
  const rows = deviceId === null ? sessions : sessions.filter(row => row.deviceId === deviceId);
  const current = new Map(rows.map(row => [row.key, row]));
  const target = sessionPinLayout(rows, intents, pending);
  const [last, setLast] = useState<Commit>(() => ({ layout: pinAppearance(target), token: pinMotion?.token, exits, visible, deferred: emptyKeys, measured: false }));
  const changedAt = firstMovedRow(last.layout, target);
  const readingAffected = useSyncExternalStore(reading.subscribe, () => reading.affects(changedAt, index => {
    const old = last.layout.pinned[index] ?? last.layout.regular[index - last.layout.pinned.length];
    const next = target.pinned[index] ?? target.regular[index - target.pinned.length];
    return !next || old?.row.key !== next.row.key || old.pinned !== next.pinned
      || !next.pinned && !!last.layout.pinned.length !== !!target.pinned.length;
  }), () => false);
  const hold = visible && (exits.size > 0 || readingAffected);
  const keys = motionKeys(last, visible, exits, pinMotion);
  // 只允许带来源的动作触发；确认、恢复、重挂载和纯分页均直接交接。
  const projection = !hold && keys.size ? beforePinMotion(last.layout, target, keys) : null;
  const moving = projection && (sessionPinReordered(projection, target) || crossingPage(projection, target, keys));
  const measured = !!moving && !last.measured && !samePinOrder(last.layout, projection);
  const frozen = hold ? last.layout : measured ? projection : null;
  const layout = frozen ? hydratePinLayout(frozen, current) : target;
  const animate = !!moving && !measured && !samePinOrder(last.layout, target);
  const deferred = hold || measured ? keys : emptyKeys;
  // 只接收已挂载的布局，不能在 render 时消费动作（并发渲染有可能被丢弃）。
  const commit = (node: HTMLElement | null) => {
    if (!node) return;
    // 旧置顶时间只用于识别组内换位，渲染和操作始终取最新行。
    const snapshot = pinAppearance(layout);
    if (frozen) snapshot.pinned.forEach(({ row }, i) => { row.pinnedAt = frozen.pinned[i].row.pinnedAt; });
    if (last.visible === visible && last.token === pinMotion?.token && last.exits === exits && last.measured === measured
      && last.deferred.size === deferred.size && [...deferred].every(key => last.deferred.has(key)) && sameAppearance(last.layout, snapshot)) return;
    // 在绘制前推进一次测量布局，下一次提交才采集主动换位，业务行和焦点不参与回写。
    setLast({ layout: snapshot, token: pinMotion?.token, exits, visible, deferred, measured });
  };

  const start = (row: UnifiedSession, desired: boolean) => {
    if (pending?.has(row.key) || !chat.canPin?.(row) || !chat.onSetPinned?.(row, desired)) return;
    const intent = { desired, order: ++order.current };
    setIntents(current => new Map(current).set(row.key, intent));
    const token = Symbol();
    setExits(current => new Map(current).set(token, row.key));
    return () => setExits(current => {
      if (!current.has(token)) return current;
      const active = new Map(current);
      active.delete(token);
      return active;
    });
  };

  const changed = firstMovedRow(last.layout, layout) >= 0;
  const structureChanged = changed || last.layout.pinned.length !== layout.pinned.length || last.layout.regular.length !== layout.regular.length;
  return { ...layout, commit, availableRows: current, animate, measured, movingKeys: keys, changed, structureChanged, start };
}
