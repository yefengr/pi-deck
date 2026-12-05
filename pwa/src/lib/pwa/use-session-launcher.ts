import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { controlErrorCodeSchema, type ControlErrorCode, type OperationResult, type SlotSummary } from "@pi-deck/protocol/control";
import { ControlClientError, ControlResponseError, type ControlClient } from "../control/control-client";
import { OperationLedger, type OperationLedgerInput, type PendingOperation } from "../control/operation-ledger";

export type SessionControlErrorCode = ControlErrorCode | "transport" | "local" | "unknown";

export type UseSessionLauncherOptions = {
  ownerId: string | null;
  deviceIds: readonly string[];
  getControlClient: (deviceId: string) => ControlClient | null;
  refresh: (deviceId: string) => Promise<void>;
  onError: (code: SessionControlErrorCode) => void;
};

export type SessionLauncher = {
  pending: PendingOperation[];
  busy: boolean;
  start: (deviceId: string, projectId: string) => Promise<SlotSummary | null>;
  resume: (deviceId: string, slot: SlotSummary) => Promise<SlotSummary | null>;
  stop: (deviceId: string, slot: SlotSummary) => Promise<void>;
  query: (entry: PendingOperation) => Promise<void>;
};

type OwnerScope = {
  ownerId: string;
  ledger: OperationLedger;
  flights: Map<string, Binding>;
};
type ActiveScope = { scope: OwnerScope; options: UseSessionLauncherOptions; access: ReadonlyMap<string, symbol> };
type Binding = { scope: OwnerScope; deviceId: string; access: symbol; client: ControlClient };
type PendingView = { ownerId: string; entries: PendingOperation[] };

/** Control v1 查账先查 Owner 和槽位（对应 unauthorized/not_found）；这三种失败由 Host 的操作记录返回。 */
const SETTLED_RESPONSE_ERRORS: ReadonlySet<string> = new Set(["runtime_error", "missing_credentials", "slot_unknown"]);

function errorCode(reason: unknown): SessionControlErrorCode {
  if (reason instanceof ControlResponseError) return controlErrorCodeSchema.safeParse(reason.code).data ?? "unknown";
  return reason instanceof ControlClientError ? "transport" : "local";
}

function ownerLedger(ownerId: string): OperationLedger {
  // 只隔离存储命名空间，沿用原台账格式；不读取或迁移未区分 Owner 的旧记录。
  const scopedKey = (key: string) => `${key}:${ownerId}`;
  return new OperationLedger({
    getItem: (key) => window.sessionStorage.getItem(scopedKey(key)),
    setItem: (key, value) => window.sessionStorage.setItem(scopedKey(key), value),
    removeItem: (key) => window.sessionStorage.removeItem(scopedKey(key)),
  });
}

function matchesResult(entry: PendingOperation, result: OperationResult, query = false): boolean {
  if (result.operation !== entry.operation) return false;
  const { slot } = result;
  return entry.operation === "start_slot"
    ? slot.project_id === entry.projectId
    // Control v1 查询返回该槽位当前会话；不交接消息，只核对原操作关联的槽位。
    : slot.slot_id === entry.slotId && (query || slot.session_id === entry.sessionId);
}

function sameEntry(expected: PendingOperation, actual: PendingOperation): boolean {
  return expected.deviceId === actual.deviceId && expected.requestId === actual.requestId && expected.operation === actual.operation
    && expected.projectId === actual.projectId && expected.slotId === actual.slotId && expected.sessionId === actual.sessionId;
}

function isSendable(slot: SlotSummary): boolean {
  return Boolean(slot.runtime_instance_id && (slot.state === "ready" || slot.state === "running"));
}

