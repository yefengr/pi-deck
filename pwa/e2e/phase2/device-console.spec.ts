import { test, expect } from "playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { inner, observeWire, openConsole, pairPage, prepareContext, seedReadOnlyHistory, startWorld } from "./fixture";

test("真实生产 PWA：零 Worker 配对、启动丢回包只查询、最小会话、双标签、停止恢复、撤销", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  try {
    const project = await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
    const wire = await observeWire(page, world, true);
    await pairPage(page, world, wire);
    expect((await world.cli("ps"))).toHaveLength(0);
    expect(wire.sent.filter((frame) => inner(frame)?.type === "session_hello")).toHaveLength(0);
    await expect(page.getByRole("button", { name: `启动 ${project.name}`, exact: true })).toBeEnabled();
    await page.getByRole("button", { name: `启动 ${project.name}`, exact: true }).dblclick();
    await expect.poll(async () => (await world.cli("status")).active_workers).toBe(1);
    await expect.poll(() => wire.sent.filter((frame) => inner(frame)?.type === "get_operation_result").length).toBeGreaterThan(0);
    expect(wire.sent.filter((frame) => inner(frame)?.type === "start_slot")).toHaveLength(1);
    await expect(page.locator('.pwa-console-row[data-state="ready"]')).toHaveCount(1);
    const first = (await world.cli("ps"))[0];
    await page.getByRole("button", { name: /进入.*的会话/ }).click();
    await expect.poll(() => wire.received.some((frame) => inner(frame)?.type === "session_ready")).toBe(true);
    const composer = page.getByPlaceholder("向 Pi 发送消息…");
    await expect(composer).toBeEnabled(); await composer.fill("阶段2真实本机消息");
    await page.locator(".pwa-composer-send").click();
    await expect.poll(() => world.inputs.length).toBe(1);
    await expect.poll(() => wire.received.some((frame) => inner(frame)?.type === "user_message_status" && inner(frame)?.status === "unknown_delivery")).toBe(true);
    expect(world.inputs[0].text).toContain("阶段2真实本机消息");

    // 由页面真实表单发送，Host验证并持久化模型，非直接注入协议请求。
    await page.getByLabel("Provider", { exact: true }).fill("fixture");
    await page.getByLabel("Model ID", { exact: true }).fill("synthetic-2");
    await page.getByRole("button", { name: "设置模型", exact: true }).click();
    await expect.poll(() => JSON.parse(readFileSync(join(world.agentDir, "settings.json"), "utf8")).defaultModel).toBe("synthetic-2");
    await page.getByRole("button", { name: "检查连接", exact: true }).click();
    await expect.poll(() => wire.received.some((frame) => inner(frame)?.type === "pong")).toBe(true);
    const allowedSessionRequests = new Set(["session_hello", "user_message", "model_set", "ping"]);
    expect(wire.sent.filter((frame) => frame.purpose === "session").every((frame) => allowedSessionRequests.has(String(inner(frame)?.type)))).toBe(true);
    await openConsole(page);
    const byeCount = wire.sent.filter((frame) => inner(frame)?.type === "session_hello").length;

    const second = await context.newPage(); const secondWire = await observeWire(second, world);
    await second.goto(`${world.baseURL}/app`);
    await expect(second.locator(".pwa-console-title")).toHaveText("phase2-browser-host");
    await Promise.all([page.getByRole("button", { name: "刷新", exact: true }).click(), second.getByRole("button", { name: "刷新", exact: true }).click()]);
    await expect(page.locator('.pwa-console-row[data-state="ready"]')).toHaveCount(1);
    await expect(second.locator('.pwa-console-row[data-state="ready"]')).toHaveCount(1);
    const channels = (frames: typeof wire.sent) => new Set(frames.map(inner).filter((value) => value?.type === "list_projects").map((value) => value!.channel_id));
    const a = channels(wire.sent); const b = channels(secondWire.sent);
    expect([...a].some((channel) => b.has(channel))).toBe(false);
    expect(wire.sent.filter((frame) => inner(frame)?.type === "session_hello")).toHaveLength(byeCount);

    await page.getByRole("button", { name: new RegExp(`停止 .*${first.slot_id.slice(0, 8)}`) }).click();
    await expect.poll(async () => (await world.cli("status")).active_workers).toBe(0);
    await expect(page.locator('.pwa-console-row[data-state="stopped"]')).toHaveCount(1);
    await page.getByRole("button", { name: new RegExp(`恢复 .*${first.slot_id.slice(0, 8)}`) }).click();
    await expect.poll(async () => (await world.cli("status")).active_workers).toBe(1);
    const resumed = (await world.cli("ps"))[0];
    expect(resumed.slot_id).toBe(first.slot_id); expect(resumed.session_id).toBe(first.session_id);
    expect(resumed.runtime_instance_id).not.toBe(first.runtime_instance_id);
    expect(wire.sent.filter((frame) => inner(frame)?.type === "resume_slot")).toHaveLength(1);
    await expect(page.locator('.pwa-console-row[data-state="ready"]')).toHaveCount(1);
    await expect(page.getByRole("heading", { name: "待确认请求", exact: true })).toHaveCount(0);

    const owners = await world.cli("owners"); await world.cli("revoke", owners[0].short_id);
    await expect.poll(() => wire.received.some((frame) => frame.type === "device_offline")).toBe(true);
    await expect(page.locator(".pwa-console-status")).toHaveText("设备控制离线");
    await expect(second.locator(".pwa-console-status")).toHaveText("设备控制离线");
    const counts = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open("pi-deck"); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      const count = (store: string) => new Promise<number>((resolve) => { const request = db.transaction(store).objectStore(store).count(); request.onsuccess = () => resolve(request.result); });
      const result = { devices: await count("devices"), slots: await count("slots") }; db.close(); return result;
    });
    expect(counts.devices).toBe(1); expect(counts.slots).toBeGreaterThan(0); expect(errors).toEqual([]);
    await page.screenshot({ path: "test-results/phase2/desktop.png", fullPage: true });
    const helloBeforeHistory = wire.sent.filter((frame) => inner(frame)?.type === "session_hello").length;
    await seedReadOnlyHistory(page, world.device, first.slot_id);
    await page.reload();
    await page.locator(".pwa-desktop-navigation").getByRole("button", { name: /本地只读回归样本/ }).click();
    await expect(page.locator(".pwa-message-list").getByText("本地只读回归样本", { exact: true })).toBeVisible();
    await expect(page.getByPlaceholder("无法发送消息")).toBeDisabled();
    expect(wire.sent.filter((frame) => inner(frame)?.type === "session_hello")).toHaveLength(helloBeforeHistory);
    expect(wire.sent.filter((frame) => inner(frame)?.type === "resume_slot")).toHaveLength(1);
    await page.screenshot({ path: "test-results/phase2/history.png", fullPage: true });
  } finally { await context.close(); await world.cleanup(); }
});

