import { expect, test } from "playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { inner, observeWire, pairPage, prepareContext, startWorld } from "./fixture";

const COMMAND = "/deck-extension-fixture";
const EXTENSION_INPUT = "Synthetic user input from the extension";

test("真实 Host：扩展命令可发现、忙时只排队、不伪造原生用户消息", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    writeFileSync(join(world.agentDir, "extensions", "a12-browser.ts"), `export default (pi) => {
      pi.registerCommand(${JSON.stringify(COMMAND.slice(1))}, { description: 'Isolated fixture', handler: async () => {
        pi.sendUserMessage(${JSON.stringify(EXTENSION_INPUT)});
      } });
    };`);
    const project = await world.cli("project", "add", world.project);
    await world.host();
    await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await page.getByRole("button", { name: `启动 ${project.name}`, exact: true }).click();
    await expect(page.locator('.pwa-console-row[data-state="ready"]')).toHaveCount(1);
    await page.getByRole("button", { name: /进入.*的会话/ }).click();
    const input = page.getByPlaceholder("向 Pi 发送消息…");
    const send = page.getByRole("button", { name: "发送消息", exact: true });
    await input.fill("fixture-hold 第一条消息");
    await send.click();
    await expect.poll(() => typeof world.inputs[0]?.release).toBe("function");

    await input.pressSequentially("/deck-ext");
    await page.getByRole("menuitem", { name: COMMAND, exact: true }).click();
    await expect(input).toHaveValue(`${COMMAND} `);
    expect(world.inputs).toHaveLength(1);
    await send.click();
    const queue = page.locator(".pwa-queued-messages");
    await expect(queue.getByText(COMMAND, { exact: true })).toBeVisible();
    await expect(queue.getByRole("button", { name: /撤回编辑/ })).toBeEnabled();
    await expect(queue.getByRole("button", { name: /插入到会话/ })).toHaveCount(0);
    expect(world.inputs).toHaveLength(1);

    world.inputs[0].release();
    const request = wire.sent.map(inner).find((frame) => frame?.type === "user_message" && frame.text === COMMAND);
    expect(request).toBeDefined();
    await expect.poll(() => wire.received.map(inner).some((frame) => frame?.type === "user_message_status" &&
      frame.in_reply_to === request?.id && frame.status === "handled")).toBe(true);
    const timeline = page.locator(".pwa-message-list");
    await expect(timeline.getByText(EXTENSION_INPUT, { exact: true })).toBeVisible();
    await expect(timeline.getByText(COMMAND, { exact: true })).toHaveCount(0);
    expect(world.inputs).toHaveLength(2);
    expect(world.inputs[1].text).toContain(EXTENSION_INPUT);
  } finally {
    await context.close();
    await world.cleanup();
  }
});
