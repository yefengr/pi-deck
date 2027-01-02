import { expect, test as base, type BrowserContext, type Locator, type Page, type TestInfo } from "playwright/test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFileFrame } from "@pi-air/protocol/outer";
import type { SessionHistoryPage } from "@pi-air/protocol/control";
import { parseTimelineEventV2 } from "@pi-air/protocol/session";
import { fixture, eventually } from "../../../host/test/fixture.mjs";
import { delayHostRouteAcks } from "../../../host/test/relay-ack-gate.mjs";
import { startStaticPreview } from "../../scripts/start-e2e-server.mjs";

// Context 创建或关闭抛错时，用例自身的 finally 不一定能执行到 world.cleanup()。
const scopes = new WeakMap<TestInfo, AsyncDisposableStack>();
export const test = base.extend<{ worldScope: void }>({
  worldScope: [async ({}, run, info) => {
    const scope = new AsyncDisposableStack();
    scopes.set(info, scope);
    try { await run(); }
    finally {
      scopes.delete(info);
      await scope.disposeAsync();
    }
  }, { auto: true }],
});

export async function startWorld(options: {
  stubWorkerTools?: boolean;
  modelReply?: (body: { messages: { role: string; content: unknown }[] }) => string;
  modelToolCall?: (body: { messages?: { role?: string; content?: unknown }[] }, count: number) =>
    { name: string; args: Record<string, unknown> } | undefined;
} = {}) {
  const scope = scopes.get(test.info());
  if (!scope) throw new Error("startWorld requires test from ./fixture");
  // 按创建逆序释放；单个服务关闭失败也要继续清理其他服务，最后向 Playwright 报错。
  const resources = new AsyncDisposableStack();
  let closing: Promise<void> | undefined;
  const cleanup = () => closing ??= resources.disposeAsync();
  scope.defer(cleanup);
  const hooks = { after: (fn: () => Promise<void>) => resources.defer(fn) };
  const f = await fixture(hooks, { ...options, hostname: "air-browser-host" });
  const preview = await startStaticPreview({ host: "127.0.0.1", port: 0 });
  resources.defer(() => new Promise<void>((resolve, reject) => {
    preview.httpServer.close((error) => error ? reject(error) : resolve());
  }));
  const address = preview.httpServer.address();
  if (!address || typeof address === "string") throw new Error("preview address missing");
  const baseURL = `http://127.0.0.1:${address.port}`;
  const relayUrl = `ws://127.0.0.1:${f.server!.port}`;
  return { ...f, baseURL, relayUrl,
    delayHostRouteAcks: (delayMs: number) => delayHostRouteAcks(hooks, f.server!.port, delayMs),
    online: async () => eventually(async () => (await f.cli("status")).relay_online),
    createPeer: async (hostname: string) => {
      const peer = await fixture(hooks, { hostname, relay: false });
      return { ...peer, online: async () => eventually(async () => (await peer.cli("status")).relay_online) };
    },
    cleanup,
  };
}
export type World = Awaited<ReturnType<typeof startWorld>>;
export function initFixtureRepository(world: World) {
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: world.project, encoding: "utf8",
    env: { ...world.world, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  git("init", "-b", "main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Initial fixture");
  return git;
}
export type Wire = { type?: string; purpose?: string; device_id?: string; target?: { kind?: string; endpoint_id?: string }; ct?: string; [key: string]: unknown };
function observedFrame(message: string | Buffer, direction: "ownerToRelay" | "relayToOwner"): Wire {
  if (typeof message === "string") return JSON.parse(message) as Wire;
  const { route, header, bytes } = decodeFileFrame(direction, message);
  return { ...route, file: { ...header, bytes } };
}
export function inner(frame: Wire): Record<string, unknown> | null {
  if (frame.file) return frame.file as Record<string, unknown>;
  if (frame.type !== "route" || typeof frame.ct !== "string") return null;
  try { return JSON.parse(Buffer.from(frame.ct, "base64").toString("utf8")); } catch { return null; }
}
export async function prepareContext(context: BrowserContext, world: World) {
  context.setDefaultTimeout(15_000);
  // Chromium 对注入的预览响应执行 LNA 检查；仅向本次 loopback 页面授予权限。
  await context.grantPermissions(["local-network-access"], { origin: world.baseURL });
  await context.addInitScript(() => { if (location.hostname === "127.0.0.1") localStorage.setItem("pi-air-language", "zh"); });
  // 设置页刷新同样要注入本轮隔离 Relay，不能回落到静态构建的默认地址。
  await context.route(url => url.origin === world.baseURL && ['/app', '/app/settings'].includes(url.pathname), async (route) => {
    // 第二个页面可能正好在本地预览服回收空闲连接时打开。只让注入 Relay 的 HTML 单次取回，不复用旧连接。
    const response = await route.fetch({ headers: { ...route.request().headers(), connection: "close" } });
    const html = (await response.text()).replace(/(<meta name="pi-air-default-relay-url" content=")[^"]+/, `$1${world.relayUrl}`);
    await route.fulfill({ response, body: html });
  });
}
export function resourceFrame(frame: Wire): Record<string, unknown> | undefined {
  const envelope = inner(frame);
  if (frame.file && frame.purpose === "control" && envelope) return envelope;
  if (envelope?.type === "session_resource" || envelope?.type === "session_resource_event") {
    return envelope.frame as Record<string, unknown>;
  }
  if (envelope?.type === "session_resource_result" && envelope.status === "ok") {
    return (envelope.result as { frame?: Record<string, unknown> }).frame;
  }
}
export async function observeWire(page: Page, world: World, options: {
  loseFirstStartResult?: boolean; holdFirstSessionReady?: boolean;
  beforeConnect?: () => Promise<void>;
  deliverOutbound?: (frame: Wire, deliver: () => void) => void;
  deliverHistory?: (result: SessionHistoryPage, deliver: () => void) => void;
  deliverLaunchPreview?: (deliver: () => void) => void;
  deliverFileOpened?: (deliver: () => void) => void;
} = {}) {
  const sent: Wire[] = []; const received: Wire[] = [];
  let dropped = false;
  let holdFirstSessionReady = options.holdFirstSessionReady;
  let releaseSessionReady: (() => void) | undefined;
  let disconnect: (() => void) | undefined;
  await page.routeWebSocket(`${world.relayUrl}/**`, async (socket) => {
    if (options.beforeConnect) await options.beforeConnect();
    const server = socket.connectToServer();
    disconnect = () => {
      // route.close 只关闭指定一侧。服务器连接也必须断开，否则同一 Owner 的旧代理还会收到会话广播。
      void server.close({ code: 4000, reason: 'isolated test reconnect' });
      void socket.close({ code: 1012, reason: 'isolated test reconnect' });
    };
    socket.onMessage((message) => {
      const frame = observedFrame(message, "ownerToRelay");
      const deliver = () => { sent.push(frame); server.send(message); };
      if (options.deliverOutbound) options.deliverOutbound(frame, deliver);
      else deliver();
    });
    server.onMessage((message) => {
      const frame = observedFrame(message, "relayToOwner");
      received.push(frame);
      const payload = inner(frame);
      if (options.deliverFileOpened && resourceFrame(frame)?.type === "file_opened") {
        options.deliverFileOpened(() => socket.send(message));
        return;
      }
      if (options.deliverLaunchPreview && payload?.type === 'inspect_project_launch_result') {
        options.deliverLaunchPreview(() => socket.send(message));
        return;
      }
      if (options.deliverHistory && payload?.type === "read_session_history_result" && payload.status === "ok") {
        options.deliverHistory(payload.result as SessionHistoryPage, () => socket.send(message));
        return;
      }
      if (options.loseFirstStartResult && !dropped && payload?.type === "start_slot_result" && payload.status === "ok") {
        // 只丢业务回执；测试另行让真实连接重建，由产品查账。
        dropped = true;
        return;
      }
      if (holdFirstSessionReady && payload?.type === "session_ready") {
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
export async function finishPairing(page: Page, host: Pick<World, "cli">) {
  const { code } = await host.cli("pair");
  const dialog = page.getByRole("dialog");
  // 成熟配对输入在凑齐8位时自动提交，不能再点击已退出的弹窗。
  await dialog.getByPlaceholder("K7MP4Q2D").fill(code);
  await expect(dialog).not.toBeVisible();
}

export async function pairPage(page: Page, world: World, wire: { received: Wire[] }) {
  await page.goto(`${world.baseURL}/app`);
  await expect.poll(() => wire.received.find((frame) => frame.type === "relay_info")).toMatchObject({ relay_build: 0 });
  const trigger = page.getByRole("button", { name: "开始配对", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await finishPairing(page, world);
  await expect.poll(() => wire.received.find((frame) => frame.type === "pairing_target" && frame.device_id)).toMatchObject({ control_version: 3, session_version: 3 });
  await expect.poll(() => wire.received.find((frame) => frame.type === "device_state" && frame.online === true)).toMatchObject({ control_version: 3, session_version: 3, host_build: 0 });
  await expect(firstMessageInput(page)).toBeVisible();
}

const BOOTSTRAP_PROMPT = "隔离测试启动会话";
// 只有新建首次输入保留 chat-first-*；原会话停机和实时使用同一个输入入口。
export const firstMessageInput = (page: Page) => page.getByTestId("chat-first-input");
export const firstMessageSend = (page: Page) => page.getByTestId("chat-first-send");
export const composer = (page: Page) => page.getByPlaceholder("向 Pi 发送消息…", { exact: true });
export const sendMessage = (page: Page) => page.getByRole("button", { name: "发送消息", exact: true });
export const reply = (page: Page) => page.locator(".pwa-message-list").getByText("local fixture", { exact: true });
export const desktopNavigation = (page: Page) => page.locator(".pwa-desktop-navigation");
export function sessionRows(scope: Page | Locator, liveness: "online" | "stopped" | "unknown" | "history_only" | "device_offline" | "unverified") {
  return scope.getByTestId("chat-session-row").and(scope.locator(`[data-liveness="${liveness}"]`));
}
export async function selectSession(row: Locator) {
  await row.getByRole("button").and(row.locator("button:not([data-testid='chat-session-menu'])")).click();
}
export async function submitFirstMessage(page: Page, text: string, doubleClick = false) {
  const input = firstMessageInput(page);
  await expect(input).toBeEditable();
  await input.fill(text);
  const send = firstMessageSend(page);
  if (doubleClick) await send.dblclick();
  else await send.click();
}
export async function stopFixtureSlot(world: World, slot: { slot_id: string; session_id: string }) {
  // 仅操作隔离 fixture 的本机管理 socket；由 Host 确认退出并更新登记。
  const stopped = { slot_id: slot.slot_id, session_id: slot.session_id, state: "stopped" };
  expect(await world.cli("stop", slot.slot_id)).toMatchObject(stopped);
  expect(await world.cli("ps")).toEqual(expect.arrayContaining([expect.objectContaining(stopped)]));
}
export async function startLiveSession(page: Page, wire: { received: Wire[] }, text = BOOTSTRAP_PROMPT) {
  const runEnds = () => wire.received.map(inner).filter((frame) => frame?.type === "timeline_event" && (frame.event as { kind?: string })?.kind === "run_end").length;
  const before = runEnds();
  await submitFirstMessage(page, text);
  await expect.poll(runEnds).toBeGreaterThan(before);
  await expect(reply(page)).toBeVisible();
  await expect(composer(page)).toBeEnabled();
}
export async function startEmptyLiveSession(page: Page, world: World, wire: { received: Wire[] }) {
  // 用不产生原生消息的扩展命令完成首发，保留空历史，不清空或替换已经启动的会话。
  writeFileSync(join(world.agentDir, "extensions", "browser-empty.ts"),
    `export default pi => pi.registerCommand('fixture-empty', { handler: async () => {} });`);
  const offset = wire.received.length;
  const baseline = world.inputs.length;
  await submitFirstMessage(page, "/fixture-empty");
  await expect.poll(() => wire.received.slice(offset).map(inner).some((frame) =>
    frame?.type === "user_message_status" && frame.status === "handled")).toBe(true);
  await expect(composer(page)).toBeEditable();
  await expect(composer(page)).toHaveValue("");
  expect(world.inputs).toHaveLength(baseline);
  return baseline;
}
/** 本地历史样本只用于离线读取回归；不伪造当前 Worker 的正式提交或时间线回包。 */
export async function seedReadOnlyHistory(page: Page, deviceId: string, slotId: string, sessionId: string = randomUUID()) {
  const eventId = randomUUID();
  const event = { event_id: eventId, event_seq: 1, session_id: sessionId, leaf_id: "cached-leaf", timestamp: Date.now(), group_id: "cached-group", kind: "user", message_id: eventId, blocks: [{ type: "text", text: "本地只读回归样本" }], origin: "extension", delivery: "normal", status: "committed" };
  parseTimelineEventV2(event);
  await page.evaluate(async ({ deviceId, slotId, event }) => {
    if (location.hostname !== "127.0.0.1") throw new Error("cache fixture must stay on loopback");
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open("pi-air"); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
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
  return event.session_id;
}
