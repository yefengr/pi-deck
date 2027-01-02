import { copyFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page } from "playwright/test";
import { composer, inner, observeWire, pairPage, prepareContext, resourceFrame, startWorld, submitFirstMessage, test } from "./fixture";

const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 960, height: 900 };
const PHONE = { width: 390, height: 844 };
const REPORT_TITLE = "已验证的报告";
const CURRENT_TEXT = "原版报告正文";
const UPDATED_TEXT = "新版报告正文";
const reportContent = (line: string) => `# ${REPORT_TITLE}\n\n${Array.from({ length: 80 }, (_, index) => `${line} ${index + 1}\n\n`).join("")}`;

function fileReader(page: Page, role: "region" | "dialog"): Locator {
  return page.locator(".pwa-file-reader").and(page.getByRole(role));
}

async function closeReader(reader: Locator): Promise<void> {
  await reader.getByRole("button", { name: "关闭文件阅读器", exact: true }).click();
  await expect(reader).toHaveCount(0);
}

async function verifyDesktopReread(page: Page, link: Locator, reportPath: string, wire: {
  opens: () => readonly unknown[];
  reads: () => number;
  holdNextOpen: () => Promise<() => void>;
}): Promise<void> {
  await page.setViewportSize(WIDE);
  const region = fileReader(page, "region");
  const dialog = fileReader(page, "dialog");
  const surface = page.locator(".pwa-file-reader");
  const body = surface.locator(".pwa-file-reader-scroll");
  const lock = page.locator("body");
  const draft = "边看报告边聊天";
  const openCount = wire.opens().length;
  const readCount = wire.reads();
  await link.click();
  await expect(region.getByRole("heading", { name: REPORT_TITLE, exact: true })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(lock).not.toHaveAttribute("data-scroll-locked");
  await composer(page).click();
  await composer(page).fill(draft);
  await page.keyboard.press("Escape");
  await expect(composer(page)).toBeFocused();
  await expect(region).toBeVisible();
  await expect(body).toContainText(CURRENT_TEXT);
  expect(wire.opens()).toHaveLength(openCount + 1);
  expect(wire.reads()).toBe(readCount + 1);

  const historyLength = await page.evaluate(() => history.length);
  const scrollTop = () => body.evaluate(node => node.scrollTop);
  const savedTop = await body.evaluate(node => { node.scrollTop = 320; return node.scrollTop; });
  expect(savedTop).toBe(320);
  const bodyNode = await body.elementHandle();
  // 布局切换移动正文而不换正文 DOM、重取文件或压入返回记录。
  for (const [viewport, shell, modal] of [[NARROW, dialog, true], [PHONE, dialog, true], [WIDE, region, false]] as const) {
    await page.setViewportSize(viewport);
    await expect(shell.getByRole("heading", { name: REPORT_TITLE, exact: true })).toBeVisible();
    if (modal) await expect(lock).toHaveAttribute("data-scroll-locked");
    else await expect(lock).not.toHaveAttribute("data-scroll-locked");
    expect(await shell.locator(".pwa-file-reader-scroll").evaluate((node, original) => node === original, bodyNode)).toBe(true);
    await expect.poll(scrollTop).toBe(savedTop);
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
  }
  await bodyNode.dispose();
  expect(wire.opens()).toHaveLength(openCount + 1);
  expect(wire.reads()).toBe(readCount + 1);

  const regionNode = await region.elementHandle();
  const revalidate = async (oldText: string) => {
    const next = wire.holdNextOpen();
    await link.click();
    await expect(region.getByRole("status")).toHaveText("正在获取…");
    await expect(region).not.toContainText(oldText);
    (await next)();
  };
  await revalidate(CURRENT_TEXT);
  await expect(region).toContainText(CURRENT_TEXT);
  await expect.poll(scrollTop).toBe(savedTop);
  expect(wire.opens()).toHaveLength(openCount + 2);
  expect(wire.reads()).toBe(readCount + 1);

  const changed = reportContent(UPDATED_TEXT);
  expect(Buffer.byteLength(changed)).toBe(readFileSync(reportPath).length);
  writeFileSync(reportPath, changed);
  await revalidate(CURRENT_TEXT);
  await expect(region).toContainText(UPDATED_TEXT);
  await expect.poll(scrollTop).toBe(0);
  expect(wire.opens()).toHaveLength(openCount + 3);
  expect(wire.reads()).toBe(readCount + 2);

  unlinkSync(reportPath);
  await link.click();
  await expect(region.getByRole("alert")).toContainText("电脑上的文件已不存在或无法读取");
  await expect(region).not.toContainText(UPDATED_TEXT);
  await expect(body).toHaveCount(0);
  expect(wire.opens()).toHaveLength(openCount + 4);
  expect(wire.reads()).toBe(readCount + 2);
  expect(await region.evaluate((node, original) => node === original, regionNode)).toBe(true);
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  await regionNode.dispose();
  await region.getByRole("button", { name: "关闭文件阅读器", exact: true }).press("Escape");
  await expect(region).toHaveCount(0);
  await expect(link).toBeFocused();
  await expect(composer(page)).toHaveValue(draft);
}

async function verifyDesktopImage(page: Page, link: Locator): Promise<void> {
  await link.click();
  const preview = fileReader(page, "region");
  const lightbox = fileReader(page, "dialog").and(page.locator("[data-image-reader]"));
  await expect(preview.locator(".pwa-file-image-stage img")).toBeVisible();
  await expect(lightbox).toHaveCount(0);
  await preview.getByRole("button", { name: "放大", exact: true }).click();
  await expect(preview.getByText("150%", { exact: true })).toBeVisible();
  const fullscreen = preview.getByRole("button", { name: "全屏查看图片", exact: true });
  await fullscreen.click();
  await expect(lightbox.locator(".pwa-file-image-stage img")).toBeVisible();
  await expect(page.locator("body")).toHaveAttribute("data-scroll-locked");
  await page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0);
  await expect(preview.getByText("150%", { exact: true })).toBeVisible();
  await expect(fullscreen).toBeFocused();
  await expect(page.locator("body")).not.toHaveAttribute("data-scroll-locked");
  await closeReader(preview);
}

