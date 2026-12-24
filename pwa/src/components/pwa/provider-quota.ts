import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProviderQuotaEvent } from "@pi-deck/protocol/control";
import { ControlResponseError, type ControlClient } from "@/lib/control/control-client";
import { QuotaTransportDisconnected, type ProviderQuotaHandle } from "@/lib/control/provider-quota-subscription";
import { displayOrder, type QuotaChange, type QuotaRow, type QuotaScope, type QuotaSnapshot } from "@/lib/pwa/display-snapshot";
import { clearProjectQuota, openProjectQuota } from "@/lib/pwa/project-quota";
import { mergeQuota } from "@/lib/pwa/quota-snapshot";
import { safeText } from "@/lib/pwa/safe-display";

type Update = ProviderQuotaEvent["update"];
type Item = Extract<Update, { kind: "item" }>;
type Writer = (changes: readonly QuotaChange[]) => void;
export type ProviderQuotaSource = {
  scope: string;
  subscribe: (groupId: string, onUpdate: (update: Update) => void, onError: (error: unknown) => void) => ProviderQuotaHandle;
};

/** 额度属于授权的项目和分组。首发匹配时只交接会话写入器，不切换订阅。 */
export function useProviderQuotaSource(client: ControlClient | null, project?: string | null) {
  return useMemo<ProviderQuotaSource | undefined>(() => project && client ? {
    scope: JSON.stringify([client.channelId, project]),
    subscribe: (groupId, onUpdate, onError) => client.subscribeProviderQuota(project, groupId, onUpdate, onError),
  } : undefined, [project, client]);
}

/** 卡片可能仍挂载，但主区宽度不足，或工作区已被设置页收为 inert。 */
export function useProviderQuotaCardVisibility(surface: HTMLElement | null, enabled: boolean): boolean {
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    const main = surface?.parentElement;
    if (!enabled || !surface || !main) return;
    const laneAttributes = ["data-session-status-card", "data-chat-status-card"];
    const sync = () => setVisible(laneAttributes.some((attribute) => main.hasAttribute(attribute)) && !surface.closest("[inert]"));
    const observer = new MutationObserver(sync);
    observer.observe(main, { attributes: true, attributeFilter: laneAttributes });
    const workspace = surface.closest(".pwa-workspace-view");
    if (workspace) observer.observe(workspace, { attributes: true, attributeFilter: ["inert"] });
    sync();
    return () => observer.disconnect();
  }, [surface, enabled]);
  return enabled && visible;
}

export type QuotaInput = {
  owner?: string;
  groupId?: string;
  source?: ProviderQuotaSource;
  scope?: QuotaScope;
  history?: QuotaSnapshot;
  invalidated?: string;
  onQuota?: Writer;
};

type Target = { projectId: string; groupId: string };
type Feedback = "subscription" | "transport" | "refresh";
type QuotaState = {
  target: Target;
  live?: QuotaSnapshot;
  historicalMembers?: Set<string>;
  transient?: Map<string, Item>;
  received?: boolean;
  error?: Feedback;
  denied?: boolean;
  command?: boolean;
};
type Publish = (change: (previous: QuotaState) => QuotaState) => void;

/** 只暂存本批次真实事件，每个成员最多一次成功及其后的失败，不把展示兜底反写给会话。 */
function quotaHandoff() {
  let writer: Writer | undefined;
  let reset: QuotaChange | undefined;
  const items = new Map<string, QuotaChange[]>();
  function clear() {
    reset = undefined;
    items.clear();
  }
  return {
    clear,
    attach(next?: Writer) {
      if (writer === next) return;
      writer = next;
      if (writer && reset) {
        const ordered = [...items.values()].flat().sort((a, b) => a.order < b.order ? -1 : 1);
        writer([reset, ...ordered]);
      }
    },
    receive(change: QuotaChange) {
      if (change.update.kind === "reset") {
        clear();
        reset = change;
      } else {
        const { id, value } = change.update.entry;
        const first = items.get(id)?.[0];
        items.set(id, value.kind === "failed" && first?.update.kind === "item" && first.update.entry.value.kind !== "failed"
          ? [first, change] : [change]);
      }
      writer?.([change]);
    },
  };
}