/** 只管理控制意图，不预写列表，也不接管会话选择、握手或消息。 */
export function useSessionLauncher(options: UseSessionLauncherOptions): SessionLauncher {
  const { ownerId, deviceIds } = options;
  const current = useRef<ActiveScope | null>(null);
  const [pendingView, setPendingView] = useState<PendingView | null>(null);
  const [busyOwner, setBusyOwner] = useState<string | null>(null);

  const publishPending = useCallback((scope: OwnerScope) => {
    const active = current.current;
    if (active?.scope !== scope) return;
    const entries = [...active.access.keys()].flatMap((id) => scope.ledger.list(id));
    setPendingView({ ownerId: scope.ownerId, entries });
  }, []);

  useLayoutEffect(() => () => { current.current = null; }, []);
  useLayoutEffect(() => {
    const prior = current.current;
    if (!options.ownerId) {
      current.current = null;
      return;
    }
    const scope: OwnerScope = prior?.scope.ownerId === options.ownerId ? prior.scope : {
      ownerId: options.ownerId, ledger: ownerLedger(options.ownerId), flights: new Map(),
    };
    const devices = new Set(options.deviceIds);
    const priorAccess = scope === prior?.scope ? prior.access : undefined;
    if (priorAccess?.size === devices.size && [...devices].every((id) => priorAccess.has(id))) {
      current.current = { scope, options, access: priorAccess };
      return;
    }
    // 撤销并重新配对也不能复活原请求的授权。
    const access = new Map([...devices].map((id) => [id, priorAccess?.get(id) ?? Symbol()]));
    current.current = { scope, options, access };
    queueMicrotask(() => {
      if (current.current?.scope !== scope || current.current.access !== access) return;
      setBusyOwner([...scope.flights.values()].some((flight) => access.get(flight.deviceId) === flight.access) ? scope.ownerId : null);
      try { publishPending(scope); }
      catch (reason) { current.current.options.onError(errorCode(reason)); }
    });
  }, [options, publishPending]);

  const bind = useCallback((deviceId: string): Binding | null => {
    const active = current.current;
    if (!active) return null;
    const access = active.access.get(deviceId);
    const client = access ? active.options.getControlClient(deviceId) : null;
    return access && client ? { scope: active.scope, deviceId, access, client } : null;
  }, []);
  const currentOptions = useCallback(({ scope, deviceId, access, client }: Binding): UseSessionLauncherOptions | null => {
    const active = current.current;
    if (scope !== active?.scope || active.access.get(deviceId) !== access) return null;
    return active.options.getControlClient(deviceId) === client ? active.options : null;
  }, []);

  const track = useCallback((binding: Binding, key: string): (() => void) | null => {
    const { scope } = binding;
    const existing = scope.flights.get(key);
    if (existing && currentOptions(existing)) return null;
    scope.flights.set(key, binding);
    setBusyOwner(scope.ownerId);
    return () => {
      if (scope.flights.get(key) !== binding) return;
      scope.flights.delete(key);
      if (scope === current.current?.scope) {
        setBusyOwner([...scope.flights.values()].some((flight) => currentOptions(flight)) ? scope.ownerId : null);
      }
    };
  }, [currentOptions]);

  const refresh = useCallback((binding: Binding) => {
    // 列表补查与直接成功后的握手并行；补查失败不能吃掉已收到的直接结果。
    void Promise.resolve().then(() => currentOptions(binding)?.refresh(binding.deviceId)).catch((reason: unknown) => {
      currentOptions(binding)?.onError(errorCode(reason));
    });
  }, [currentOptions]);
  const settle = useCallback((binding: Binding, entry: PendingOperation) => {
    binding.scope.ledger.settle(entry.requestId);
    publishPending(binding.scope);
    refresh(binding);
  }, [publishPending, refresh]);
  const handleFailure = useCallback((binding: Binding, reason: unknown, entry: PendingOperation, direct: boolean) => {
    const active = currentOptions(binding);
    if (!active) return;
    try {
      if (reason instanceof ControlResponseError) {
        if (SETTLED_RESPONSE_ERRORS.has(reason.code)) settle(binding, entry);
        else if (direct) refresh(binding);
      }
      active.onError(errorCode(reason));
    } catch (localReason) { active.onError(errorCode(localReason)); }
  }, [currentOptions, refresh, settle]);

  const queryBound = useCallback(async (binding: Binding, entry: PendingOperation): Promise<void> => {
    const finish = track(binding, entry.requestId);
    if (!finish) return;
    try {
      const result = await binding.client.getOperationResult(entry.requestId);
      const active = currentOptions(binding);
      if (!active) return;
      if (matchesResult(entry, result, true)) settle(binding, entry);
      else active.onError("unknown");
    } catch (reason) { handleFailure(binding, reason, entry, false); }
    finally { finish(); }
  }, [currentOptions, handleFailure, settle, track]);

  const query = useCallback(async (entry: PendingOperation): Promise<void> => {
    const binding = bind(entry.deviceId);
    if (!binding) return;
    try {
      const saved = binding.scope.ledger.list(entry.deviceId).find((item) => sameEntry(item, entry));
      if (saved) await queryBound(binding, saved);
    } catch (reason) { currentOptions(binding)?.onError(errorCode(reason)); }
  }, [bind, currentOptions, queryBound]);

  const mutate = useCallback(async (intent: OperationLedgerInput): Promise<SlotSummary | null> => {
    const binding = bind(intent.deviceId);
    if (!binding) return null;
    try {
      const { entry, fresh } = binding.scope.ledger.begin(intent);
      if (!fresh) {
        await queryBound(binding, entry);
        return null;
      }
      publishPending(binding.scope);
      const finish = track(binding, entry.requestId);
      if (!finish) return null;
      try {
        const result = entry.operation === "start_slot"
          ? await binding.client.startSlot(entry.projectId!, entry.requestId)
          : await binding.client.resumeSlot(entry.slotId!, entry.sessionId!, entry.requestId);
        const active = currentOptions(binding);
        if (!active) return null;
        if (!matchesResult(entry, result)) {
          active.onError("unknown");
          return null;
        }
        settle(binding, entry);
        return isSendable(result.slot) ? result.slot : null;
      } catch (reason) { handleFailure(binding, reason, entry, true); }
      finally { finish(); }
    } catch (reason) { currentOptions(binding)?.onError(errorCode(reason)); }
    return null;
  }, [bind, currentOptions, handleFailure, publishPending, queryBound, settle, track]);

  const start = useCallback((deviceId: string, projectId: string) => mutate({ deviceId, operation: "start_slot", projectId }), [mutate]);
  const resume = useCallback((deviceId: string, slot: SlotSummary) => {
    // 运行代只用于正在运行的槽位；恢复请求核对停止态、slot 和 session。
    if (slot.state !== "stopped" && slot.state !== "failed" && slot.state !== "crashed") return Promise.resolve(null);
    return mutate({ deviceId, operation: "resume_slot", slotId: slot.slot_id, sessionId: slot.session_id });
  }, [mutate]);
  const stop = useCallback(async (deviceId: string, slot: SlotSummary): Promise<void> => {
    const runtime = slot.runtime_instance_id;
    if (!runtime || !isSendable(slot)) return;
    const binding = bind(deviceId);
    if (!binding) return;
    const finish = track(binding, `stop:${deviceId}:${slot.slot_id}`);
    if (!finish) return;
    try {
      const result = await binding.client.stopSlot(slot.slot_id, runtime);
      const active = currentOptions(binding);
      if (!active) return;
      if (result.slot_id !== slot.slot_id || result.session_id !== slot.session_id || (result.runtime_instance_id && result.runtime_instance_id !== runtime)) {
        active.onError("unknown");
        return;
      }
      refresh(binding);
    } catch (reason) {
      const active = currentOptions(binding);
      if (!active) return;
      if (reason instanceof ControlResponseError) refresh(binding);
      active.onError(errorCode(reason));
    } finally { finish(); }
  }, [bind, currentOptions, refresh, track]);

  const pending = pendingView?.ownerId === ownerId ? pendingView.entries.filter((entry) => deviceIds.includes(entry.deviceId)) : [];
  return { pending, busy: ownerId !== null && busyOwner === ownerId, start, resume, stop, query };
}
