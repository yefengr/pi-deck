import { expect, type ElementHandle, type Locator, type Page } from "playwright/test";
import { expectLiveSessionConnected } from "./session-ready-helpers";

const STREAM_TRIGGER = "E2E stream tool fixture";
const FILE_NAME = "report-中文.md";
const WIDE = { width: 1600, height: 900 };
const PHONE = { width: 390, height: 844 };

export async function waitForReaderHistoryClear(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => Boolean(history.state?.piDeckFileReader || history.state?.piDeckToolReader || history.state?.piDeckLightbox))).toBe(false);
}

export async function expectTextReader(page: Page, role: "region" | "dialog"): Promise<Locator> {
  const reader = page.locator(".pwa-file-reader").and(page.getByRole(role, { name: FILE_NAME, exact: true }));
  await expect(reader).toBeVisible();
  if (role === "dialog") await expect(page.locator("body")).toHaveAttribute("data-scroll-locked");
  else await expect(page.locator("body")).not.toHaveAttribute("data-scroll-locked");
  await expect(reader.getByRole("link", { name: "Save file", exact: true })).toBeVisible();
  await expect(page.locator(".pwa-work-panel, .pwa-work-panel-layout")).toHaveCount(0);
  return reader;
}

function fileCard(page: Page): Locator {
  return page.locator(".pwa-published-file").filter({ has: page.locator(".pwa-published-name", { hasText: FILE_NAME }) });
}

function streamGroup(page: Page, saved = false): Locator {
  const groups = page.locator(".pwa-process-group");
  // 新打开的只读历史默认折叠，先用可见摘要定位，再由调用方展开并验证真实输出。
  return saved
    ? groups.filter({ has: page.locator(".pwa-process-summary", { hasText: /^Ran 1 command$/ }) })
    : groups.filter({ hasText: "E2E stream start" });
}

async function openStreamTool(page: Page, saved = false): Promise<Locator> {
  const group = streamGroup(page, saved);
  await expect(group).toHaveCount(1);
  const toggle = group.locator(":scope > button.pwa-process-head");
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  // 可访问名称以本地化「查看 … 工具详情」为前缀，后面接完整可见摘要。
  const tool = group.getByRole("button", { name: /^View bash tool details: / });
  await expect(tool).toBeVisible();
  await tool.focus();
  await tool.click();
  const panel = page.locator(".pwa-tool-reader").and(page.getByRole("region", { name: /^Run / }));
  await expect(panel).toBeVisible();
  await expect(panel.locator(".pwa-tool-reader-scroll")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Close tool details", exact: true })).toBeVisible();
  await expect(page.locator("body")).not.toHaveAttribute("data-scroll-locked");
  return panel;
}

async function expectSameBody(body: ElementHandle<HTMLElement | SVGElement>): Promise<void> {
  expect(await body.evaluate(node => node.isConnected && document.querySelector(".pwa-tool-reader-scroll, .pwa-file-reader-scroll") === node)).toBe(true);
}

async function verifyPhoneBack(page: Page, panel: Locator): Promise<void> {
  const url = page.url();
  const body = await panel.locator(".pwa-tool-reader-scroll").elementHandle();
  const historyLength = await page.evaluate(() => history.length);
  await page.setViewportSize(PHONE);
  const dialog = page.locator(".pwa-tool-reader").and(page.getByRole("dialog", { name: /^Run / }));
  await expect(dialog).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect(page.locator("body")).toHaveAttribute("data-scroll-locked");
  await expect(dialog.locator(".pwa-reader-log")).toContainText("E2E stream complete");
  await expectSameBody(body);
  await body.dispose();
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  await expect.poll(() => dialog.evaluate(node => Math.round(node.getBoundingClientRect().width))).toBe(PHONE.width);
  await expect.poll(() => page.evaluate(() => Boolean(history.state?.piDeckToolReader))).toBe(true);
  await page.evaluate(() => history.back());
  await waitForReaderHistoryClear(page);
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".pwa-tool-reader-scroll")).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveAttribute("data-scroll-locked");
  expect(page.url()).toBe(url);
  await expect(page.locator(".pwa-composer textarea")).toBeEditable();
  await page.setViewportSize(WIDE);
}

