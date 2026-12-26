import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useState } from "react";
import { compareSessions, type PairedSessionDevice, type UnifiedSession } from "./unified-sessions";
import type { UnifiedSessions, UnifiedSessionDeviceState } from "./use-unified-sessions";
import { coverage, localTail, pinDifferences, renderFace, SESSION_BATCH, sessionFace, type SessionFace } from "./session-window";

const DISCOVERY_WAIT_MS = 5_000;
type Inputs = {
  owner: string | null; devices: readonly PairedSessionDevice[]; filter: string | null;
  unified: UnifiedSessions; online: { has: (id: string) => boolean };
  pending: readonly string[]; unavailable: boolean; retryDiscovery: () => void;
  localReady: boolean; localFailed: boolean; retryLocal: () => void;
  localPins: ReadonlySet<string>;
};
type WindowState = { rows: SessionFace[]; capacity: number; depth: Map<string, number> };
type Motion = { token: symbol; keys: ReadonlySet<string> };
type Memory = {
  owner: string | null; filter: string | null; paired: Map<string, string | undefined>;
  windows: Map<string | null, WindowState>; faces: Map<string, SessionFace>;
  notices: Map<string, symbol>; motion?: Motion; activeReaders: Map<string, symbol>;
};

function currentMemory(input: Inputs, previous?: Memory): Memory {
  const { owner, devices, filter, unified: { deviceReads } } = input;
  const paired = new Map(devices.map(device => [device.deviceId, device.pairedAt]));
  const prior = previous?.owner === owner ? previous : undefined;
  const memory: Memory = { owner, filter, paired, windows: new Map(prior?.windows), faces: new Map(prior?.faces),
    notices: new Map(prior?.notices), motion: prior?.motion, activeReaders: new Map() };
  if (!prior) return memory;
  for (const [id, pairedAt] of prior.paired) {
    const replaced = !paired.has(id) || paired.get(id) !== pairedAt;
    if (!replaced && deviceReads.get(id)?.error !== "unauthorized") continue;
    memory.notices.delete(id);
    memory.motion = undefined;
    if (replaced) memory.windows.delete(id);
    for (const [key, face] of memory.faces) if (face.deviceId === id) memory.faces.delete(key);
    for (const [key, view] of memory.windows) {
      const depth = new Map(view.depth);
      depth.delete(id);
      memory.windows.set(key, { ...view, depth, rows: view.rows.filter(row => row.deviceId !== id) });
    }
  }
  return memory;
}

function collect(input: Inputs, memory: Memory, sources: Map<string, UnifiedSessionDeviceState | undefined>) {
  const { filter, unified: { sessions, deviceReads } } = input;
  const projects = new Map<string, string>();
  for (const face of memory.faces.values()) if (face.projectId && face.projectName) projects.set(`${face.deviceId}\0${face.projectId}`, face.projectName);
  for (const [id, read] of deviceReads) for (const project of read.projects) projects.set(`${id}\0${project.project_id}`, project.name);
  const candidates = new Map<string, SessionFace>();
  const actual = new Map<string, UnifiedSession>();
  for (const row of sessions) {
    if (filter !== null && filter !== row.deviceId) continue;
    actual.set(row.key, row);
    const old = memory.faces.get(row.key);
    const face = sessionFace(row, memory.paired.get(row.deviceId), old, projects.get(`${row.deviceId}\0${row.projectId ?? old?.projectId}`));
    // 本页明确的取消不能被稍晚才写回的旧历史覆盖。
    if (!sources.has(row.deviceId) && old?.slotId) face.pinnedAt = old.pinnedAt;
    candidates.set(row.key, face);
  }
  for (const face of memory.faces.values()) {
    if (filter !== null && filter !== face.deviceId || !face.slotId || sources.has(face.deviceId) || candidates.has(face.key)) continue;
    candidates.set(face.key, face);
  }
  return { actual, candidates, sorted: [...candidates.values()].sort(compareSessions) };
}

