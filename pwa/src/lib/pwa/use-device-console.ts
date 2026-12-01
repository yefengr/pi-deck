import { useCallback, useEffect, useRef, useState } from "react";
import type { OperationResult, ProjectSummary, SlotSummary } from "@pi-deck/protocol/control";
import { ControlClient, ControlClientError, ControlResponseError } from "@/lib/control/control-client";
import { OperationLedger, type PendingOperation } from "@/lib/control/operation-ledger";
import type { RelayClient } from "@/lib/pi-deck/relay-client";
import { getPwaDatabase, makePwaEndpointId } from "./db";

export type DeviceConsoleOptions = { relay: RelayClient | null; deviceId: string | null; controlRuntimeId: string | null };

/** 控制失败的受控状态：只保存类别，界面按当前语言取文案，不回显原始 message 或响应细节。 */
export type DeviceConsoleErrorCode =
  | "not_found"
  | "request_conflict"
  | "unauthorized"
  | "invalid_cursor"
  | "stale"
  | "slot_unknown"
  | "slot_active"
  | "project_unavailable"
  | "capacity"
  | "runtime_error"
  | "missing_credentials"
  | "shutting_down"
  | "transport"
  | "local"
  | "unknown";

const KNOWN_RESPONSE_ERRORS: ReadonlySet<string> = new Set<DeviceConsoleErrorCode>([
  "not_found", "request_conflict", "unauthorized", "invalid_cursor", "stale", "slot_unknown", "slot_active",
  "project_unavailable", "capacity", "runtime_error", "missing_credentials", "shutting_down",
]);
/** 这些 Host journal 结果已证明请求结束，可结算本地意图；not_found 等仍必须继续查询。 */
const SETTLED_RESPONSE_ERRORS: ReadonlySet<string> = new Set(["runtime_error", "missing_credentials", "slot_unknown"]);

function consoleErrorCode(reason: unknown): DeviceConsoleErrorCode {
  if (reason instanceof ControlResponseError) return KNOWN_RESPONSE_ERRORS.has(reason.code) ? reason.code as DeviceConsoleErrorCode : "unknown";
  // 传输中断的内部 code 与 message 只用于日志，不进入界面。
  if (reason instanceof ControlClientError) return "transport";
  // 本地台账与存储异常同样只报告受控状态。
  return "local";
}

const SAFE_RESUME_STATES = new Set(["stopped", "failed", "crashed"]);

async function readPage<T>(read: (cursor?: string) => Promise<T>, cursor?: string): Promise<{ page: T; append: boolean }> {
  try { return { page: await read(cursor), append: cursor !== undefined }; }
  catch (reason) {
    if (!cursor || !reason || typeof reason !== "object" || !("code" in reason) || reason.code !== "invalid_cursor") throw reason;
    return { page: await read(), append: false };
  }
}