function applyUpdate(state: QuotaState, update: Exclude<Update, { kind: "closed" }>, change?: QuotaChange): QuotaState {
  const live = change ? mergeQuota(state.live, state.target, [change]) : state.live;
  if (update.kind === "reset") {
    // 上一份慢读不能穿过成员删除边界，在同一 ID 重新加入时复活旧值。
    const historicalMembers = new Set(update.ids.filter(id => !state.historicalMembers || state.historicalMembers.has(id)));
    return { target: state.target, live, received: true, historicalMembers, command: state.command };
  }
  const transient = new Map(state.transient);
  if (change) transient.delete(update.entry.id);
  else transient.set(update.entry.id, update);
  return { ...state, live, transient };
}

/** 在 Control 事件入口固定批次与归属。React 只接收展示投影，不承担写入或关闭时补交。 */
function watchQuota(target: Target, subscribe: ProviderQuotaSource["subscribe"], scope: QuotaScope | undefined,
  handoff: ReturnType<typeof quotaHandoff>, publish: Publish) {
  let handle: ProviderQuotaHandle | undefined;
  let expired = false;
  let retryable = false;
  let attempt = 0;
  let command: symbol | undefined;
  let batch: string | undefined;
  let members = new Set<string>();
  const fail = (error?: unknown) => {
    batch = undefined;
    command = undefined;
    handoff.clear();
    if (error instanceof QuotaTransportDisconnected) {
      publish(state => ({ ...state, received: false, transient: undefined, error: "transport", command: false }));
      return;
    }
    ++attempt;
    handle?.close();
    handle = undefined;
    const code = error instanceof ControlResponseError ? error.code : undefined;
    if (code === "unauthorized" || code === "project_unavailable" || code === "not_found") {
      if (scope) void clearProjectQuota(scope, code === "not_found" ? scope.groupId : undefined).catch(() => {});
      publish(() => ({ target, denied: true }));
      return;
    }
    retryable = true;
    publish(state => ({ ...state, received: false, transient: undefined, error: "subscription", command: false }));
  };
  const open = () => {
    if (expired) return;
    retryable = false;
    const current = ++attempt;
    handoff.clear();
    const project = scope && openProjectQuota(scope);
    try {
      const next = subscribe(target.groupId, update => {
        if (expired || current !== attempt) return;
        if (update.kind === "closed") return fail();
        const order = displayOrder();
        if (update.kind === "reset") {
          batch = order;
          members = new Set(update.ids);
        } else if (!members.has(update.entry.id)) return;
        if (!batch) return;
        const change = update.kind === "reset" || (!update.refreshing && update.entry.value.kind !== "pending")
          ? { batch, order, update } : undefined;
        if (change) {
          project?.([change]);
          if (scope) handoff.receive(change);
        }
        publish(state => applyUpdate(state, update, change));
      }, error => { if (!expired && current === attempt) fail(error); });
      // 同步回调也可能先于 subscribe 返回句柄宣布失败。
      if (expired || current !== attempt) next.close();
      else handle = next;
    } catch (error) {
      if (!expired && current === attempt) fail(error);
    }
  };
  const refresh = async () => {
    if (expired) return;
    if (retryable) {
      publish(state => ({ ...state, error: undefined }));
      open();
      return;
    }
    if (!handle || !batch || command) return;
    const id = Symbol();
    command = id;
    publish(state => ({ ...state, error: undefined, command: true }));
    try {
      await handle.refresh();
      if (!expired && command === id) publish(state => ({ ...state, command: false }));
    } catch {
      if (!expired && command === id) publish(state => ({ ...state, command: false, transient: undefined, error: "refresh" }));
    } finally {
      if (command === id) command = undefined;
    }
  };
  // 同一帧内撤销打开时不发送订阅。
  queueMicrotask(open);
  return { refresh, close() { expired = true; handle?.close(); } };
}

function displayRows(state: QuotaState, history: QuotaSnapshot | undefined, carried: QuotaSnapshot | undefined, active: boolean): QuotaRow[] {
  if (state.denied) return [];
  // 首发交接后，正式行可能只写回了 reset。尚无结果的空行不能盖掉预览占位。
  const fallback = new Map(carried?.rows.map(row => [row.id, row]));
  for (const row of history?.rows ?? []) {
    if (row.entry || row.failure || row.order) fallback.set(row.id, row);
  }
  const rows = state.live?.rows ?? history?.rows ?? carried?.rows ?? [];
  const result: QuotaRow[] = [];
  for (const row of rows) {
    const saved = !row.order && (!state.live || state.historicalMembers?.has(row.id)) ? fallback.get(row.id) : undefined;
    const display = row.entry || row.failure ? row : saved ?? row;
    if (display.entry || display.failure) result.push(display);
    else if (!row.order && active && state.received) {
      const pending = state.transient?.get(row.id)?.entry;
      result.push(pending && safeText(pending.name) ? { id: row.id, entry: { ...pending, value: { kind: "pending" } } } : { id: row.id });
    }
  }
  return result;
}

