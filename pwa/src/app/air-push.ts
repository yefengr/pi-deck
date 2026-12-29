import {
  CLICK_PARAM, genericPushCopy, isPushAppClient, parsePushPayload, pushSignal, pushTarget, scopeId, targetPayload,
  PUSH_MESSAGE_VERSION,
} from "../lib/pwa/push-message";
import { canDisplayPush, markSubscriptionChanged, savePushClick } from "../lib/pwa/push-state";

// 专用注册不接管应用页面，不监听 fetch，也不持有认证通道。
declare const self: ServiceWorkerGlobalScope;
const HOT_OFFER_MS = 500;

const ownScope = () => scopeId(self.registration.scope, self.location.origin);
const appClients = async () => (await self.clients.matchAll({ type: "window", includeUncontrolled: true }))
  .filter(client => isPushAppClient(client.url, self.location.origin));

async function showPush(data: PushMessageData | null): Promise<void> {
  const id = ownScope();
  const payload = data ? parsePushPayload(data.arrayBuffer()) : null;
  if (id && payload && await canDisplayPush(id, payload).catch(() => false)) {
    const { device_id, slot_id, session_id, result_id } = payload;
    await self.registration.showNotification(payload.title, {
      body: payload.body, data: pushTarget(payload), tag: JSON.stringify([device_id, slot_id, session_id, result_id]),
    });
    return;
  }
  // 已在途的消息仍满足 Web Push 的可见要求，但不暴露已失效的内容或目标。
  const { title, body } = genericPushCopy(self.navigator.language);
  await self.registration.showNotification(title, { body });
}

function offer(client: WindowClient, id: string): Promise<WindowClient | null> {
  const { port1, port2 } = new MessageChannel();
  return new Promise<WindowClient | null>(resolve => {
    const done = (value: WindowClient | null) => { clearTimeout(timer); port1.close(); resolve(value); };
    const timer = setTimeout(() => done(null), HOT_OFFER_MS);
    port1.onmessage = event => done(pushSignal(event.data, "air-push:accept") ? client : null);
    try { client.postMessage({ kind: "air-push:offer", v: PUSH_MESSAGE_VERSION, scopeId: id }, [port2]); }
    catch { port2.close(); done(null); }
  });
}

async function handoff(id: string, data: unknown, clickedAt: number): Promise<void> {
  const payload = targetPayload(data);
  if (!payload) return;
  // 查找窗口与核验意图同时进行，保留 notificationclick 的窗口激活权限。
  const [handle, clients] = await Promise.all([
    savePushClick(id, pushTarget(payload), clickedAt), appClients(),
  ]);
  if (!handle) return;
  // 只聚焦已应答相同消息格式的窗口；多个窗口不消费同一个句柄。
  const available = await Promise.all(clients.map(client => offer(client, id)));
  for (const client of available) {
    if (!client) continue;
    try {
      const focused = await client.focus();
      focused.postMessage({ kind: "air-push:click", v: PUSH_MESSAGE_VERSION, scopeId: id, handle });
      return;
    } catch { /* 已关闭的旧窗口不妨碍固定入口。 */ }
  }
  await self.clients.openWindow(`/app?${CLICK_PARAM}=${handle}`);
}

self.addEventListener("push", event => event.waitUntil(showPush(event.data)));
self.addEventListener("notificationclick", event => {
  const clickedAt = Date.now();
  event.notification.close();
  const id = ownScope();
  if (id && !event.action) event.waitUntil(handoff(id, event.notification.data, clickedAt).catch(() => {}));
});
self.addEventListener("pushsubscriptionchange", (event: ExtendableEvent) => {
  const id = ownScope();
  if (!id) return;
  event.waitUntil((async () => {
    await markSubscriptionChanged(id).catch(() => {});
    for (const client of await appClients()) {
      try { client.postMessage({ kind: "air-push:changed", v: PUSH_MESSAGE_VERSION, scopeId: id }); }
      catch { /* 其中一个窗口关闭不影响其他窗口。 */ }
    }
  })());
});
self.addEventListener("message", event => {
  const id = ownScope();
  const source = event.source;
  if (!id || !source || !("url" in source) || !("type" in source) || source.type !== "window"
      || !isPushAppClient(source.url, self.location.origin) || !pushSignal(event.data, "air-push:probe") || event.data.scopeId !== id) return;
  event.ports[0]?.postMessage({ kind: "air-push:ready", v: PUSH_MESSAGE_VERSION, scopeId: id });
});
