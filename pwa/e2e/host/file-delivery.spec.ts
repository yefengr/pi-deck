import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "playwright/test";
import {
  composer, desktopNavigation, observeWire, pairPage, prepareContext, resourceFrame, selectSession,
  sendMessage, sessionRows, startWorld, stopFixtureSlot, submitFirstMessage,
} from "./fixture";

test("同轮真实发布、原件下载、续聊和停止后的历史回查", async ({ browser }) => {
  const originals = new Map([
    ["布局.png", readFileSync("public/app-icon-192.png")],
    ["指南.md", Buffer.from("# 验收指南\n\n原版文档\n")],
    ["材料.docx", Buffer.from("PK\x03\x04\x00Word fixture")],
    ["fixture-hold.zip", Buffer.from("PK\x03\x04\x00zip fixture")],
  ]);
  // 最后一件的工具结果包含 fixture-hold，假模型停在最终正文之前，交付与读取均走真实 SDK 和 Daemon。
  const calls = ["不存在.txt", ...originals.keys()];
  let followUp = false;
  let description = "";
  const world = await startWorld({
    modelToolCall: (body, count) => {
      const tools = (body as { tools?: { function: { name: string; description: string } }[] }).tools;
      description = tools?.find(tool => tool.function.name === "publish_file")?.function.description ?? "";
      const path = calls[count - 1];
      return path ? { name: "publish_file", args: { path } } : undefined;
    },
    modelReply: () => followUp ? "下一轮回复" : "整理完毕，另见[源码](source.ts)和[参考图](reference.png)。",
  });
  const context = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
  try {
    for (const [name, bytes] of originals) writeFileSync(join(world.project, name), bytes);
    writeFileSync(join(world.project, "source.ts"), "export const answer = 42;");
    writeFileSync(join(world.project, "reference.png"), originals.get("布局.png")!);
    await world.cli("project", "add", world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    const requests = (type: string) => wire.sent.map(resourceFrame).filter(frame => frame?.type === type);
    await pairPage(page, world, wire);
    await submitFirstMessage(page, "把图片、文档和压缩包发给我");
    const cards = page.locator(".pwa-published-file");
    const names = cards.locator(".pwa-published-name");
    const reader = page.locator(".pwa-file-reader");
    await expect.poll(() => typeof world.inputs[calls.length]?.release).toBe("function");
    expect(description).toContain("proactively call publish_file once per file");
    await expect(names).toHaveText([...originals.keys()]);
    await expect(page.locator(".pwa-turn-meta")).toHaveCount(0);
    const picture = cards.first();
    await expect(picture.getByRole("img")).toBeVisible();
    const pictureName = picture.locator("button.pwa-published-row");
    await pictureName.click();
    await expect(reader.getByRole("img", { name: "布局.png", exact: true })).toBeVisible();
    await reader.getByRole("button", { name: "关闭文件阅读器" }).click();
    await expect(reader).toHaveCount(0);
    await expect(pictureName).toBeFocused();
    expect(requests("file_open")).toHaveLength(1);
    const report = cards.nth(1);
    await report.getByRole("button", { name: "预览 指南.md" }).click();
    await expect(reader).toContainText("原版文档");
    await reader.getByRole("button", { name: "关闭文件阅读器" }).click();
    await expect(reader).toHaveCount(0);
    writeFileSync(join(world.project, "指南.md"), "已更新");
    await report.locator("button.pwa-published-row").focus();
    world.inputs[calls.length].release();
    const layout = () => page.locator(".pwa-message-list > :is(.pwa-message.assistant, .pwa-published-file, .pwa-turn-meta)")
      .evaluateAll(rows => rows.map(row => row.querySelector(".pwa-published-name")?.textContent ?? (row.matches(".pwa-turn-meta") ? "time" : "text")));
    const first = ["text", ...originals.keys(), "time"];
    await expect.poll(layout).toEqual(first);
    await expect(report.locator("button.pwa-published-row")).toBeFocused();
    await expect(page.locator(".pwa-file-reference")).toHaveCount(2);
    expect(requests("file_reference_open")).toHaveLength(0);
    expect(requests("file_open")).toHaveLength(2);
    const downloadAll = async (cached: boolean) => {
      for (const [index, [name, bytes]] of [...originals].entries()) {
        const card = cards.nth(index);
        if (index >= 2) await expect(card.getByRole("button")).toHaveCount(cached ? 0 : 1);
        const [download] = await Promise.all([page.waitForEvent("download"), card.locator('a[download], button[aria-label="下载"]').click()]);
        expect(download.suggestedFilename()).toBe(name);
        expect(readFileSync(await download.path())).toEqual(bytes);
        await expect(reader).toHaveCount(0);
      }
      expect(requests("file_open")).toHaveLength(4);
    };
    await page.setViewportSize({ width: 390, height: 844 });
    await downloadAll(false);
    await page.setViewportSize({ width: 1440, height: 900 });
    const background = () => report.evaluate(card => getComputedStyle(card).backgroundColor);
    const light = await background();
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-mantine-color-scheme", "dark");
    await expect.poll(background).not.toBe(light);
    await downloadAll(true);
    followUp = true;
    await composer(page).fill("继续");
    await sendMessage(page).click();
    const both = [...first, "text", "time"];
    await expect.poll(layout).toEqual(both);
    const [slot] = await world.cli("ps");
    await stopFixtureSlot(world, slot);
    await page.reload();
    await selectSession(sessionRows(desktopNavigation(page), "stopped").first());
    await expect.poll(layout).toEqual(both);
    await expect(names).toHaveText([...originals.keys()]);
    expect(requests("file_reference_open")).toHaveLength(0);
    expect((await world.cli("ps"))[0].state).toBe("stopped");
  } finally { await context.close(); await world.cleanup(); }
});