export type ProviderQuotaView = ReturnType<typeof useProviderQuota>;

/** 同一工作区只订阅一次。读缓存、接入会话写入器、切换折叠都不重开通道。 */
export function useProviderQuota({ owner, groupId = "", source, scope, history, invalidated, onQuota }: QuotaInput, visible: boolean) {
  const projectId = scope?.projectId ?? "";
  const { deviceId, pairedAt } = scope ?? {};
  const subscribe = source?.subscribe;
  const target = useMemo(() => ({ projectId, groupId, owner }), [projectId, groupId, owner]);
  const binding = useMemo(() => ({
    target, channel: source?.scope, subscribe, invalidated, handoff: quotaHandoff(),
    scope: deviceId && pairedAt !== undefined && groupId && projectId ? { deviceId, pairedAt, groupId, projectId } : undefined,
  }), [target, source?.scope, subscribe, deviceId, pairedAt, groupId, projectId, invalidated]);
  const active = Boolean(visible && subscribe && groupId && (!scope || scope.groupId === groupId));
  const [state, setState] = useState<QuotaState>({ target });
  const [seen, setSeen] = useState({ binding, active, history, onQuota, carried: undefined as QuotaSnapshot | undefined });
  if (seen.binding !== binding || seen.active !== active || seen.history !== history || seen.onQuota !== onQuota) {
    const previous = seen.binding.target;
    const changed = previous.owner !== owner || previous.groupId !== groupId
      || (previous.projectId && projectId && previous.projectId !== projectId)
      || (binding.scope && seen.binding.scope && (binding.scope.deviceId !== seen.binding.scope.deviceId
        || binding.scope.pairedAt !== seen.binding.scope.pairedAt));
    const carried = !changed && onQuota && seen.binding === binding
      ? seen.onQuota ? seen.carried : seen.history : undefined;
    setSeen({ binding, active, history, carried, onQuota });
    if (changed) setState({ target });
    else if (seen.binding !== binding || seen.active !== active) setState({ target, live: state.live,
      historicalMembers: state.historicalMembers, denied: seen.binding.subscribe === subscribe && state.denied });
  }
  // 另一标签的明确撤权或删除也会使原清单过期。下一份真实 reset 到来之前只读已裁剪的历史。
  if (invalidated && state.live && state.live.batch <= invalidated) {
    setState({ target, denied: state.denied });
    if (seen.carried) setSeen({ binding, active, history, onQuota, carried: undefined });
  }
  const connection = useRef<ReturnType<typeof watchQuota> | null>(null);
  // reset 会移除可选的 denied 字段；false → undefined 不是授权变化，不能重开订阅。
  const denied = Boolean(state.denied);
  useLayoutEffect(() => { binding.handoff.attach(onQuota); }, [binding, onQuota]);
  useLayoutEffect(() => {
    if (!active || !binding.subscribe || denied) return;
    const watch = watchQuota(binding.target, binding.subscribe, binding.scope, binding.handoff, patch => {
      setState(current => current.target === binding.target ? patch(current) : current);
    });
    connection.current = watch;
    return () => { watch.close(); connection.current = null; };
  }, [active, binding, denied]);
  const rows = useMemo(() => displayRows(state, history, seen.carried, active), [state, history, seen.carried, active]);
  const initial = active && !state.denied && !state.received && !state.error;
  const pending = active && (initial || Boolean(state.command) || [...state.transient?.values() ?? []].some(item => item.refreshing));
  const live = state.live;
  const waiting = live?.rows.some(row => !row.order || row.order <= live.batch);
  const filling = active && !state.error && (initial || Boolean(state.received && waiting));
  return { rows, initial, filling, pending, error: state.error, active: active && !state.denied,
    refresh: () => { void connection.current?.refresh(); } };
}