test("会话文件链接只在点击后取回原件，重开读取最新版本，窄屏支持灯箱和下载", async ({ browser }, testInfo) => {
  let reply = "";
  let system = "";
  const world = await startWorld({ modelReply: ({ messages }) => {
    system = messages.filter(({ role }) => role === "system" || role === "developer").map(({ content }) => content).join("\n");
    return reply;
  } });
  // 展开的默认左栏占 280px，960px 桌面不足以分屏，保留原覆盖式场景。
  const context = await browser.newContext({ acceptDownloads: true, hasTouch: true, serviceWorkers: "block", viewport: NARROW,
    reducedMotion: "no-preference", recordVideo: process.env.W42_VIDEO ? { dir: testInfo.outputPath("motion"), size: WIDE } : undefined });
  try {
    const script = join(world.scratch, "fix.py");
    const report = join(world.project, "中文 报告.md");
    const binary = Buffer.alloc(70_123, 0);
    writeFileSync(script, "print('first version')");
    writeFileSync(report, reportContent(CURRENT_TEXT));
    writeFileSync(join(world.project, "packet.bin"), binary);
    copyFileSync("public/app-icon-192.png", join(world.project, "picture.png"));
    writeFileSync(join(world.agentDir, "APPEND_SYSTEM.md"), "W20 append fixture");
    writeFileSync(join(world.project, "AGENTS.md"), "W20 project fixture");
    reply = `🔎 [网页](https://example.com/Users/demo) · \`./inline.md\`\n\n[脚本](${script}) 与 [报告](<中文 报告.md>)\n\n[图片](picture.png) · [数据](packet.bin) · [失效](missing.txt)`;
    await world.cli("project", "add", world.project);
    const host = await world.host();
    await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    let heldOpen: ReturnType<typeof Promise.withResolvers<() => void>> | undefined;
    const holdNextOpen = () => {
      heldOpen = Promise.withResolvers<() => void>();
      return heldOpen.promise;
    };
    const firstOpened = holdNextOpen();
    const wire = await observeWire(page, world, { deliverFileOpened: deliver => {
      const held = heldOpen;
      heldOpen = undefined;
      if (held) held.resolve(deliver);
      else deliver();
    } });
    const requests = (type: string) => wire.sent.flatMap(route => {
      const request = inner(route);
      expect(request?.type).not.toBe(type);
      if (request?.type !== "session_resource") return [];
      const frame = resourceFrame(route);
      if (frame?.type !== type) return [];
      expect(route).toMatchObject({ purpose: "control", target: { kind: "control" } });
      return [frame];
    });
    const opens = () => requests("file_reference_open");
    const reads = () => wire.sent.filter(route => route.op === "read" && route.purpose === "control").length;
    await pairPage(page, world, wire);
    await submitFirstMessage(page, "给我文件链接");
    const links = page.locator("button.pwa-file-reference");
    await expect(links).toHaveCount(5);
    const checkPrompt = () => {
      expect(system).toContain("W20 append fixture");
      expect(system).toContain("W20 project fixture");
      expect(system.match(/Distinguish file delivery from references based on user intent/g)).toHaveLength(1);
      expect(system).toContain("proactively call publish_file once per file");
      expect(system).toContain("use Markdown file links instead of publish_file");
    };
    checkPrompt();
    expect(opens()).toHaveLength(0);
    await expect(page.getByRole("link", { name: "网页" })).toHaveAttribute("href", "https://example.com/Users/demo");
    await expect(page.locator(".pwa-published-file")).toHaveCount(0);
    const source = links.filter({ hasText: "脚本" });
    const reader = fileReader(page, "dialog");
    // 暂扣真实 Host 的首个打开回执，验证加载、取消和迟到句柄清理，不依赖本机网速。
    const initialBox = await source.boundingBox();
    await source.press("Enter");
    await expect(reader.getByRole("status")).toHaveText("正在获取…");
    await expect(reader.getByRole("heading", { name: "脚本" })).toBeVisible();
    await expect.poll(() => reader.evaluate(element => Math.round(element.getBoundingClientRect().right))).toBe(page.viewportSize()!.width);
    const deliver = await firstOpened;
    expect(await source.boundingBox()).toEqual(initialBox);
    expect(opens()).toHaveLength(1);
    await page.keyboard.press("Escape");
    await expect(reader).toHaveCount(0);
    await expect(source).toBeFocused();
    deliver();
    await expect.poll(() => requests("file_close").length).toBe(1);
    expect(reads()).toBe(0);
    await expect(reader).toHaveCount(0);
    await source.press("Enter");
    await expect(reader).toContainText("first version");
    expect(opens()).toHaveLength(2);
    expect(opens()[0]?.reference).toEqual({ event_id: expect.any(String), block_index: 0, offset: reply.indexOf("[脚本]") });
    expect(JSON.stringify(opens()[0])).not.toContain(script);
    await closeReader(reader);
    await expect(source).toBeFocused();
    expect(reads()).toBe(1);
    await source.click();
    await expect(reader).toContainText("first version");
    expect(opens()).toHaveLength(3);
    expect(reads()).toBe(1);
    await closeReader(reader);
    writeFileSync(script, "print('other version')");
    await source.click();
    await expect(reader).toContainText("other version");
    expect(opens()).toHaveLength(4);
    expect(reads()).toBe(2);
    await closeReader(reader);
    const reportLink = links.filter({ hasText: "报告" });
    const imageLink = links.filter({ hasText: "图片" });
    await verifyDesktopReread(page, reportLink, report, { opens, reads, holdNextOpen });
    await verifyDesktopImage(page, imageLink);
    writeFileSync(report, reportContent(CURRENT_TEXT));
    await page.setViewportSize(PHONE);
    const pendingDoc = holdNextOpen();
    await reportLink.tap();
    await expect(page.locator(".pwa-reference-wait")).toBeVisible();
    await expect(reader).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => history.state?.piAirFileReader)).toBe(true);
    await page.goBack();
    await expect(page.locator(".pwa-reference-wait")).toHaveCount(0);
    (await pendingDoc)();
    await expect(reportLink).toBeFocused();
    await reportLink.tap();
    await expect(reader.getByRole("heading", { name: REPORT_TITLE, exact: true })).toBeVisible();
    await closeReader(reader);
    const beforeImage = await imageLink.boundingBox();
    const pendingImage = holdNextOpen();
    // 逐帧检查点击到实际解码之间的所有可见表面，而不只断言最终灯箱。
    const frames = await page.evaluateHandle(() => {
      const samples: { lightbox: boolean; closeX: number; closeY: number; covered: boolean; content: boolean }[] = [];
      let id = 0;
      const sample = () => {
        const surface = document.querySelector<HTMLElement>(".pwa-file-reader");
        const close = surface?.querySelector(".pwa-tool-reader-close")?.getBoundingClientRect();
        if (surface && close?.width && Number(getComputedStyle(surface).opacity) > 0) {
          const img = surface.querySelector<HTMLImageElement>("[data-image-ready] img");
          samples.push({ lightbox: surface.hasAttribute("data-image-reader"), closeX: Math.round(close.x), closeY: Math.round(close.y),
            covered: !!document.querySelector(".pwa-file-reader-overlay[data-image-reader]"),
            content: !!surface.querySelector('[role="status"]') || !!img?.naturalWidth });
        }
        id = requestAnimationFrame(sample);
      };
      sample();
      return () => { cancelAnimationFrame(id); return samples; };
    });
    await imageLink.tap();
    await expect(reader).toHaveAttribute("data-image-reader", "true");
    await expect(reader.getByRole("status")).toHaveText("正在获取…");
    await expect(reader).not.toHaveAttribute("data-pwa-moving");
    (await pendingImage)();
    await expect(page.locator(".pwa-file-reader")).toHaveCount(1);
    await expect(reader.locator(".pwa-file-image-stage[data-image-ready] img")).toBeVisible();
    const samples = await frames.evaluate(stop => stop());
    await frames.dispose();
    expect(samples.length).toBeGreaterThan(1);
    expect(samples.filter(s => !s.lightbox || !s.content || !s.covered)).toEqual([]);
    expect(new Set(samples.map(s => `${s.closeX}:${s.closeY}`)).size).toBe(1);
    await reader.getByRole("button", { name: "放大", exact: true }).tap();
    await expect(reader.getByText("150%")).toBeVisible();
    await page.goBack();
    await expect(reader).toHaveCount(0);
    await expect(imageLink).toBeFocused();
    expect(await imageLink.boundingBox()).toEqual(beforeImage);
    const message = page.locator(".pwa-message-list .pwa-markdown").filter({ has: links.first() });
    const original = await message.innerText();
    await links.filter({ hasText: "数据" }).tap();
    await expect(reader).toContainText("无法预览，可下载原件");
    expect(await message.innerText()).toBe(original);
    await reader.getByRole("button", { name: "下载原件", exact: true }).tap();
    const [download] = await Promise.all([page.waitForEvent("download"), reader.locator('a[download="packet.bin"]').tap()]);
    expect(readFileSync(await download.path())).toEqual(binary);
    await closeReader(reader);
    await links.filter({ hasText: "失效" }).tap();
    await expect(reader.getByRole("alert")).toContainText("电脑上的文件已不存在或无法读取");
    const handedOff = "已交给浏览器；若未开始，请点保存。";
    await expect(message.locator('.pwa-file-reference-item').filter({ has: links.filter({ hasText: '数据' }) }).getByRole('status')).toHaveText(handedOff);
    expect((await message.innerText()).replace(handedOff, '')).toBe(original);
    writeFileSync(join(world.project, "missing.txt"), "available after retry");
    const drawer = await reader.elementHandle();
    await reader.getByRole("button", { name: "重试", exact: true }).tap();
    await expect(reader).toContainText("available after retry");
    expect(await drawer.evaluate(element => element.isConnected)).toBe(true);
    await closeReader(reader);
    expect(context.pages()).toHaveLength(1);
    expect(world.inputs).toHaveLength(1);

    // Host 停机时无 Control 资源通道；重连后从原分支提取同一引用，不依赖本轮的发布或索引。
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
    await closeReader(reader);
    system = "";
    reply = "恢复后继续";
    await composer(page).fill("检查提示词");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.locator(".pwa-message-list").getByText(reply, { exact: true })).toBeVisible();
    checkPrompt();
    expect(world.inputs).toHaveLength(2);
  } finally { await context.close(); await world.cleanup(); }
});
