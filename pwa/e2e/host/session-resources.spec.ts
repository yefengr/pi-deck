import { expect, test } from "playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inner, observeWire, pairPage, prepareContext, resourceFrame, startEmptyLiveSession, startWorld } from "./fixture";

test("真实 PWA 上传并下载原件；扩展弹窗取消后会话仍可发送", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
  try {
    writeFileSync(join(world.agentDir, "extensions", "browser-fixture.ts"), `export default (pi) => {
      pi.registerCommand('fixture-dialog', { description: 'Isolated fixture', handler: async (_args, ctx) => {
        const selected = await ctx.ui.select('Synthetic choice', ['Only choice']);
        if (selected !== undefined) throw new Error('Expected no selection');
      } });
    };`);
    await world.cli("project", "add", world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    const inputBaseline = await startEmptyLiveSession(page, world, wire);
    const composer = page.getByPlaceholder("向 Pi 发送消息…");
    const send = page.getByRole("button", { name: "发送消息", exact: true });
    await expect(composer).toBeEnabled();
    await composer.fill("/fixture-dialog");
    await send.click();
    await expect(page.getByText("Pi Deck 暂不支持此扩展弹窗，已安全取消。", { exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(world.inputs).toHaveLength(inputBaseline);

    const name = "deck-attachment-fixture.txt";
    const content = Buffer.from("附件原件字节\nDeck synthetic file\n");
    await expect.poll(() => wire.received.some((frame) => inner(frame)?.type === "attachment_capabilities")).toBe(true);
    await page.getByRole("button", { name: "Pi 命令", exact: true }).click();
    const commands = page.getByRole("region", { name: "Pi 命令", exact: true });
    await expect(commands).toBeVisible();
    const add = page.getByRole("button", { name: "添加附件", exact: true });
    await expect(add).not.toHaveAttribute("aria-expanded");
    await expect(add).not.toHaveAttribute("aria-controls");
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), add.click()]);
    await expect(commands).toHaveCount(0);
    await expect(page.getByRole("button", { name: "使用相机", exact: true })).toHaveCount(0);
    expect(chooser.isMultiple()).toBe(true);
    await chooser.setFiles({ name, mimeType: "text/plain", buffer: content });
    await composer.fill("带附件的正式消息");
    await send.click();
    const card = page.locator(".pwa-message-list button.pwa-attachment-card").filter({ hasText: name });
    await expect(card).toBeVisible();
    await expect(page.locator(".pwa-message-list").getByText("local fixture", { exact: true })).toBeVisible();
    await card.click();
    const reader = page.getByRole("region", { name, exact: true });
    await expect(reader).toContainText("Deck synthetic file");
    const save = reader.locator(`a[download="${name}"]`);
    await expect(save).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent("download"), save.click()]);
    expect(download.suggestedFilename()).toBe(name);
    expect(readFileSync(await download.path())).toEqual(content);
    expect(wire.sent.map(frame => resourceFrame(frame) ?? inner(frame)).filter(frame => frame?.type === "file_attachment_open" || frame?.type === "file_read")).toHaveLength(0);
    await save.press("Escape");
    await expect(reader).toHaveCount(0);
    expect(world.inputs).toHaveLength(inputBaseline + 1);
    expect(world.inputs[inputBaseline].text).toContain("带附件的正式消息");

    await page.setViewportSize({ width: 390, height: 844 });
    const [mobileChooser] = await Promise.all([page.waitForEvent("filechooser"), add.click()]);
    expect(mobileChooser.isMultiple()).toBe(true);
    expect(await mobileChooser.element().getAttribute("capture")).toBeNull();
    await mobileChooser.setFiles([]);
    await expect(page.getByRole("region", { name: "添加附件", exact: true })).toHaveCount(0);
  } finally { await context.close(); await world.cleanup(); }
});
