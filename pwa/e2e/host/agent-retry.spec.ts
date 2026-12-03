import { expect, test } from "playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inner, observeWire, pairPage, prepareContext, startWorld } from "./fixture";

const RETRY_MESSAGE = "fixture-retry-twice 浏览器重试样本";
const QUEUED_MESSAGE = "取消后保留的排队消息";
const RETRY_DELAY_MS = 20_000;

test("真实 Host：Relay 重连恢复正在等待的重试，取消后保留队列", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  try {
    const settingsPath = join(world.agentDir, "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    writeFileSync(settingsPath, JSON.stringify({ ...settings,
      retry: { enabled: true, maxRetries: 2, baseDelayMs: RETRY_DELAY_MS, provider: { maxRetries: 0 } },
    }));
    const project = await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await page.getByRole("button", { name: `启动 ${project.name}`, exact: true }).click();
    await expect(page.locator('.pwa-console-row[data-state="ready"]')).toHaveCount(1);
    await page.getByRole("button", { name: /进入.*的会话/ }).click();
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
    await expect(page.locator(".pwa-queued-messages").getByText(QUEUED_MESSAGE)).toBeVisible();
    await cancel.click();
    await expect.poll(() => wire.received.map(inner).some((frame) => frame?.type === "retry_cancel_result" && frame.result === "accepted" && frame.retry_id === original?.retry_id)).toBe(true);
    await expect(cancel).toHaveCount(0);
    await expect(page.locator(".pwa-message-list").getByText("local fixture", { exact: true })).toBeVisible();
    expect(world.inputs.filter((input) => input.text.includes(RETRY_MESSAGE))).toHaveLength(1);
    expect(world.inputs.filter((input) => input.text.includes(QUEUED_MESSAGE))).toHaveLength(1);
  } finally {
    await context.close();
    await world.cleanup();
  }
});
