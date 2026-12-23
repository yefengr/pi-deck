import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProviderQuotaEvent } from "@pi-deck/protocol/control";
import type { ControlClient } from '@/lib/control/control-client';
import type { ProviderQuotaHandle } from "@/lib/control/provider-quota-subscription";

type Update = ProviderQuotaEvent["update"];
type Item = Extract<Update, { kind: "item" }>;
export type ProviderQuotaSource = {
  scope: string;
  subscribe: (groupId: string, onUpdate: (update: Update) => void, onError: (error: unknown) => void) => ProviderQuotaHandle;
};

/** 额度属于授权的项目和分组。切换草稿与正式会话不改变订阅，换组由额度组件处理。 */
export function useProviderQuotaSource(client: ControlClient | null, project?: string | null) {
  return useMemo<ProviderQuotaSource | undefined>(() => project && client ? {
    scope: JSON.stringify([client.channelId, project]),
    subscribe: (groupId, onUpdate, onError) => client.subscribeProviderQuota(project, groupId, onUpdate, onError),
  } : undefined, [project, client]);
}

type QuotaView = {
  rows?: Map<string, Item | undefined>;
  error?: "subscription" | "refresh";
  command?: symbol;
};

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

/** 新打开时重新订阅；退出动效只保留已展示的结果，不再接收事件。 */
export function useProviderQuota(groupId: string, subscribe: ProviderQuotaSource["subscribe"], active: boolean) {
  const target = useMemo(() => ({ groupId, subscribe }), [groupId, subscribe]);
  const [view, setView] = useState<QuotaView & { target: typeof target; active: boolean }>({ target, active });
  if (target !== view.target || active !== view.active) {
    setView(!active && target === view.target ? { ...view, active, command: undefined } : { target, active });
  }
  const refreshAction = useRef<() => void>(null);
  useLayoutEffect(() => {
    if (!active) return;
    let expired = false;
    let handle: ProviderQuotaHandle | undefined;
    let command: symbol | undefined;
    let attempt = 0;
    let subscriptionFailed = false;
    const failSubscription = () => {
      if (expired) return;
      subscriptionFailed = true;
      command = undefined;
      setView({ target, active, error: "subscription" });
    };
    const update = (event: Update) => {
      if (expired) return;
      if (event.kind === "closed") {
        failSubscription();
        return;
      }
      if (event.kind === "reset") subscriptionFailed = false;
      setView((current) => {
        if (event.kind === "reset") return { ...current, error: undefined, rows: new Map(event.ids.map((id) => [id, undefined])) };
        if (!current.rows?.has(event.entry.id)) return current;
        return { ...current, rows: new Map(current.rows).set(event.entry.id, event) };
      });
    };
    const open = () => {
      if (expired) return;
      const current = ++attempt;
      handle?.close();
      handle = undefined;
      subscriptionFailed = false;
      try {
        handle = subscribe(groupId, (event) => { if (current === attempt) update(event); },
          () => { if (current === attempt) failSubscription(); });
      } catch {
        failSubscription();
      }
    };
    const refresh = async () => {
      if (subscriptionFailed) {
        setView({ target, active });
        open();
        return;
      }
      if (!handle || command) return;
      const id = Symbol();
      command = id;
      setView((current) => ({ ...current, error: undefined, command: id }));
      try {
        await handle.refresh();
        if (!expired && command === id) setView((current) => ({ ...current, command: undefined }));
      } catch {
        if (!expired && command === id) setView((current) => ({
          ...current, command: undefined, error: "refresh",
          rows: current.rows && new Map(Array.from(current.rows, ([key, value]) => [key, value && { ...value, refreshing: false }])),
        }));
      } finally {
        if (command === id) command = undefined;
      }
    };
    // 同一帧内撤销打开时不发送订阅。
    queueMicrotask(open);
    refreshAction.current = () => { void refresh(); };
    return () => {
      expired = true;
      refreshAction.current = null;
      handle?.close();
    };
  }, [active, groupId, subscribe, target]);
  const initial = active && !view.rows && !view.error;
  const pending = active && (initial || Boolean(view.command) || Array.from(view.rows?.values() ?? []).some((row) => row?.refreshing));
  return { ...view, initial, pending, refresh: () => refreshAction.current?.() };
}
