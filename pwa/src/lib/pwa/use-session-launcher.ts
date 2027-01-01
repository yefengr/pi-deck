import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { controlErrorCodeSchema, type ControlErrorCode, type OperationResult, type SlotSummary, type StartModelOptions } from "@pi-air/protocol/control";
import { ControlClientError, ControlResponseError, type ControlClient } from "../control/control-client";
import { OperationLedger, type OperationLedgerInput, type PendingOperation } from "../control/operation-ledger";
import { workspaceReadOnly } from "./unified-sessions";

export type SessionControlErrorCode = ControlErrorCode | "transport" | "local" | "unknown";

export type UseSessionLauncherOptions = {
  ownerId: string | null;
  deviceIds: readonly string[];
  getControlClient: (deviceId: string) => ControlClient | null;
  refresh: (deviceId: string) => Promise<void>;
  onError: (code: SessionControlErrorCode) => void;
  onSettledFailure?: (deviceId: string, requestId: string, error: SessionControlErrorCode) => void;
};

type StartProgress = (requestId: string | null, rejection?: SessionControlErrorCode) => void;
type ResumeState = "pending" | "settled" | "unknown";
export type ResumeProgress = (requestId: string, state: ResumeState, error?: SessionControlErrorCode) => void;

export type SessionLauncher = {
  busy: boolean;
  pendingOperations: () => PendingOperation[];
  start: (deviceId: string, projectId: string, onUnsettled?: StartProgress, worktreeId?: string, selection?: StartModelOptions, fileIntent?: string) => Promise<SlotSummary | null>;
  checkStart: (deviceId: string, requestId: string) => Promise<void>;
  resume: (deviceId: string, slot: SlotSummary, progress?: ResumeProgress) => Promise<SlotSummary | null>;
  checkResume: (deviceId: string, requestId: string) => Promise<void>;
};

type ResumeListeners = {
  deviceId: string;
  access: symbol;
  callbacks: Map<ResumeProgress, "pending" | "unknown">;
};
type OwnerScope = {
  ownerId: string;
  ledger: OperationLedger;
  flights: Map<string, { binding: Binding; foreground: boolean }>;
  checkedChannels: Map<string, Binding>;
  resumeListeners: Map<string, ResumeListeners>;
};
type ActiveScope = { scope: OwnerScope; options: UseSessionLauncherOptions; access: ReadonlyMap<string, symbol> };
type Binding = { scope: OwnerScope; deviceId: string; access: symbol; client: ControlClient };

/** 查账的 unauthorized/not_found 不能结算；以下错误由 Host 确认本次操作已结束。 */
const SETTLED_RESPONSE_ERRORS: ReadonlySet<string> = new Set([
  "runtime_error", "missing_credentials", "slot_unknown", "shell_init_failed", "shell_init_timeout",
]);
/** Host 在准入、租约预检或启动复核明确拒绝；这些码只用于结算直接恢复回包。 */
const RESUME_REJECTIONS: ReadonlySet<string> = new Set([
  "slot_active", "stale", "not_found", "project_unavailable", "request_conflict", "unauthorized", "shutting_down", "capacity",
]);

/** 仅直接回包能确认工作树预检拒绝；查账 not_found 仍是未知结果。 */
function worktreeRejected(entry: PendingOperation, code: string): boolean {
  return !!entry.worktreeId && (code === "slot_active" || code.startsWith("worktree_"));
}

function errorCode(reason: unknown): SessionControlErrorCode {
  if (reason instanceof ControlResponseError) return controlErrorCodeSchema.safeParse(reason.code).data ?? "unknown";
  return reason instanceof ControlClientError ? "transport" : "local";
}

function reportResume(callback: ResumeProgress, requestId: string, state: ResumeState, error?: SessionControlErrorCode): void {
  try {
    if (error === undefined) callback(requestId, state);
    else callback(requestId, state, error);
  } catch { /* 界面监听异常不能中断控制意图。 */ }
}

function watchResume({ scope, deviceId, access }: Binding, requestId: string, callback: ResumeProgress): void {
  let listeners = scope.resumeListeners.get(requestId);
  if (listeners?.access !== access) {
    listeners = { deviceId, access, callbacks: new Map() };
    scope.resumeListeners.set(requestId, listeners);
  }
  listeners.callbacks.set(callback, "pending");
  reportResume(callback, requestId, "pending");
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
  if (entry.worktreeId !== slot.workspace?.worktree_id) return false;
  if (entry.worktreeId && slot.workspace?.kind !== "worktree") return false;
  if (!entry.worktreeId && entry.operation === "start_slot" && slot.workspace?.kind === "worktree") return false;
  return entry.operation === "start_slot"
    ? slot.project_id === entry.projectId
    // Control 查询返回该槽位当前会话；不交接消息，只核对原操作关联的槽位。
    : slot.slot_id === entry.slotId && (query || slot.session_id === entry.sessionId);
}