function publishWindow(memory: Memory, rows: SessionFace[], capacity: number, reads: UnifiedSessions["deviceReads"]) {
  const depth = new Map<string, number>();
  for (const row of rows) {
    const page = row.slotId && reads.get(row.deviceId)?.slotPages.get(row.slotId);
    if (page) depth.set(row.deviceId, Math.max(page, depth.get(row.deviceId) ?? 0));
    const old = memory.faces.get(row.key);
    memory.faces.set(row.key, !row.slotId && old?.slotId && !reads.has(row.deviceId) ? old : row);
  }
  // 其他筛选下保留的旧置顶也不能在下次离线时复活。按槽位索引，避免深页逐行扫描整机。
  const listed = new Map([...reads].map(([id, read]) => [id, new Map(read.slots.map(slot => [slot.slot_id, slot]))]));
  for (const [key, face] of memory.faces) {
    const read = reads.get(face.deviceId);
    if (!read?.slotsLoaded || read.slotsLoading || read.slotError || !face.slotId) continue;
    const slot = listed.get(face.deviceId)?.get(face.slotId);
    if (slot && slot.session_id !== face.sessionId || !slot && !read.slotCursor) memory.faces.delete(key);
    else if ((slot || read.pinsComplete) && face.pinnedAt !== slot?.pinned_at) {
      memory.faces.set(key, { ...face, pinnedAt: slot?.pinned_at });
    }
  }
  memory.windows.set(memory.filter, { capacity, rows, depth });
}

/** 一次渲染只推演一轮；记忆与网络调度均在提交后生效。 */
function project(input: Inputs, previous: Memory | undefined, visible: boolean, requested?: number) {
  const { filter, unavailable, online, pending, unified: { deviceReads }, localReady, localPins } = input;
  const memory = currentMemory(input, previous);
  const sources = new Map<string, UnifiedSessionDeviceState | undefined>();
  let unknown = false;
  for (const id of memory.paired.keys()) {
    if (filter !== null && filter !== id || unavailable) continue;
    const read = deviceReads.get(id);
    if (read?.error === "unauthorized") continue;
    if (pending.includes(id)) unknown = true;
    if (online.has(id)) sources.set(id, read);
  }
  const { actual, candidates, sorted } = collect(input, memory, sources);
  const view = memory.windows.get(filter);
  const capacity = view?.capacity ?? SESSION_BATCH;
  const frozen = unavailable && !!view?.rows.length;
  const target = requested ?? capacity;
  const proof = coverage(sources, sorted, target);
  const ready = localReady && !unknown;
  const tail = frozen ? localTail(view.rows, sorted.filter(row => actual.has(row.key))) : [];
  const noticeDevices = new Set<string>();
  for (const [id, read] of deviceReads) {
    // 别机尚未回复不抹掉持续可见、已核实的本机动作；新 reader 不继承旧通知。
    const active = visible && sources.has(id) && !pending.includes(id) && read.slotsLoaded && !read.slotError;
    if (active) memory.activeReaders.set(id, read.readerId);
    if (!read.pinNotice || read.pinNotice === memory.notices.get(id)) continue;
    if (active && previous?.activeReaders.get(id) === read.readerId && previous.filter === filter && !read.slotAppendError) noticeDevices.add(id);
    else memory.notices.set(id, read.pinNotice);
  }
  let rows = view?.rows ?? [];
  let more = proof.more;
  const settled = ready && proof.covered;
  if (frozen) {
    const addition = requested && localReady ? tail.slice(0, SESSION_BATCH) : [];
    if (addition.length) {
      rows = [...rows, ...addition];
      publishWindow(memory, rows, target, deviceReads);
    }
    more = tail.length > addition.length;
  } else if (settled || (requested && ready && coverage(sources, sorted, capacity).covered)) {
    const limit = settled ? target : capacity;
    rows = sorted.slice(0, limit);
    for (const id of noticeDevices) memory.notices.set(id, deviceReads.get(id)!.pinNotice!);
    const keys = pinDifferences(view?.rows ?? [], rows.slice(0, capacity), noticeDevices);
    for (const key of localPins) keys.delete(key);
    if (view && keys.size) memory.motion = { token: Symbol(), keys };
    publishWindow(memory, rows, limit, deviceReads);
  } else if (view) {
    // 清单分批到达时保持已发布的顺序。只允许已确认的主动动作改变已有行分组。
    let reorder = false;
    rows = rows.map(face => {
      const fresh = candidates.get(face.key);
      if (!fresh?.slotId || !actual.get(face.key)?.slot) return face;
      const change = (localPins.has(face.key) || noticeDevices.has(face.deviceId)) && fresh.pinnedAt !== face.pinnedAt;
      reorder ||= change;
      return { ...fresh, pinnedAt: change ? fresh.pinnedAt : face.pinnedAt, createdAt: face.createdAt };
    });
    if (reorder) {
      rows.sort(compareSessions);
      const keys = pinDifferences(view.rows, rows, noticeDevices);
      for (const key of localPins) keys.delete(key);
      if (keys.size) memory.motion = { token: Symbol(), keys };
    }
    memory.windows.set(filter, { ...view, rows });
    for (const face of rows) if (face.slotId) memory.faces.set(face.key, face);
  }
  const depth = visible ? memory.windows.get(filter)?.depth : undefined;
  return { memory, rows: rows.map(face => renderFace(face, actual.get(face.key))), depth, settled, more, unavailable, frozen,
    failed: proof.failed, missing: ready && !proof.waiting && !proof.failed.length ? proof.missing : [], unknown, capacity: target };
}