async function expectDurableMessage(owners: readonly [Page, Page], text: string): Promise<void> {
  for (const owner of owners) {
    await expect(owner.locator(".pwa-message.user:not(.pending) .pwa-user-blocks > p").filter({ hasText: new RegExp(`^${text}$`) })).toHaveCount(1, { timeout: 60_000 });
  }
}

async function verifySavedHistory(page: Page, newDraft: string): Promise<void> {
  // 历史按 updatedAt 倒序；刚切出的验收会话应是首项，并用真实内容复核归属。
  const history = page.locator("#pwa-desktop-navigation .pwa-history-row").first();
  await expect(history).toBeVisible();
  await history.click();
  await expect(history).toHaveAttribute("aria-current", "true");
  await expect(page.locator(".pwa-tool-reader")).toHaveCount(0);
  const composer = page.locator(".pwa-composer textarea");
  await expect(composer).toBeDisabled();
  await expect(page.getByText("This is a session saved in this browser. It's read-only.", { exact: true })).toBeVisible();
  await expect(page.locator(".pwa-message.user:not(.pending)").filter({ hasText: STREAM_TRIGGER })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Pi commands", exact: true })).toBeDisabled();
  for (const name of [FILE_NAME, "image.png", "data.bin"]) {
    const file = page.locator(".pwa-published-file").filter({ has: page.locator(".pwa-published-name", { hasText: name }) });
    await expect(file.locator(".pwa-published-name")).toHaveText(name);
    await expect(file.locator(".pwa-published-meta").first()).toHaveText(/^\d+(?:[,.]\d+)? (?:B|KiB)$/);
    await expect(file.locator("button, a, img")).toHaveCount(0);
    await expect(file.getByText("Connect and open the original session to fetch", { exact: true })).toBeVisible();
  }
  const panel = await openStreamTool(page, true);
  await expect(panel.locator(".pwa-reader-log")).toContainText("E2E stream complete");
  await expect(panel.locator(".pwa-tool-reader-status")).toHaveClass(/pwa-tool-status-complete/);
  await panel.getByRole("button", { name: "Close tool details", exact: true }).click();
  await expect(page.locator(".pwa-tool-reader-scroll")).toHaveCount(0);
  const online = page.locator("#pwa-desktop-navigation .pwa-nav-session");
  await expect(online).toHaveCount(1);
  await online.click();
  await expect(online).toHaveAttribute("aria-current", "true");
  await expectLiveSessionConnected(page, 60_000);
  await expect(composer).toBeEditable();
  await expect(composer).toHaveValue(newDraft);
}

export async function verifyReaderDrawerLive(
  owners: readonly [Page, Page], sessionId: string,
  prepareNativeSession: (previousSessionId: string) => Promise<{ sessionId?: string | null }>,
): Promise<string> {
  const [page, otherOwner] = owners;
  await page.setViewportSize(WIDE);
  const composer = page.locator(".pwa-composer textarea");
  const originalComposer = await composer.elementHandle();
  if (!originalComposer) throw new Error("Live Composer is unavailable.");
  const completions = await page.locator(".pwa-turn-meta").count();
  await expect(page.getByRole("button", { name: "Stop current task", exact: true })).toHaveCount(0);
  await composer.fill(STREAM_TRIGGER);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stop current task", exact: true })).toBeVisible();
  await expect(streamGroup(page)).toHaveCount(1);
  const panel = await openStreamTool(page);
  const output = panel.locator(".pwa-reader-log");
  await expect(output).toContainText("E2E stream start");
  await expect(panel.locator(".pwa-tool-reader-status")).toHaveClass(/pwa-tool-status-running/);
  await expect(page.getByRole("button", { name: "Stop current task", exact: true })).toBeVisible();
  const body = await panel.locator(".pwa-tool-reader-scroll").elementHandle();
  if (!body) throw new Error("Streaming tool body is unavailable.");
  const ticks = (text: string) => Array.from(text.matchAll(/E2E stream tick (\d+)/g), match => Number(match[1]));
  const firstTick = Math.max(0, ...ticks(await output.innerText()));
  await expect.poll(async () => Math.max(0, ...ticks(await output.innerText()))).toBeGreaterThan(firstTick);
  await expectSameBody(body);
  await expect(output).toContainText("E2E stream complete", { timeout: 60_000 });
  // stdout 的完成 marker 不能替代真实工具状态和正式 run_end。
  await expect(panel.locator(".pwa-tool-reader-status")).toHaveClass(/pwa-tool-status-complete/);
  await expect(page.locator(".pwa-turn-meta")).toHaveCount(completions + 1, { timeout: 60_000 });
  for (const owner of owners) await expect(owner.getByRole("button", { name: "Stop current task", exact: true })).toHaveCount(0);
  // 宽桌面浏览工具详情时仍能输入和发送；输入框的 Escape 不关闭右栏。
  const draft = "E2E draft kept after reading the stream";
  await composer.click();
  await composer.fill(draft);
  await page.keyboard.press("Escape");
  await expect(composer).toBeFocused();
  await expect(panel).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expectDurableMessage(owners, draft);
  await expectSameBody(body);
  await expect(composer).toHaveValue("");
  expect(await originalComposer.evaluate(node => node.isConnected && document.querySelector(".pwa-composer textarea") === node)).toBe(true);
  await panel.getByRole("button", { name: "Close tool details", exact: true }).click();
  await expect(page.locator(".pwa-tool-reader-scroll")).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveAttribute("data-scroll-locked");
  const nextDraft = "E2E draft survives other Owner leaf";
  await composer.fill(nextDraft);
  await expect(otherOwner.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();
  await expect(otherOwner.getByRole("button", { name: "Stop current task", exact: true })).toHaveCount(0);
  const reopened = await openStreamTool(page);
  const reopenedBody = await reopened.locator(".pwa-tool-reader-scroll").elementHandle();
  if (!reopenedBody) throw new Error("Reopened tool body is unavailable.");
  await otherOwner.locator(".pwa-composer textarea").fill("E2E second Owner advances leaf");
  await expect(otherOwner.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  await otherOwner.getByRole("button", { name: "Send message", exact: true }).click();
  await expectDurableMessage(owners, "E2E second Owner advances leaf");
  // leaf 推进只更新正文，不重建阅读内容。
  await expectSameBody(reopenedBody);
  await expect(reopened.locator(".pwa-reader-log")).toContainText("E2E stream complete");
  await reopened.getByRole("button", { name: "Close tool details", exact: true }).press("Escape");
  await expect(page.locator(".pwa-tool-reader-scroll")).toHaveCount(0);
  await expect(composer).toHaveValue(nextDraft);
  await fileCard(page).getByRole("button", { name: "View", exact: true }).click();
  const textReader = await expectTextReader(page, "region");
  await expect(textReader.getByRole("heading", { name: "Published fixture report", exact: true })).toBeVisible();
  await expect(page.locator(".pwa-tool-reader-scroll")).toHaveCount(0);
  await textReader.getByRole("button", { name: "Close file reader", exact: true }).click();
  await waitForReaderHistoryClear(page);
  await expect(page.locator(".pwa-file-reader-scroll")).toHaveCount(0);
  await expect(composer).toHaveValue(nextDraft);
  await verifyPhoneBack(page, await openStreamTool(page));
  await expect(composer).toHaveValue(nextDraft);
  await openStreamTool(page);
  await expect(page.getByRole("button", { name: "Stop current task", exact: true })).toHaveCount(0);
  // 保持分屏打开，真实会话变化本身必须清理阅读器。
  const fresh = await prepareNativeSession(sessionId);
  expect(fresh.sessionId).toBeTruthy();
  expect(fresh.sessionId).not.toBe(sessionId);
  await expect(page.locator(".pwa-tool-reader-scroll, .pwa-file-reader-scroll")).toHaveCount(0);
  await expect(page.locator(".pwa-work-panel, .pwa-work-panel-layout")).toHaveCount(0);
  await waitForReaderHistoryClear(page);
  await expect(composer).toHaveValue("");
  await expect(page.locator(".pwa-message.user")).toHaveCount(0);
  const newDraft = "E2E new session draft survives history";
  await composer.fill(newDraft);
  await verifySavedHistory(page, newDraft);
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expectDurableMessage(owners, newDraft);
  await expect(page.getByRole("button", { name: "Stop current task", exact: true })).toHaveCount(0);
  await body.dispose();
  await reopenedBody.dispose();
  await originalComposer.dispose();
  return fresh.sessionId!;
}