function isTransitioning({ state }: SlotSummary): boolean {
  return state === "starting" || state === "stopping";
}

function isSendable(slot: SlotSummary): boolean {
  return Boolean(slot.runtime_instance_id && (slot.state === "ready" || slot.state === "running"));
}

/** 只管理控制意图，不预写列表，也不接管会话选择、握手或消息。 */
export function useSessionLauncher(options: UseSessionLauncherOptions): SessionLauncher {
  const { ownerId } = options;
  const current = useRef<ActiveScope | null>(null);
  const [busyOwner, setBusyOwner] = useState<string | null>(null);

  const currentOptions = useCallback(({ scope, deviceId, access, client }: Binding): UseSessionLauncherOptions | null => {
    const active = current.current;
    if (scope !== active?.scope || active.access.get(deviceId) !== access) return null;
    return active.options.getControlClient(deviceId) === client ? active.options : null;
  }, []);
  const publishBusy = useCallback((scope: OwnerScope) => {
    if (current.current?.scope !== scope) return;
    const busy = [...scope.flights.values()].some(({ binding, foreground }) => foreground && currentOptions(binding));
    setBusyOwner(busy ? scope.ownerId : null);
  }, [currentOptions]);

  useLayoutEffect(() => () => {
    current.current?.scope.resumeListeners.clear();
    current.current = null;
  }, []);
  useLayoutEffect(() => {
    const prior = current.current;
    if (prior?.scope.ownerId !== options.ownerId) prior?.scope.resumeListeners.clear();
    if (!options.ownerId) {
      current.current = null;
      return;
    }
    const scope: OwnerScope = prior?.scope.ownerId === options.ownerId ? prior.scope : {
      ownerId: options.ownerId, ledger: ownerLedger(options.ownerId), flights: new Map(), checkedChannels: new Map(), resumeListeners: new Map(),
    };
    const devices = new Set(options.deviceIds);
    const priorAccess = scope === prior?.scope ? prior.access : undefined;
    if (priorAccess?.size === devices.size && [...devices].every((id) => priorAccess.has(id))) {
      current.current = { scope, options, access: priorAccess };
      return;
    }
    // 撤销并重新配对也不能复活原请求的授权。
    const access = new Map([...devices].map((id) => [id, priorAccess?.get(id) ?? Symbol()]));
    for (const [id, listener] of scope.resumeListeners) {
      if (access.get(listener.deviceId) !== listener.access) scope.resumeListeners.delete(id);
    }
    current.current = { scope, options, access };
    queueMicrotask(() => {
      if (current.current?.scope !== scope || current.current.access !== access) return;
      publishBusy(scope);
    });
  }, [options, publishBusy]);

  const bind = useCallback((deviceId: string): Binding | null => {
    const active = current.current;
    if (!active) return null;
    const access = active.access.get(deviceId);
    const client = access ? active.options.getControlClient(deviceId) : null;
    return access && client ? { scope: active.scope, deviceId, access, client } : null;
  }, []);
  const track = useCallback((binding: Binding, key: string, foreground = true): (() => void) | null => {
    const { scope } = binding;
    const existing = scope.flights.get(key);
    if (existing && currentOptions(existing.binding)) return null;
    const flight = { binding, foreground };
    scope.flights.set(key, flight);
    if (foreground || existing?.foreground) publishBusy(scope);
    return () => {
      if (scope.flights.get(key) !== flight) return;
      scope.flights.delete(key);
      if (foreground) publishBusy(scope);
    };
  }, [currentOptions, publishBusy]);

  const refresh = useCallback((binding: Binding, silent = false) => {
    // 列表补查与直接成功后的握手并行；补查失败不能吃掉已收到的直接结果。
    void Promise.resolve().then(() => currentOptions(binding)?.refresh(binding.deviceId)).catch((reason: unknown) => {
      if (!silent) currentOptions(binding)?.onError(errorCode(reason));
    });
  }, [currentOptions]);
  const notifyResume = useCallback(({ scope, deviceId, access }: Binding, entry: PendingOperation, state: "settled" | "unknown", error?: SessionControlErrorCode) => {
    if (entry.operation !== "resume_slot") return false;
    // 断线后同一次设备授权仍可收到 unknown，也可由新通道查账结算。
    const authorized = () => current.current?.scope === scope && current.current.access.get(deviceId) === access;
    const listeners = scope.resumeListeners.get(entry.requestId);
    if (listeners?.deviceId !== deviceId || listeners.access !== access || !authorized()) return false;
    if (state === "settled") scope.resumeListeners.delete(entry.requestId);
    for (const [callback, previous] of listeners.callbacks) {
      if (!authorized()) break;
      if (state === previous) continue;
      if (state === "unknown") listeners.callbacks.set(callback, state);
      reportResume(callback, entry.requestId, state, error);
    }
    return true;
  }, []);
  const settle = useCallback((binding: Binding, entry: PendingOperation, silent = false, error?: SessionControlErrorCode) => {
    binding.scope.ledger.settle(entry.requestId);
    const notified = notifyResume(binding, entry, "settled", error);
    refresh(binding, silent);
    return notified;
  }, [notifyResume, refresh]);
  const settleQueriedFailure = useCallback((binding: Binding, entry: PendingOperation, silent: boolean, error: SessionControlErrorCode) => {
    if (!settle(binding, entry, silent, error)) currentOptions(binding)?.onSettledFailure?.(binding.deviceId, entry.requestId, error);
    if (!silent) currentOptions(binding)?.onError(error);
  }, [currentOptions, settle]);
  const handleDirectFailure = useCallback((binding: Binding, reason: unknown, entry: PendingOperation, message = false) => {
    const active = currentOptions(binding);
    if (!active) return;
    try {
      if (reason instanceof ControlResponseError) {
        const { code } = reason;
        const rejected = SETTLED_RESPONSE_ERRORS.has(code) || worktreeRejected(entry, code)
          || message && (RESUME_REJECTIONS.has(code) || code.startsWith("worktree_"));
        if (rejected) settle(binding, entry, message, errorCode(reason));
        else refresh(binding, message);
      }
      if (!message) active.onError(errorCode(reason));
    } catch (localReason) { if (!message) active.onError(errorCode(localReason)); }
  }, [currentOptions, refresh, settle]);

  const queryBound = useCallback(async (binding: Binding, entry: PendingOperation, silent = false): Promise<void> => {
    if (!currentOptions(binding)) {
      notifyResume(binding, entry, "unknown");
      return;
    }
    const finish = track(binding, entry.requestId, !silent);
    if (!finish) return;
    try {
      const result = await binding.client.getOperationResult(entry.requestId);
      const active = currentOptions(binding);
      if (!active) return;
      if (!matchesResult(entry, result, true)) { if (!silent) active.onError("unknown"); return; }
      if (isTransitioning(result.slot)) return;
      if (result.slot.state === "unknown") settleQueriedFailure(binding, entry, silent, "slot_unknown");
      else settle(binding, entry, silent);
    } catch (reason) {
      const active = currentOptions(binding);
      if (!active) return;
      try {
        if (reason instanceof ControlResponseError && SETTLED_RESPONSE_ERRORS.has(reason.code)) {
          settleQueriedFailure(binding, entry, silent, errorCode(reason));
        } else if (!silent) active.onError(errorCode(reason));
      } catch (localReason) {
        if (!silent) active.onError(errorCode(localReason));
      }
    } finally {
      finish();
      notifyResume(binding, entry, "unknown");
    }
  }, [currentOptions, notifyResume, settle, settleQueriedFailure, track]);

  const checkChannel = useCallback(async (binding: Binding) => {
    const { scope, deviceId } = binding;
    try {
      // 同一通道只扫一次，避免 not_found 或刷新列表触发循环；逐笔查询不挤占控制窗口。
      const entries = scope.ledger.list(deviceId);
      for (const entry of entries) {
        if (!currentOptions(binding)) return;
        if (!scope.ledger.list(deviceId).some((saved) => saved.requestId === entry.requestId)) continue;
        await queryBound(binding, entry, true);
      }
    } catch { /* 存储损坏时留在原地，显式提交仍会报告错误。 */ }
  }, [currentOptions, queryBound]);

  useEffect(() => {
    const active = current.current;
    if (!active) return;
    const { access, scope } = active;
    for (const [id, binding] of scope.checkedChannels) {
      if (!currentOptions(binding)) scope.checkedChannels.delete(id);
    }
    for (const id of access.keys()) {
      if (scope.checkedChannels.has(id)) continue;
      const binding = bind(id);
      if (!binding) continue;
      scope.checkedChannels.set(id, binding);
      void checkChannel(binding);
    }
  });

  const mutate = useCallback(async (intent: OperationLedgerInput, onUnsettled?: StartProgress, resumeProjectId?: string, selection?: StartModelOptions,
    resumeProgress?: ResumeProgress, fileIntent?: string): Promise<SlotSummary | null> => {
    const binding = bind(intent.deviceId);
    if (!binding) return null;
    const silent = Boolean(onUnsettled || resumeProgress);
    try {
      const { entry, fresh } = binding.scope.ledger.begin(intent);
      onUnsettled?.(entry.requestId);
      if (!fresh) {
        if (resumeProgress) watchResume(binding, entry.requestId, resumeProgress);
        await queryBound(binding, entry, silent);
        return null;
      }
      // 文件首发由自身的意图锁保护，账本和在途请求照常去重，不能锁定无关会话。
      const finish = track(binding, entry.requestId, !resumeProgress && !fileIntent);
      if (!finish) return null;
      let needsQuery = false;
      try {
        if (resumeProgress) watchResume(binding, entry.requestId, resumeProgress);
        if (resumeProgress && !currentOptions(binding)) return null;
        const result = entry.operation === "start_slot"
          ? await binding.client.startSlot(entry.projectId!, entry.requestId, entry.worktreeId,selection)
          : await binding.client.resumeSlot(entry.slotId!, entry.sessionId!, entry.requestId);
        const active = currentOptions(binding);
        if (!active) return null;
        if (!matchesResult(entry, result) || resumeProjectId !== undefined && result.slot.project_id !== resumeProjectId) {
          if (!silent) active.onError("unknown");
          return null;
        }
        if (isTransitioning(result.slot)) { needsQuery = true; return null; }
        if (result.slot.state === "unknown") {
          settle(binding, entry, silent, "slot_unknown");
          onUnsettled?.(null, "slot_unknown");
          if (!silent) active.onError("slot_unknown");
          return null;
        }
        settle(binding, entry, silent);
        onUnsettled?.(null);
        if (resumeProgress && !currentOptions(binding)) return null;
        return isSendable(result.slot) && !workspaceReadOnly(result.slot.workspace) ? result.slot : null;
      } catch (reason) {
        needsQuery = reason instanceof ControlClientError && reason.code === "timeout";
        if (!onUnsettled) handleDirectFailure(binding, reason, entry, Boolean(resumeProgress));
        else if (currentOptions(binding) && reason instanceof ControlResponseError) {
          if (entry.operation === 'start_slot' && (reason.code === 'stale' || reason.code === 'missing_credentials')) {
            settle(binding, entry, true);
            onUnsettled(null, reason.code);
          } else if (worktreeRejected(entry, reason.code)) {
            settle(binding, entry, true);
            onUnsettled(null, errorCode(reason));
          } else if (SETTLED_RESPONSE_ERRORS.has(reason.code)) {
            settle(binding, entry, true);
            onUnsettled(null, errorCode(reason));
          } else refresh(binding, true);
        }
      } finally {
        finish();
        notifyResume(binding, entry, "unknown");
        // 过渡态或丢回包均不能交接消息；直接等待结束后只补查一次原请求。
        if (needsQuery) void queryBound(binding, entry, true);
      }
    } catch (reason) { if (!silent) currentOptions(binding)?.onError(errorCode(reason)); }
    return null;
  }, [bind, currentOptions, handleDirectFailure, notifyResume, queryBound, refresh, settle, track]);

  const start = useCallback((deviceId: string, projectId: string, onUnsettled?: StartProgress, worktreeId?: string, selection?: StartModelOptions, fileIntent?: string) =>
    mutate({ deviceId, operation: "start_slot", projectId, worktreeId }, onUnsettled, undefined, selection, undefined, fileIntent), [mutate]);
  const checkOperation = useCallback(async (deviceId: string, requestId: string, operation: PendingOperation["operation"]) => {
    const binding = bind(deviceId);
    if (!binding) return;
    try {
      const entry = binding.scope.ledger.list(deviceId).find((saved) => saved.operation === operation && saved.requestId === requestId);
      if (entry) await queryBound(binding, entry, true);
    } catch { /* 只读核对失败不改变未知态或清除台账。 */ }
  }, [bind, queryBound]);
  const checkStart = useCallback((deviceId: string, requestId: string) => checkOperation(deviceId, requestId, "start_slot"), [checkOperation]);
  const checkResume = useCallback((deviceId: string, requestId: string) => checkOperation(deviceId, requestId, "resume_slot"), [checkOperation]);
  const resume = useCallback((deviceId: string, slot: SlotSummary, progress?: ResumeProgress) => {
    // 运行代只用于正在运行的槽位；恢复请求核对停止态、slot 和 session。
    if (workspaceReadOnly(slot.workspace) || (slot.state !== "stopped" && slot.state !== "failed" && slot.state !== "crashed")) return Promise.resolve(null);
    return mutate({ deviceId, operation: "resume_slot", slotId: slot.slot_id, sessionId: slot.session_id, worktreeId: slot.workspace?.worktree_id }, undefined, slot.project_id, undefined, progress);
  }, [mutate]);
  const pendingOperations = useCallback(() => {
    const active = current.current;
    if (!active) return [];
    return [...active.access.keys()].flatMap(deviceId => active.scope.ledger.list(deviceId));
  }, []);
  return { busy: ownerId !== null && busyOwner === ownerId, start, checkStart, resume, checkResume, pendingOperations };
}
