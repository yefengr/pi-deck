import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "playwright/test";
import type { CompletionPage, CompletionRecord, SlotSummary } from "@pi-air/protocol/control";
import { parseTimelineEventV2 } from "@pi-air/protocol/session";
import { desktopNavigation, firstMessageInput, inner, observeWire, pairPage, prepareContext, reply,
  selectSession, sessionRows, startWorld, submitFirstMessage, type Wire } from "./fixture";

const DESKTOP = { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" as const };
const PROMPT = "fixture-hold 跨端完成提醒";
type ObservedWire = Awaited<ReturnType<typeof observeWire>>;
const frames = (wire: Wire[], type: string) => wire.map(inner).filter(frame => frame?.type === type);

function acknowledged(wire: ObservedWire, type: string, fields: Record<string, unknown>, after = 0) {
  const ids = new Set(frames(wire.sent.slice(after), type).filter(frame =>
    Object.entries(fields).every(([key, value]) => frame?.[key] === value)).map(frame => frame?.request_id));
  return frames(wire.received, `${type}_result`).find(frame => frame?.status === "ok" && ids.has(frame.in_reply_to));
}

function completionRecords(wire: ObservedWire) {
  return frames(wire.received, "completion_list_result").flatMap(frame => frame?.status === "ok"
    ? (frame.result as CompletionPage).items : []);
}

async function setPageHidden(page: Page, hidden: boolean) {
  // 无头 Chromium 切页未必报告 hidden；只模拟浏览器可见性输入，不替换活动协议或阅读判定。
  await page.evaluate(value => {
    if (value) {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    } else {
      Reflect.deleteProperty(document, "hidden");
      Reflect.deleteProperty(document, "visibilityState");
    }
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

async function guardSystemNotifications(page: Page) {
  const calls: string[] = [];
  await page.exposeFunction("recordNotificationAttempt", (method: string) => { calls.push(method); });
  await page.addInitScript(() => {
    const record = (window as typeof window & { recordNotificationAttempt(method: string): Promise<void> }).recordNotificationAttempt;
    const forbidden = (method: string) => () => {
      void record(method);
      throw new Error(`Unexpected system notification API: ${method}`);
    };
    Object.defineProperty(Notification, "requestPermission", { value: forbidden("Notification.requestPermission") });
    window.Notification = new Proxy(Notification, { construct: forbidden("new Notification") });
    Object.defineProperty(PushManager.prototype, "subscribe", { value: forbidden("PushManager.subscribe") });
    Object.defineProperty(ServiceWorkerRegistration.prototype, "showNotification", { value: forbidden("showNotification") });
  });
  return calls;
}

test("真实 Host：系统通知默认关闭仍上报活跃，后台完成可由另一端阅读并消除两端蓝点", async ({ browser }) => {
  const world = await startWorld();
  const contexts = await Promise.all([browser.newContext(DESKTOP), browser.newContext(DESKTOP)]);
  try {
    await world.cli("project", "add", world.project);
    await world.host();
    await world.online();
    const [writer, reader] = await test.step("独立配对，默认关闭系统通知但 Host 接收活跃上报", async () => {
      const tabs = [];
      for (const context of contexts) {
        await prepareContext(context, world);
        const page = await context.newPage();
        const calls = await guardSystemNotifications(page);
        const wire = await observeWire(page, world);
        await page.bringToFront();
        await pairPage(page, world, wire);
        await desktopNavigation(page).getByRole("button", { name: "打开设置", exact: true }).click();
        const enabled = page.getByRole("region", { name: "通知", exact: true }).getByRole("switch", { name: /^接收系统通知/ });
        await expect(enabled).toBeVisible();
        await expect(enabled).toBeEnabled();
        await expect(enabled).not.toBeChecked();
        await expect.poll(() => acknowledged(wire, "page_activity", { active: true })?.result)
          .toMatchObject({ pairing_id: expect.any(String) });
        await page.getByRole("button", { name: "返回工作区", exact: true }).click();
        await expect(firstMessageInput(page)).toBeEditable();
        const row = sessionRows(desktopNavigation(page), "online");
        const dot = row.getByRole("img", { name: "运行已结束，尚未查看", exact: true });
        tabs.push({ page, wire, calls, row, dot });
      }
      return tabs;
    });

    await test.step("Relay 重连后立即重建活跃租约，不等待 15 秒心跳", async () => {
      const start = reader.wire.sent.length;
      const before = frames(reader.wire.sent, "page_activity").at(-1)?.channel_id;
      reader.wire.disconnect();
      await expect.poll(() => acknowledged(reader.wire, "page_activity", { active: true }, start)?.status, { timeout: 10_000 }).toBe("ok");
      expect(frames(reader.wire.sent.slice(start), "page_activity").at(-1)?.channel_id).not.toBe(before);
    });

    const target = await test.step("等待两个页面释放活跃租约，再由真实 Worker 结算并同步蓝点", async () => {
      const readerOffset = reader.wire.sent.length;
      await setPageHidden(reader.page, true);
      await expect.poll(() => acknowledged(reader.wire, "page_activity", { active: false }, readerOffset)?.status).toBe("ok");
      await writer.page.bringToFront();
      await submitFirstMessage(writer.page, PROMPT);
      await expect.poll(() => typeof world.inputs[0]?.release).toBe("function");
      await expect(writer.row).toHaveCount(1);
      await expect(reader.row).toHaveCount(1);
      await expect(writer.dot).toHaveCount(0);
      await expect(reader.dot).toHaveCount(0);
      const [slot]: SlotSummary[] = await world.cli("ps");
      const writerOffset = writer.wire.sent.length;
      await setPageHidden(writer.page, true);
      await expect.poll(() => acknowledged(writer.wire, "page_activity", { active: false }, writerOffset)?.status).toBe("ok");
      world.inputs[0].release();
      const runEnd = () => frames(writer.wire.received, "timeline_event").map(frame => parseTimelineEventV2(frame?.event))
        .find(event => event.kind === "run_end" && event.session_id === slot.session_id);
      await expect.poll(runEnd).toMatchObject({ kind: "run_end", status: "complete" });
      const end = runEnd()!;
      const identity = { slot_id: slot.slot_id, session_id: slot.session_id, result_id: end.event_id };
      for (const { dot, wire } of [writer, reader]) {
        await expect(dot).toBeVisible();
        await expect.poll(() => completionRecords(wire)).toContainEqual(expect.objectContaining({ ...identity, unread: true, kind: "run", empty: false }));
        expect(frames(wire.sent, "completion_read")).toHaveLength(0);
      }
      const record = completionRecords(reader.wire).find(item => item.result_id === end.event_id)!;
      return { ...identity, revision: record.revision } satisfies Pick<CompletionRecord, "slot_id" | "session_id" | "result_id" | "revision">;
    });

    await test.step("后台打开不消点；阅读端前台看到真实回复后同步已读", async () => {
      await reader.page.bringToFront();
      await selectSession(reader.row);
      // 隐藏期间时间线缓冲正文，只核对会话已选中；恢复前台后才核对正文是否可读。
      await expect(reader.page.getByRole("main").getByRole("heading", { name: PROMPT, exact: true })).toBeVisible();
      await expect(reader.dot).toBeVisible();
      expect(frames(reader.wire.sent, "completion_read")).toHaveLength(0);
      await setPageHidden(reader.page, false);
      await expect(reply(reader.page)).toBeInViewport();
      const readItems = () => (acknowledged(reader.wire, "completion_read", target)?.result as CompletionPage | undefined)?.items;
      await expect.poll(readItems).toEqual([expect.objectContaining({ ...target, revision: expect.any(Number), unread: false })]);
      const [read] = readItems()!;
      expect(read.revision).toBeGreaterThan(target.revision);
      await expect.poll(() => completionRecords(writer.wire)).toContainEqual(read);
      for (const { row, dot } of [writer, reader]) {
        await expect(row).toBeVisible();
        await expect(dot).toHaveCount(0);
      }
      expect(frames(writer.wire.sent, "completion_read")).toHaveLength(0);
      expect(world.inputs).toHaveLength(1);
    });

    // 不配置推送端点；只断言关闭状态未请求权限、订阅或直接显示系统通知。
    for (const { calls, wire } of [writer, reader]) {
      expect(calls).toEqual([]);
      expect(frames(wire.sent, "notification_binding").filter(frame => (frame?.operation as { kind?: string })?.kind === "put")).toEqual([]);
    }
  } finally {
    await Promise.all(contexts.map(context => context.close()));
    await world.cleanup();
  }
});

test("真实 Host：大媒体组和文件清单不代替最终正文，清单退出后两端同步已读", async ({ browser }) => {
  const paths = [...Array.from({ length: 8 }, (_, i) => `图-${i}.png`), "fixture-hold.png"];
  const response = "请核对这批交付图片。";
  const world = await startWorld({
    modelToolCall: (_, count) => count <= paths.length ? { name: "publish_file", args: { path: paths[count - 1] } } : undefined,
    modelReply: () => response,
  });
  const contexts = await Promise.all([browser.newContext(DESKTOP), browser.newContext({ ...DESKTOP, viewport: { width: 1280, height: 520 } })]);
  try {
    const png = readFileSync("public/app-icon-192.png");
    for (const path of paths) writeFileSync(join(world.project, path), png);
    await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    const tabs = [];
    for (const context of contexts) {
      await prepareContext(context, world);
      const page = await context.newPage();
      const wire = await observeWire(page, world);
      await pairPage(page, world, wire);
      const row = sessionRows(desktopNavigation(page), "online");
      tabs.push({ page, row, wire, dot: row.getByRole("img", { name: "运行已结束，尚未查看", exact: true }) });
    }
    const [writer, reader] = tabs;
    await setPageHidden(reader.page, true);
    await expect.poll(() => acknowledged(reader.wire, "page_activity", { active: false })?.status).toBe("ok");
    await writer.page.bringToFront();
    await submitFirstMessage(writer.page, "分开交付九张图片");
    await expect.poll(() => typeof world.inputs[paths.length]?.release).toBe("function");
    await setPageHidden(writer.page, true);
    await expect.poll(() => acknowledged(writer.wire, "page_activity", { active: false })?.status).toBe("ok");
    world.inputs[paths.length].release();
    for (const tab of tabs) await expect(tab.dot).toBeVisible();
    await reader.page.bringToFront();
    await selectSession(reader.row);
    const group = reader.page.locator(".pwa-message-list > [data-media-members]");
    const answer = reader.page.locator(".pwa-message.assistant").filter({ hasText: response });
    await setPageHidden(reader.page, false);
    await expect(group.locator("[data-media-key]")).toHaveCount(paths.length);
    await expect(group).toBeInViewport();
    await expect(answer).toBeAttached();
    await expect(answer).not.toBeInViewport();
    await expect(reader.dot).toBeVisible();
    await group.getByRole("button", { name: "文件清单" }).click();
    const list = reader.page.getByRole("dialog", { name: "文件清单" });
    await expect(list).toBeVisible();
    await answer.evaluate(node => node.scrollIntoView({ block: "center" }));
    await expect(answer).toBeInViewport();
    await expect(reader.dot).toBeVisible();
    expect(frames(reader.wire.sent, "completion_read")).toHaveLength(0);
    await list.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(list).toHaveCount(0);
    await expect.poll(() => frames(reader.wire.sent, "completion_read").length).toBe(1);
    for (const tab of tabs) await expect(tab.dot).toHaveCount(0);
    expect(frames(writer.wire.sent, "completion_read")).toHaveLength(0);
  } finally {
    await Promise.all(contexts.map(context => context.close()));
    await world.cleanup();
  }
});

test("真实 Host 与专用 Worker：手势开启后登记，关闭后两侧撤销", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: DESKTOP.viewport, serviceWorkers: "allow" });
  try {
    // 只配对，不创建项目、会话或完成批次。替换浏览器推送服务，保留生产 SW、存储和 Control。
    writeFileSync(join(world.root, "notifications.json"), JSON.stringify({ subject: "https://push-fixture.example" }), { mode: 0o600 });
    await world.host();
    await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    const actions: string[] = [];
    await page.exposeFunction("recordPushAction", (action: string) => { actions.push(action); });
    await page.addInitScript(() => {
      const record = (window as typeof window & { recordPushAction(action: string): Promise<void> }).recordPushAction;
      let permission = "default";
      Object.defineProperties(Notification, {
        permission: { get: () => permission },
        requestPermission: { value: async () => {
          await record(navigator.userActivation.isActive ? "gesture" : "unexpected");
          return permission = "granted";
        } },
      });
      const subscriptions = new WeakMap<PushManager, object>();
      Object.defineProperties(PushManager.prototype, {
        getSubscription: { value: async function(this: PushManager) { return subscriptions.get(this) ?? null; } },
        subscribe: { value: async function(this: PushManager, options: PushSubscriptionOptionsInit) {
          await record("subscribe");
          const key = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
          const publicKey = await crypto.subtle.exportKey("raw", key.publicKey);
          const auth = crypto.getRandomValues(new Uint8Array(16));
          const sub = { options, endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
            getKey: (name: string) => name === "auth" ? auth.buffer : publicKey,
            unsubscribe: async () => { await record("unsubscribe"); return subscriptions.delete(this); } };
          subscriptions.set(this, sub);
          return sub;
        } },
      });
    });
    await pairPage(page, world, wire);
    await desktopNavigation(page).getByRole("button", { name: "打开设置", exact: true }).click();
    const section = page.getByRole("region", { name: "通知", exact: true });
    const toggle = section.getByRole("switch", { name: /^接收系统通知/ });
    const mutations = () => frames(wire.sent, "notification_binding").filter(frame =>
      (frame?.operation as { kind: string }).kind !== "get").map(frame => {
      const ack = frames(wire.received, "notification_binding_result").find(reply => reply?.in_reply_to === frame?.request_id);
      return [(frame?.operation as { kind: string }).kind, ack?.status];
    });
    await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).some(reg =>
      reg.scope.startsWith(`${location.origin}/app/_push/`) && reg.active?.scriptURL === `${location.origin}/air-push.js`))).toBe(true);
    expect(actions).toEqual([]);
    await section.evaluate(node => node.scrollIntoView({ block: "center", behavior: "instant" }));
    await toggle.click();
    await expect(section.getByText("已在 1 台电脑启用。")).toBeVisible();
    expect(mutations()).toEqual([["put", "ok"]]);
    await toggle.click();
    await expect.poll(mutations).toEqual([["put", "ok"], ["delete", "ok"]]);
    await expect.poll(() => actions).toEqual(["gesture", "subscribe", "unsubscribe"]);
    await expect(section.getByRole("switch")).not.toBeChecked();
  } finally {
    await context.close();
    await world.cleanup();
  }
});
