import { useLayoutEffect, useState } from "react";
import type { ProviderQuota } from "@pi-deck/protocol/control";

export type ProviderQuotaSource = { scope: string; read: (groupId: string, refresh: boolean) => Promise<ProviderQuota[]> };

type Request = "read" | "refresh" | null;
type QuotaView = { active: boolean; request: Request; result: ProviderQuota[] | null | undefined };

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

/** 数据随当前可见期读取，不跨打开保留缓存；退出动效期间只保留已展示的结果。 */
export function useProviderQuota(groupId: string, read: ProviderQuotaSource["read"], active: boolean) {
  const [view, setView] = useState<QuotaView>(() => ({ active, request: active ? "read" : null, result: undefined }));
  if (active !== view.active) setView(active ? { active, request: "read", result: undefined } : { ...view, active });
  const { request } = view;
  useLayoutEffect(() => {
    if (!active || request === null) return;
    let expired = false;
    const load = async () => {
      if (expired) return;
      let result: QuotaView["result"];
      try {
        result = await read(groupId, request === "refresh");
      } catch {
        result = null;
      }
      if (!expired) setView({ active: true, request: null, result });
    };
    // 同一帧内撤销打开时不发请求；清理同时屏蔽旧目标的迟到回包。
    queueMicrotask(() => { void load(); });
    return () => { expired = true; };
  }, [active, groupId, read, request]);
  return {
    result: view.result,
    pending: request !== null,
    refresh: () => setView((current) => current.active && current.request === null ? { ...current, request: "refresh" } : current),
  };
}