// 请求只记一个目标。React 批处理可能把「开始读」和「回包」合在一次提交里，
// 因此进度依赖正常页游标，而不能只订阅 loading 的边沿。
function createWindowStore() {
  let committed: ReturnType<typeof project> | undefined;
  let requested: number | undefined;
  return {
    render(input: Inputs, visible: boolean) {
      const sameScope = committed?.memory.filter === input.filter && committed.memory.owner === input.owner
        && committed.unavailable === input.unavailable;
      return project(input, committed?.memory, visible, sameScope ? requested : undefined);
    },
    commit(result: ReturnType<typeof project>) {
      if (result.settled || result.unavailable !== committed?.unavailable || result.memory.filter !== committed?.memory.filter
        || result.memory.owner !== committed?.memory.owner) requested = undefined;
      committed = result;
    },
    more() {
      if (requested || !committed?.more || !committed.settled || document.hidden) return false;
      requested = committed.capacity + SESSION_BATCH;
      return true;
    },
    missing: () => committed?.missing ?? [],
  };
}

export function useSessionWindow(input: Inputs) {
  const { filter, unified, retryDiscovery, retryLocal, localFailed, owner } = input;
  const [store] = useState(createWindowStore);
  const [visible, setVisible] = useState(false);
  const [, advance] = useReducer(n => n + 1, 0);
  const [slowDiscovery, setSlowDiscovery] = useState<symbol>();
  const [attempt, setAttempt] = useState(0);
  const scopeKey = JSON.stringify([owner, ...input.devices.map(d => [d.deviceId, d.pairedAt, unified.deviceReads.get(d.deviceId)?.error === "unauthorized"]).sort()]);
  const result = store.render(input, visible);
  const discovery = useMemo(() => visible && result.unknown ? Symbol(`${scopeKey}:${filter}:${attempt}`) : undefined,
    [visible, result.unknown, scopeKey, filter, attempt]);
  const failed = localFailed || result.failed.length > 0 || (!!discovery && slowDiscovery === discovery);
  useLayoutEffect(() => {
    store.commit(result);
    unified.setNavigationDepth(result.depth ?? new Map());
  });
  const load = useCallback(() => { if (store.more()) advance(); }, [store]);
  const { loadMoreSlots, retrySlots } = unified;
  const needed = JSON.stringify(result.missing.map(id => [id, unified.deviceReads.get(id)?.slotCursor, unified.deviceReads.get(id)?.slotPages.size]));
  useEffect(() => {
    if (!visible || needed === "[]") return;
    // 每个批次让出事件循环，隐藏和切换范围有机会中止追读。
    const timer = window.setTimeout(() => {
      if (document.hidden) return;
      for (const id of store.missing()) void loadMoreSlots(id);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [store, visible, needed, filter, loadMoreSlots, scopeKey, unified.deviceReads]);
  useEffect(() => {
    if (!discovery) return;
    const timer = window.setTimeout(() => setSlowDiscovery(discovery), DISCOVERY_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [discovery]);
  const retry = () => {
    if (localFailed) retryLocal();
    if (result.unknown) { setAttempt(value => value + 1); retryDiscovery(); }
    for (const id of result.failed) void retrySlots(id);
  };
  return { rows: result.rows, scopeKey, settled: result.settled, pinMotion: result.memory.motion,
    paging: { more: result.more, manualOnly: result.frozen, loading: !result.settled && !failed, failed, load, retry, setVisible } };
}
