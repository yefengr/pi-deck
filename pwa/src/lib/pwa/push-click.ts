import type { NotificationPayload } from "@pi-air/protocol/control";
import { CLICK_PARAM, isPushAppClient, PUSH_MESSAGE_VERSION, pushSignal, validHandle } from "./push-message";
import { pageMatchesPushWorkspace, readPagePushWorkspace } from "./push-page";
import { currentPushSource } from "./push-registration";
import { claimPushClick } from "./push-state";

export type PushClick = { payload: NotificationPayload; clickedAt: number; ownerId: string; pairedAt: string };

function acceptsClicks(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && typeof Notification !== "undefined"
    && Notification.permission === "granted" && isPushAppClient(window.location.href, window.location.origin);
}

/** 同步移除 URL 句柄；异步事务取删和身份核验不会被路由规范化打断。 */
export function takeStartupClick(): Promise<PushClick | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  const url = new URL(window.location.href);
  const handles = url.searchParams.getAll(CLICK_PARAM);
  if (!handles.length) return Promise.resolve(null);
  try {
    url.searchParams.delete(CLICK_PARAM);
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  } catch { return Promise.resolve(null); }
  if (handles.length !== 1 || !validHandle(handles[0]) || !acceptsClicks()) return Promise.resolve(null);
  return claimPushClick(handles[0], pageMatchesPushWorkspace).catch(() => null);
}

export function listenPushClicks(listener: (click: PushClick) => void): () => void {
  if (typeof navigator === "undefined" || !navigator.serviceWorker) return () => {};
  let listening = true;
  const handle = (event: MessageEvent<unknown>) => {
    const data = event.data;
    if (!acceptsClicks() || !(pushSignal(data, "air-push:offer") || pushSignal(data, "air-push:click")) || !validHandle(data.scopeId)) return;
    const id = data.scopeId;
    void (async () => {
      if (!await currentPushSource(event.source, id) || !listening || !acceptsClicks()) return;
      if (data.kind === "air-push:offer") {
        if (await readPagePushWorkspace() && listening) event.ports[0]?.postMessage({ kind: "air-push:accept", v: PUSH_MESSAGE_VERSION });
        return;
      }
      if (!validHandle(data.handle)) return;
      const click = await claimPushClick(data.handle, pageMatchesPushWorkspace, id);
      if (click && listening && acceptsClicks()) listener(click);
    })().catch(() => {});
  };
  navigator.serviceWorker.addEventListener("message", handle);
  return () => { listening = false; navigator.serviceWorker.removeEventListener("message", handle); };
}