/** 控制状态只由当前连接返回；本地缓存仅供历史展示。 */
export function useDeviceConsole({ relay, deviceId, controlRuntimeId }: DeviceConsoleOptions) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [slots, setSlots] = useState<SlotSummary[]>([]);
  const [projectCursor, setProjectCursor] = useState<string>();
  const [slotCursor, setSlotCursor] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<DeviceConsoleErrorCode | null>(null);
  const [pending, setPending] = useState<PendingOperation[]>([]);
  const clientRef = useRef<ControlClient | null>(null);
  const ledgerRef = useRef<OperationLedger | null>(null);
  const active = useRef({ deviceId, controlRuntimeId });
  const inflight = useRef(new Set<string>());
  const loadTasks = useRef(new Map<string, Promise<void>>());
  const settlementRefreshes = useRef(new Map<Promise<void>, Promise<void>>());
  const online = relay?.state === "open" && !!deviceId && !!controlRuntimeId;

  const ledger = useCallback(() => {
    // 只有明确操作才访问 sessionStorage；写入失败时阻止启动，而非退回无幂等保障。
    if (!ledgerRef.current) ledgerRef.current = new OperationLedger(window.sessionStorage);
    return ledgerRef.current;
  }, []);
  const report = useCallback((reason: unknown) => { setError(consoleErrorCode(reason)); }, []);
  const remember = useCallback(async (kind: "projects" | "slots", id: string, items: readonly (ProjectSummary | SlotSummary)[]) => {
    const db = getPwaDatabase();
    if (kind === "projects") await db.projects.bulkPut((items as ProjectSummary[]).map((item) => ({ ...item, id: makePwaEndpointId(id, item.project_id), deviceId: id, updatedAt: Date.now() })));
    else await db.slots.bulkPut((items as SlotSummary[]).map((item) => ({ ...item, id: makePwaEndpointId(id, item.slot_id), deviceId: id, updatedAt: Date.now() })));
  }, []);
  const load = useCallback((kind: "projects" | "slots", cursor?: string): Promise<void> => {
    const client = clientRef.current; const id = active.current.deviceId;
    if (!client || !id) return Promise.resolve();
    const key = `${kind}:${cursor ?? ""}`;
    // 同一 key 只保留一个任务；结算刷新需要等待它而不是被直接丢掉。
    const tasks = loadTasks.current;
    const pending = tasks.get(key);
    if (pending) return pending;
    const keys = inflight.current;
    keys.add(key); setLoading(true);
    const entry: { task: Promise<void> } = { task: Promise.resolve() };
    entry.task = (async () => {
      try {
        if (kind === "projects") {
          const { page, append } = await readPage((value) => client.listProjects(value), cursor);
          if (client !== clientRef.current) return;
          setProjects((all) => append ? [...new Map([...all, ...page.items].map((item) => [item.project_id, item])).values()] : page.items);
          setProjectCursor(page.next_cursor);
          await remember(kind, id, page.items);
        } else {
          const { page, append } = await readPage((value) => client.listSlots(value), cursor);
          if (client !== clientRef.current) return;
          setSlots((all) => append ? [...new Map([...all, ...page.items].map((item) => [item.slot_id, item])).values()] : page.items);
          setSlotCursor(page.next_cursor);
          await remember(kind, id, page.items);
        }
      } catch (reason) {
        if (client !== clientRef.current) return;
        report(reason);
      } finally {
        keys.delete(key);
        if (tasks.get(key) === entry.task) tasks.delete(key);
        if (client === clientRef.current) setLoading(inflight.current.size > 0);
      }
    })();
    tasks.set(key, entry.task);
    return entry.task;
  }, [remember, report]);
  /** 结算后必须发出新的列表请求；同一旧快照在途期间的多次结算共用一轮补查。 */
  const refreshSlotsAfterSettlement = useCallback((client: ControlClient): Promise<void> => {
    if (client !== clientRef.current) return Promise.resolve();
    const pending = loadTasks.current.get("slots:");
    if (!pending) return load("slots");
    const refreshes = settlementRefreshes.current;
    const merged = refreshes.get(pending);
    if (merged) return merged;
    const task = pending.then(() => {
      if (client === clientRef.current) return load("slots");
    }).finally(() => refreshes.delete(pending));
    refreshes.set(pending, task);
    return task;
  }, [load]);
  const refresh = useCallback(() => { setError(null); void load("projects"); void load("slots"); }, [load]);
  const applySlot = useCallback(async (client: ControlClient, id: string, slot: SlotSummary) => {
    if (client !== clientRef.current) return;
    setSlots((all) => [...all.filter((item) => item.slot_id !== slot.slot_id), slot]);
    await remember("slots", id, [slot]);
  }, [remember]);
  const query = useCallback(async (requestId: string) => {
    const client = clientRef.current; const id = active.current.deviceId;
    const keys = inflight.current;
    if (!client || !id || keys.has(requestId)) return;
    keys.add(requestId); setLoading(true);
    try {
      const result = await client.getOperationResult(requestId);
      if (client !== clientRef.current) return;
      // 匹配的业务结果已确认操作存在，槽位生命周期不等于操作是否有回执。
      // 只结算台账，再查询当前槽位；不能用操作快照覆盖当前状态。
      const entry = ledger().list(id).find((item) => item.requestId === requestId);
      if (entry?.operation === result.operation) {
        ledger().settle(requestId);
        setPending(ledger().list(id));
        await refreshSlotsAfterSettlement(client);
      } else {
        await load("slots");
      }
    }
    catch (reason) {
      if (client !== clientRef.current) return;
      // Host journal 对这些结果已确认请求结束；not_found/unauthorized 不能证明未执行，保持原意图。
      if (reason instanceof ControlResponseError && SETTLED_RESPONSE_ERRORS.has(reason.code)) {
        ledger().settle(requestId); setPending(ledger().list(id));
        await refreshSlotsAfterSettlement(client);
        if (client !== clientRef.current) return;
      }
      report(reason);
    }
    finally { keys.delete(requestId); if (client === clientRef.current) setLoading(keys.size > 0); }
  }, [ledger, load, refreshSlotsAfterSettlement, report]);
  useEffect(() => {
    active.current = { deviceId, controlRuntimeId };
    inflight.current = new Set();
    loadTasks.current = new Map();
    settlementRefreshes.current = new Map();
    const client = online && relay && deviceId && controlRuntimeId ? new ControlClient({ relay, deviceId, controlRuntimeId }) : null;
    clientRef.current = client;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setProjects([]); setSlots([]); setProjectCursor(undefined); setSlotCursor(undefined); setError(null); setLoading(false);
      try { setPending(deviceId ? ledger().list(deviceId) : []); } catch (reason) { report(reason); }
      if (!client || !deviceId) return;
      refresh();
      // 恢复连接只读查询原请求，绝不补发 start/resume。
      try { for (const entry of ledger().list(deviceId)) void query(entry.requestId); } catch (reason) { report(reason); }
    });
    return () => { cancelled = true; if (clientRef.current === client) clientRef.current = null; client?.close(); };
  }, [relay, deviceId, controlRuntimeId, online, ledger, load, query, refresh, report]);

  const mutate = useCallback(async (input: Omit<PendingOperation, "requestId">) => {
    const client = clientRef.current;
    if (!client || input.deviceId !== active.current.deviceId) return;
    try {
      const { entry, fresh } = ledger().begin(input);
      setPending(ledger().list(input.deviceId));
      if (!fresh) { await query(entry.requestId); return; }
      const keys = inflight.current;
      keys.add(entry.requestId); setLoading(true); setError(null);
      try {
        const result: OperationResult = entry.operation === "start_slot"
          ? await client.startSlot(entry.projectId!, entry.requestId)
          : await client.resumeSlot(entry.slotId!, entry.sessionId!, entry.requestId);
        await applySlot(client, input.deviceId, result.slot);
        if (client !== clientRef.current) return;
        // 收到匹配业务结果后才结算；超时、断连、not_found 仍保留旧 ID。
        if (result.operation === entry.operation) {
          ledger().settle(entry.requestId);
          setPending(ledger().list(input.deviceId));
        }
      } catch (reason) {
        // 只有类型化的业务拒绝能证明请求已结束；传输失败保留原意图且不重发。
        if (client === clientRef.current && reason instanceof ControlResponseError) {
          ledger().settle(entry.requestId); setPending(ledger().list(input.deviceId));
          await refreshSlotsAfterSettlement(client);
        }
        throw reason;
      } finally { keys.delete(entry.requestId); if (client === clientRef.current) setLoading(keys.size > 0); }
    } catch (reason) { if (client === clientRef.current) report(reason); }
  }, [applySlot, ledger, query, refreshSlotsAfterSettlement, report]);
  const start = useCallback((projectId: string) => {
    if (!deviceId || !projects.some((project) => project.project_id === projectId)) return;
    void mutate({ deviceId, operation: "start_slot", projectId });
  }, [deviceId, mutate, projects]);
  const resume = useCallback((slot: SlotSummary) => {
    const seen = slots.find((item) => item.slot_id === slot.slot_id && item.session_id === slot.session_id);
    if (!deviceId || !seen || !SAFE_RESUME_STATES.has(seen.state)) return;
    void mutate({ deviceId, operation: "resume_slot", slotId: seen.slot_id, sessionId: seen.session_id });
  }, [deviceId, mutate, slots]);
  const stop = useCallback(async (slot: SlotSummary) => {
    const client = clientRef.current; const id = active.current.deviceId;
    if (!client || !id || !slot.runtime_instance_id || !slots.some((item) => item.slot_id === slot.slot_id && item.runtime_instance_id === slot.runtime_instance_id)) return;
    const key = `stop:${slot.slot_id}`;
    const keys = inflight.current;
    if (keys.has(key)) return;
    keys.add(key); setLoading(true);
    try {
      await applySlot(client, id, await client.stopSlot(slot.slot_id, slot.runtime_instance_id));
    }
    catch (reason) {
      if (client !== clientRef.current) return;
      if (reason instanceof ControlResponseError) await refreshSlotsAfterSettlement(client);
      if (client === clientRef.current) report(reason);
    }
    finally { keys.delete(key); if (client === clientRef.current) setLoading(keys.size > 0); }
  }, [applySlot, refreshSlotsAfterSettlement, report, slots]);
  return { online, projects, slots, projectCursor, slotCursor, pending, loading, error, refresh, start, resume, stop,
    query: (requestId: string) => { void query(requestId); },
    moreProjects: () => { if (projectCursor) void load("projects", projectCursor); },
    moreSlots: () => { if (slotCursor) void load("slots", slotCursor); } };
}
