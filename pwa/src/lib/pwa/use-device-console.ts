import { useCallback, useEffect, useRef, useState } from "react";
import type { OperationResult, ProjectSummary, SlotSummary } from "@pi-deck/protocol/control";
import { ControlClient, ControlResponseError } from "@/lib/control/control-client";
import { OperationLedger, type PendingOperation } from "@/lib/control/operation-ledger";
import type { RelayClient } from "@/lib/pi-deck/relay-client";
import { getPwaDatabase, makePwaEndpointId } from "./db";

export type DeviceConsoleOptions = { relay: RelayClient | null; deviceId: string | null; controlRuntimeId: string | null };
const SAFE_RESUME_STATES = new Set(["stopped", "failed", "crashed"]);
/** 只有这些槽位状态是明确的业务终态，可结算本地操作意图。 */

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
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingOperation[]>([]);
  const clientRef = useRef<ControlClient | null>(null);
  const ledgerRef = useRef<OperationLedger | null>(null);
  const active = useRef({ deviceId, controlRuntimeId });
  const inflight = useRef(new Set<string>());
  const online = relay?.state === "open" && !!deviceId && !!controlRuntimeId;

  const ledger = useCallback(() => {
    // 只有明确操作才访问 sessionStorage；写入失败时阻止启动，而非退回无幂等保障。
    if (!ledgerRef.current) ledgerRef.current = new OperationLedger(window.sessionStorage);
    return ledgerRef.current;
  }, []);
  const report = useCallback((reason: unknown) => {
    const code = reason && typeof reason === "object" && "code" in reason ? String(reason.code) : reason instanceof Error ? reason.message : "failed";
    setError(code === "not_found" ? "尚未查到操作结果；这不代表未执行，请继续查询，不要重复启动。" : `控制请求未完成（${code}），启动与恢复不会自动重发。`);
  }, []);
  const remember = useCallback(async (kind: "projects" | "slots", id: string, items: readonly (ProjectSummary | SlotSummary)[]) => {
    const db = getPwaDatabase();
    if (kind === "projects") await db.projects.bulkPut((items as ProjectSummary[]).map((item) => ({ ...item, id: makePwaEndpointId(id, item.project_id), deviceId: id, updatedAt: Date.now() })));
    else await db.slots.bulkPut((items as SlotSummary[]).map((item) => ({ ...item, id: makePwaEndpointId(id, item.slot_id), deviceId: id, updatedAt: Date.now() })));
  }, []);
  const load = useCallback(async (kind: "projects" | "slots", cursor?: string): Promise<void> => {
    const client = clientRef.current; const id = active.current.deviceId;
    if (!client || !id) return;
    const key = `${kind}:${cursor ?? ""}`;
    if (inflight.current.has(key)) return;
    inflight.current.add(key); setLoading(true);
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
      inflight.current.delete(key);
      if (client === clientRef.current) setLoading(inflight.current.size > 0);
    }
  }, [remember, report]);
  const refresh = useCallback(() => { setError(null); void load("projects"); void load("slots"); }, [load]);
  const applySlot = useCallback(async (client: ControlClient, id: string, slot: SlotSummary) => {
    if (client !== clientRef.current) return;
    setSlots((all) => [...all.filter((item) => item.slot_id !== slot.slot_id), slot]);
    await remember("slots", id, [slot]);
  }, [remember]);
  const query = useCallback(async (requestId: string) => {
    const client = clientRef.current; const id = active.current.deviceId;
    if (!client || !id || inflight.current.has(requestId)) return;
    inflight.current.add(requestId); setLoading(true);
    try {
      const result = await client.getOperationResult(requestId);
      if (client !== clientRef.current) return;
      // 匹配的业务结果已确认操作存在，槽位生命周期不等于操作是否有回执。
      // 只结算台账，再查询当前槽位；不能用操作快照覆盖当前状态。
      const entry = ledger().list(id).find((item) => item.requestId === requestId);
      if (entry?.operation === result.operation) {
        ledger().settle(requestId);
        setPending(ledger().list(id));
      }
      await load("slots");
    }
    catch (reason) {
      if (client !== clientRef.current) return;
      // Host journal 对已记录的失败返回这两种结果；not_found/unauthorized 不能证明未执行。
      if (reason instanceof ControlResponseError && ["runtime_error", "missing_credentials"].includes(reason.code)) {
        ledger().settle(requestId); setPending(ledger().list(id));
        await load("slots");
      }
      report(reason);
    }
    finally { inflight.current.delete(requestId); if (client === clientRef.current) setLoading(inflight.current.size > 0); }
  }, [ledger, load, report]);
  useEffect(() => {
    active.current = { deviceId, controlRuntimeId };
    inflight.current = new Set();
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
      inflight.current.add(entry.requestId); setLoading(true); setError(null);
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
        if (client === clientRef.current && reason instanceof ControlResponseError) {
          ledger().settle(entry.requestId); setPending(ledger().list(input.deviceId));
        }
        throw reason;
      } finally { inflight.current.delete(entry.requestId); if (client === clientRef.current) setLoading(inflight.current.size > 0); }
    } catch (reason) { if (client === clientRef.current) report(reason); }
  }, [applySlot, ledger, query, report]);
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
    if (inflight.current.has(key)) return;
    inflight.current.add(key); setLoading(true);
    try {
      await applySlot(client, id, await client.stopSlot(slot.slot_id, slot.runtime_instance_id));
    }
    catch (reason) { if (client === clientRef.current) report(reason); }
    finally { inflight.current.delete(key); if (client === clientRef.current) setLoading(inflight.current.size > 0); }
  }, [applySlot, report, slots]);
  return { online, projects, slots, projectCursor, slotCursor, pending, loading, error, refresh, start, resume, stop,
    query: (requestId: string) => { void query(requestId); },
    moreProjects: () => { if (projectCursor) void load("projects", projectCursor); },
    moreSlots: () => { if (slotCursor) void load("slots", slotCursor); } };
}