test("项目和槽位分页、unknown 禁止恢复、移动 Drawer 与配对焦点/Escape", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
  try {
    for (let index = 0; index < 33; index += 1) {
      const directory = join(world.scratch, `project-${index.toString().padStart(2, "0")}`); mkdirSync(directory);
      await world.cli("project", "add", directory);
    }
    const statePath = join(world.root, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.slots = Array.from({ length: 33 }, () => ({ slot_id: randomUUID(), project_id: state.projects[0].project_id, session_id: randomUUID(), state: "unknown" }));
    writeFileSync(statePath, JSON.stringify(state));
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage(); const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await expect(page.locator("#pwa-console-projects-heading + ul > li")).toHaveCount(32);
    await page.getByRole("button", { name: "加载更多项目" }).click();
    await expect(page.locator("#pwa-console-projects-heading + ul > li")).toHaveCount(33);
    await expect(page.locator('.pwa-console-row[data-state="unknown"]')).toHaveCount(32);
    await page.getByRole("button", { name: "加载更多实例" }).click();
    await expect(page.locator('.pwa-console-row[data-state="unknown"]')).toHaveCount(33);
    expect(await page.getByRole("button", { name: /^恢复 / }).count()).toBe(0);
    expect(wire.sent.filter((frame) => inner(frame)?.type === "resume_slot")).toHaveLength(0);
    await expect(page.locator('.pwa-console-row[data-state="unknown"]').first()).toContainText("禁止恢复");
    const before = await page.evaluate(() => document.body.style.overflow);
    await page.locator(".pwa-session-trigger").focus(); await page.locator(".pwa-session-trigger").click();
    await expect(page.locator(".pwa-session-sheet")).toBeVisible();
    await expect(page.locator(".pwa-session-sheet .pwa-console-entry")).toBeVisible();
    await page.keyboard.press("Escape"); await expect(page.locator(".pwa-session-sheet")).not.toBeVisible();
    await expect(page.locator(".pwa-session-trigger")).toBeFocused();
    await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe(before);
    const consoleView = page.locator(".pwa-console");
    expect(await consoleView.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    await page.locator('.pwa-console-row[data-state="unknown"]').last().scrollIntoViewIfNeeded();
    await expect(page.locator('.pwa-console-row[data-state="unknown"]').last()).toBeInViewport();
    await consoleView.evaluate((node) => { node.scrollTop = 0; });
    await page.screenshot({ path: "test-results/phase2/mobile.png", fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await context.close(); await world.cleanup(); }
});
