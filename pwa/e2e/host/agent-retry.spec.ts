import { expect, test } from "playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { composer, inner, observeWire, pairPage, prepareContext, reply, sendMessage, startLiveSession, startWorld } from "./fixture";

const RETRY_MESSAGE = "fixture-retry-twice 浏览器重试样本";
const QUEUED_MESSAGE = "取消后保留的排队消息";
const RETRY_DELAY_MS = 20_000;

test("真实 Host：手机抽屉挡住最终失败时保持蓝点，退出后无需点详情即可已读", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: "block", reducedMotion: "no-preference" });
  try {
    const settings = join(world.agentDir, "settings.json");
    writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")),
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 3000, provider: { maxRetries: 0 } },
    }));
    await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await startLiveSession(page, wire);
    await composer(page).fill(RETRY_MESSAGE);
    await sendMessage(page).click();
    await expect(page.getByRole("button", { name: "取消重试" })).toBeEnabled();
    const open = page.getByRole("button", { name: "打开导航" });
    const drawer = page.getByRole("dialog", { name: /Pi Deck.*工作区/ });
    const dot = drawer.getByRole("img", { name: "运行已结束，尚未查看", exact: true });
    await open.click();
    await expect(drawer.getByTestId("chat-session-row")).toBeVisible();
    await expect(dot).toHaveCount(0);
    const failures = page.locator(".pwa-message.provider_error button");
    await expect(failures).toHaveCount(2);
    await expect(dot).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).not.toBeAttached();
    await expect(failures.last()).toBeInViewport();
    await open.click();
    await expect(drawer.getByTestId("chat-session-row")).toBeVisible();
    await expect(dot).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(drawer).not.toBeAttached();
    await failures.last().click();
    const details = page.locator(".pwa-summary-error-text");
    await expect(details).toContainText("429: rate_limit_exceeded");
    await expect(details).toContainText("模型：synthetic-1");
    await expect(details).toContainText("重试次数：1");
    await expect(details).not.toContainText("Synthetic rate limit");
  } finally {
    await context.close();
    await world.cleanup();
  }
});

test("真实 Host：Relay 重连恢复正在等待的重试，取消后保留队列", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  try {
    const settingsPath = join(world.agentDir, "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    writeFileSync(settingsPath, JSON.stringify({ ...settings,
      retry: { enabled: true, maxRetries: 2, baseDelayMs: RETRY_DELAY_MS, provider: { maxRetries: 0 } },
    }));
    await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await startLiveSession(page, wire);
    const input = page.getByPlaceholder("向 Pi 发送消息…");
    const send = page.getByRole("button", { name: "发送消息", exact: true });
    const cancel = page.getByRole("button", { name: "取消重试", exact: true });
    const hint = page.locator(".pwa-composer-hint");
    const snapshots = () => wire.received.map(inner).filter((frame) => frame?.type === "retry_state");

    await expect.poll(() => snapshots().some((frame) => frame?.status === "idle")).toBe(true);
    await input.fill(RETRY_MESSAGE); await send.click();
    await expect(hint).toContainText("第 1/2 次自动重试");
    await expect(cancel).toBeEnabled();
    const original = snapshots().findLast((frame) => frame?.status === "waiting");
    expect(original?.retry_id).toBeTruthy();
    expect(original?.can_cancel).toBe(true);

    wire.disconnect();
    await expect(cancel).toHaveCount(0);
    await expect(cancel).toBeEnabled();
    const restored = snapshots().findLast((frame) => frame?.status === "waiting");
    expect(restored?.subscription_id).not.toBe(original?.subscription_id);
    expect(restored?.retry_id).toBe(original?.retry_id);
    expect(Number(restored?.remaining_ms)).toBeLessThan(Number(original?.remaining_ms));

    await input.fill(QUEUED_MESSAGE); await send.click();
    await expect(page.getByTestId("queued-messages-toggle")).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByRole("region", { name: "排队的消息" }).getByText(QUEUED_MESSAGE)).toBeVisible();
    await cancel.click();
    await expect.poll(() => wire.received.map(inner).some((frame) => frame?.type === "retry_cancel_result" && frame.result === "accepted" && frame.retry_id === original?.retry_id)).toBe(true);
    await expect(cancel).toHaveCount(0);
    await expect(reply(page)).toHaveCount(2);
    expect(world.inputs.filter((input) => input.text.includes(RETRY_MESSAGE))).toHaveLength(1);
    expect(world.inputs.filter((input) => input.text.includes(QUEUED_MESSAGE))).toHaveLength(1);
  } finally {
    await context.close();
    await world.cleanup();
  }
});
