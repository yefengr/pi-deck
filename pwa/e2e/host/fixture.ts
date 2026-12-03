import { expect, type BrowserContext, type Page } from "playwright/test";
import { randomUUID } from "node:crypto";
import { parseTimelineEventV2 } from "@pi-deck/protocol/session";
import { fixture, eventually } from "../../../host/test/fixture.mjs";
import { startStaticPreview } from "../../scripts/start-e2e-server.mjs";

export async function startWorld() {
  const cleanups: (() => Promise<void>)[] = [];
  const f = await fixture({ after: (fn: () => Promise<void>) => cleanups.push(fn) }, { hostname: "deck-browser-host" });
  const preview = await startStaticPreview({ host: "127.0.0.1", port: 0 });
  const address = preview.httpServer.address();
  if (!address || typeof address === "string") throw new Error("preview address missing");
  const baseURL = `http://127.0.0.1:${address.port}`;
  const relayUrl = `ws://127.0.0.1:${f.server!.port}`;
  return { ...f, baseURL, relayUrl,
    online: async () => eventually(async () => (await f.cli("status")).relay_online),
    cleanup: async () => {
      await new Promise<void>((resolve, reject) => preview.httpServer.close((error) => error ? reject(error) : resolve()));
      for (const cleanup of cleanups.reverse()) await cleanup();
    },
  };
}
export type World = Awaited<ReturnType<typeof startWorld>>;
export type Wire = { type?: string; purpose?: string; target?: { kind?: string; endpoint_id?: string }; ct?: string; [key: string]: unknown };
export function inner(frame: Wire): Record<string, unknown> | null {
  if (frame.type !== "route" || typeof frame.ct !== "string") return null;
  try { return JSON.parse(Buffer.from(frame.ct, "base64").toString("utf8")); } catch { return null; }
}
export async function prepareContext(context: BrowserContext, world: World) {
  context.setDefaultTimeout(15_000);
  // Chromium 对注入的预览响应执行 LNA 检查；仅向本次 loopback 页面授予权限。
  await context.grantPermissions(["local-network-access"], { origin: world.baseURL });
  await context.addInitScript(() => { if (location.hostname === "127.0.0.1") localStorage.setItem("pi-deck-language", "zh"); });
  await context.route("**/app", async (route) => {
    const response = await route.fetch();
    const html = (await response.text()).replace(/(<meta name="pi-deck-default-relay-url" content=")[^"]+/, `$1${world.relayUrl}`);
    await route.fulfill({ response, body: html });
  });
}
export async function observeWire(page: Page, world: World, options: { loseFirstStartResult?: boolean; holdFirstSessionReady?: boolean } = {}) {
  const sent: Wire[] = []; const received: Wire[] = [];
  let dropped = false;
  let holdFirstSessionReady = options.holdFirstSessionReady;
  let releaseSessionReady: (() => void) | undefined;
  let disconnect: (() => void) | undefined;
  await page.routeWebSocket(`${world.relayUrl}/**`, (socket) => {
    const server = socket.connectToServer();
    disconnect = () => socket.close({ code: 1012, reason: "isolated test reconnect" });
    socket.onMessage((message) => {
      const frame = JSON.parse(String(message)) as Wire;
      sent.push(frame); server.send(message);
    });
    server.onMessage((message) => {
      const frame = JSON.parse(String(message)) as Wire;
      received.push(frame);
      if (options.loseFirstStartResult && !dropped && inner(frame)?.type === "start_slot_result") {
        dropped = true; socket.close({ code: 1012, reason: "isolated test response loss" }); return;
      }
      if (holdFirstSessionReady && inner(frame)?.type === "session_ready") {
        holdFirstSessionReady = false;
        releaseSessionReady = () => socket.send(message);
        return;
      }
      socket.send(message);
    });
  });
  return { sent, received, disconnect: () => {
    if (!disconnect) throw new Error("expected an open Relay route");
    disconnect();
  }, releaseFirstSessionReady: () => {
    if (!releaseSessionReady) throw new Error("expected a held session_ready first");
    const release = releaseSessionReady;
    releaseSessionReady = undefined;
    release();
  } };
}
export async function pairPage(page: Page, world: World, wire: { received: Wire[] }) {
  await page.goto(`${world.baseURL}/app`);
  await expect.poll(() => wire.received.map((frame) => frame.type)).toContain("relay_info");
  const { code } = await world.cli("pair");
  const trigger = page.getByRole("button", { name: "开始配对", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(trigger).toBeFocused();
  await trigger.click();
  // 成熟配对输入在凑齐8位时自动提交，不能再点击已退出的弹窗。
  await dialog.getByPlaceholder("K7MP4Q2D").fill(code);
  await expect(dialog).not.toBeVisible();
  await expect(page.locator(".pwa-console-title")).toHaveText("deck-browser-host");
  await expect(page.locator(".pwa-console-status")).toHaveText("设备控制在线");
}
/** 本地历史样本只用于离线读取回归；不伪造当前 Worker 的正式提交或时间线回包。 */
export async function seedReadOnlyHistory(page: Page, deviceId: string, slotId: string) {
  const eventId = randomUUID();
  const event = { event_id: eventId, event_seq: 1, session_id: randomUUID(), leaf_id: "cached-leaf", timestamp: Date.now(), group_id: "cached-group", kind: "user", message_id: eventId, blocks: [{ type: "text", text: "本地只读回归样本" }], origin: "extension", delivery: "normal", status: "committed" };
  parseTimelineEventV2(event);
  await page.evaluate(async ({ deviceId, slotId, event }) => {
    if (location.hostname !== "127.0.0.1") throw new Error("cache fixture must stay on loopback");
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open("pi-deck"); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    const sessionId = event.session_id; const eventId = event.event_id; const timestamp = event.timestamp;
    const id = [deviceId, slotId, sessionId].map(encodeURIComponent).join(":");
    const scope = { deviceId, endpointId: slotId, sessionId, leafId: "cached-leaf" };
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["sessions", "events"], "readwrite");
      tx.objectStore("sessions").put({ id, ...scope, startedAt: timestamp, updatedAt: timestamp, eventCount: 1, preview: "本地只读回归样本", previewEventId: eventId, firstEventId: eventId, lastEventId: eventId });
      tx.objectStore("events").put({ id: `${id}:${eventId}`, ...scope, eventId, eventSeq: 1, hasPreview: 1, timestamp, groupId: "cached-group", event });
      tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => reject(tx.error);
    });
  }, { deviceId, slotId, event });
}

export async function openConsole(page: Page) {
  const desktop = page.locator(".pwa-desktop-navigation .pwa-console-entry button");
  if (await desktop.isVisible()) { await desktop.click(); return; }
  await page.locator(".pwa-session-trigger").click();
  await page.locator(".pwa-session-sheet .pwa-console-entry button").click();
  await expect(page.locator(".pwa-session-sheet")).not.toBeVisible();
}
