import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "playwright/test";
import { composer, inner, observeWire, pairPage, prepareContext, startWorld, submitFirstMessage } from "./fixture";

test("会话文件链接只在点击后取回原件，重开读取最新版本，窄屏支持灯箱和下载", async ({ browser }) => {
  let reply = "";
  let system = "";
  const world = await startWorld({ modelReply: ({ messages }) => {
    system = messages.filter(({ role }) => role === "system" || role === "developer").map(({ content }) => content).join("\n");
    return reply;
  } });
  const context = await browser.newContext({ acceptDownloads: true, hasTouch: true, serviceWorkers: "block" });
  try {
    const script = join(world.scratch, "fix.py");
    const report = join(world.project, "中文 报告.md");
    const binary = Buffer.alloc(70_123, 0);
    writeFileSync(script, "print('first version')");
    writeFileSync(report, "# 已验证的报告\n");
    writeFileSync(join(world.project, "packet.bin"), binary);
    copyFileSync("public/app-icon-192.png", join(world.project, "picture.png"));
    writeFileSync(join(world.agentDir, "APPEND_SYSTEM.md"), "W20 append fixture");
    writeFileSync(join(world.project, "AGENTS.md"), "W20 project fixture");
    reply = `🔎 [网页](https://example.com/Users/demo) · \`./inline.md\`\n\n[脚本](${script}) 与 [报告](<中文 报告.md>)\n\n[图片](picture.png) · [数据](packet.bin) · [失效](missing.txt)`;
    await world.cli("project", "add", world.project);
    const host = await world.host();
    await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    const opens = () => wire.sent.map(inner).filter(frame => frame?.type === "file_reference_open");
    await pairPage(page, world, wire);
    await submitFirstMessage(page, "给我文件链接");
    const links = page.locator("button.pwa-file-reference");
    await expect(links).toHaveCount(5);
    const checkPrompt = () => {
      expect(system).toContain("W20 append fixture");
      expect(system).toContain("W20 project fixture");
      expect(system.match(/在 Pi Deck 回复中提供可查看的文件时/g)).toHaveLength(1);
    };
    checkPrompt();
    expect(opens()).toHaveLength(0);
    await expect(page.getByRole("link", { name: "网页" })).toHaveAttribute("href", "https://example.com/Users/demo");
    await expect(page.locator(".pwa-published-file")).toHaveCount(0);
    const source = links.filter({ hasText: "脚本" });
    const reader = page.getByRole("dialog");
    const closeReader = async () => {
      await reader.getByRole("button", { name: "关闭文件阅读器", exact: true }).click();
      await expect(reader).toHaveCount(0);
    };
    await source.press("Enter");
    await expect(reader).toContainText("first version");
    expect(opens()).toHaveLength(1);
    expect(opens()[0]?.reference).toEqual({ event_id: expect.any(String), block_index: 0, offset: reply.indexOf("[脚本]") });
    expect(JSON.stringify(opens()[0])).not.toContain(script);
    await closeReader();
    await expect(source).toBeFocused();
    writeFileSync(script, "print('updated version')");
    await source.click();
    await expect(reader).toContainText("updated version");
    expect(opens()).toHaveLength(2);
    await closeReader();
    await page.setViewportSize({ width: 390, height: 844 });
    await links.filter({ hasText: "报告" }).tap();
    await expect(reader.getByRole("heading", { name: "已验证的报告" })).toBeVisible();
    await closeReader();
    await links.filter({ hasText: "图片" }).tap();
    await expect(reader.locator(".pwa-file-image-stage img")).toBeVisible();
    await closeReader();
    await links.filter({ hasText: "数据" }).tap();
    await page.getByRole("button", { name: "下载原件", exact: true }).tap();
    const [download] = await Promise.all([page.waitForEvent("download"), page.locator('a[download="packet.bin"]').tap()]);
    expect(readFileSync(await download.path())).toEqual(binary);
    await links.filter({ hasText: "失效" }).tap();
    await expect(page.locator(".pwa-message-list [role=alert]")).toContainText("电脑上的文件已不存在或无法读取");
    expect(context.pages()).toHaveLength(1);
    expect(world.inputs).toHaveLength(1);

    // 停机时历史仍可读但没有文件通道；恢复后从原分支提取同一引用，不依赖本轮的发布或索引。
    const count = opens().length;
    await host.stop();
    await expect.poll(() => wire.received.some(frame => frame.type === "device_offline")).toBe(true);
    await expect(links).toHaveCount(0);
    writeFileSync(script, "print('recovered version')");
    await world.host(); await world.online();
    await expect(source).toBeVisible();
    expect(opens()).toHaveLength(count);
    await source.tap();
    await expect(reader).toContainText("recovered version");
    expect(opens().at(-1)?.reference).toEqual(opens()[0]?.reference);
    await closeReader();
    system = "";
    reply = "恢复后继续";
    await composer(page).fill("检查提示词");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.locator(".pwa-message-list").getByText(reply, { exact: true })).toBeVisible();
    checkPrompt();
    expect(world.inputs).toHaveLength(2);
  } finally { await context.close(); await world.cleanup(); }
});
