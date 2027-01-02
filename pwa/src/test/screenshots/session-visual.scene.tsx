import { expect } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { readerDocument } from "./shared/reader-assets";
import { getMessages } from "@/lib/i18n";
import { timelineActionHeight } from "@/test/browser/button-height";
import { touch, touchOrigin } from "@/test/browser/swipe";
import { captureScene, sceneTest, type SceneLayout } from "./scenes";
import { createDemoImage } from "./shared/demo-data";
import { API, LEAF, SESSION, SHOP, UNNAMED_PROJECT, compactProcessConversation, defaultSession, loginConversation, mountSessionWorkspace, onlineSession, publishWorking, ready, unnamedConversation, visualReviewConversation } from "./session-fixtures";

async function showStatusDots(layout: SceneLayout) {
  const { relay } = await mountSessionWorkspace(layout, { history: false, unnamed: true, dark: layout === "mobile" });
  const channel = await defaultSession();
  await ready(channel, unnamedConversation());
  const { actions, navigation } = getMessages();
  const container = layout === "desktop" ? page.getByRole("complementary", { name: navigation.workspaceNavigation }) : page.getByRole("dialog");
  if (layout === "mobile") await page.getByRole("button", { name: navigation.open, exact: true }).click();
  await expect.element(onlineSession(API, container).getByRole("img", { name: actions.running, exact: true })).toBeVisible();
  publishWorking(relay, SHOP, true);
  channel.emit({ type: "execution_state", protocol_version: 3, session_id: SESSION, leaf_id: LEAF,
    group_id: "next-turn", background_active: false });
  publishWorking(relay, API, false);
  // 未读来自 Host 完成记录，退出运行态本身不再产生蓝点。
  relay.completeApiRun();
  const status = container.getByRole("img", { name: navigation.newReply, exact: true });
  await expect.element(status).toBeVisible();
  const running = container.getByRole("img", { name: actions.running, exact: true });
  await expect.element(running).toBeVisible();
  const center = (element: Element) => {
    const { left, width } = element.getBoundingClientRect();
    return left + width / 2;
  };
  expect(center(status.element())).toBeCloseTo(center(running.element()));
}

sceneTest("desktop", "桌面导航的运行中与有新回复圆点对齐", async () => {
  await showStatusDots("desktop");
  await captureScene("desktop-session-status-dots");
});

sceneTest("mobile", "触屏导航的状态圆点与长标题", async () => {
  await showStatusDots("mobile");
  await captureScene("mobile-session-status-dots", { settleSelector: ".pwa-session-sheet" });
});

async function showKeyboardFocus(button: HTMLButtonElement, clip: HTMLElement) {
  // Tab 建立键盘焦点模式；直接定位目标，不让会话列表的动态排序影响截图。
  await userEvent.keyboard("{Tab}");
  button.scrollIntoView({ block: "nearest", inline: "nearest" });
  button.focus({ preventScroll: true });
  expect(button.matches(":focus-visible")).toBe(true);
  const style = getComputedStyle(button);
  const ring = parseFloat(style.outlineWidth);
  const rect = button.getBoundingClientRect();
  const bounds = clip.getBoundingClientRect();
  expect([style.outlineStyle, ring, style.outlineOffset]).toEqual(["solid", 2, "0px"]);
  const minSpace = Math.min(rect.left - bounds.left, bounds.left + clip.clientWidth - rect.right, rect.top - bounds.top, bounds.top + clip.clientHeight - rect.bottom);
  expect(minSpace).toBeGreaterThanOrEqual(ring - 0.25);
}

async function showNavigationFocus(layout: SceneLayout) {
  await mountSessionWorkspace(layout, { history: false, unnamed: true, dark: layout === "mobile" });
  await ready(await defaultSession());
  const { navigation } = getMessages();
  const container = layout === "desktop" ? page.getByRole("complementary", { name: navigation.workspaceNavigation }) : page.getByRole("dialog");
  if (layout === "mobile") await page.getByRole("button", { name: navigation.open, exact: true }).click();
  const current = container.getByRole("button", { name: UNNAMED_PROJECT, exact: true });
  await expect.element(current).toHaveAttribute("aria-current", "true");
  await expect.element(current).toHaveAttribute("aria-description", "工作电脑");
  const other = onlineSession(API, container);
  await expect.element(other).toBeVisible();
  const button = other.element() as HTMLButtonElement;
  const clip = button.closest<HTMLElement>(".pwa-navigation-scroll")!;
  const rows = [...clip.querySelectorAll(".pwa-chat-nav-group .pwa-chat-session-row")];
  expect(rows[1]!.getBoundingClientRect().top - rows[0]!.getBoundingClientRect().bottom).toBe(4);
  await showKeyboardFocus(button, clip);
  await expect.element(current).toHaveAttribute("aria-current", "true");
}

sceneTest("desktop", "相邻会话保留间距，桌面键盘焦点不裁边", async () => {
  await showNavigationFocus("desktop");
  await captureScene("desktop-session-navigation-focus");
});

sceneTest("mobile", "触屏抽屉沿用相同会话行和外焦点框", async () => {
  await showNavigationFocus("mobile");
  await captureScene("mobile-session-navigation-focus", { settleSelector: ".pwa-session-sheet" });
});

async function showThreeTurns(layout: SceneLayout, { mixedDetails = false } = {}) {
  await mountSessionWorkspace(layout, { dark: layout === "mobile", largeText: layout === "desktop" });
  const events = visualReviewConversation();
  if (mixedDetails) {
    // 在 Read 与 Run 之间对照静态空思考和可阅读思考，检查不同高度交界处的连接线。
    const read = events[1];
    if (read?.kind !== "tool" || !read.group_id) throw new Error("混排场景需要第一轮工具调用");
    events.splice(2, 0, {
      kind: "assistant", status: "complete", session_id: read.session_id, leaf_id: read.leaf_id,
      group_id: read.group_id, timestamp: read.timestamp, event_id: "review-thinking", event_seq: 3,
      blocks: [{ type: "thinking", text: "" }, { type: "thinking", text: "**核对会话锁的释放时机**\n查看刷新异常时的处理。" }],
    });
    events.forEach((event, index) => { event.event_seq = index + 1; });
  }
  await ready(await defaultSession(), events);
  const timeline = document.querySelector<HTMLElement>(".pwa-message-list")!;
  await expect.poll(() => timeline.querySelectorAll(".pwa-turn-meta").length).toBe(3);
  const head = timeline.querySelector<HTMLButtonElement>(".pwa-process-head")!;
  await page.elementLocator(head).click();
  await expect.element(page.elementLocator(head)).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText("pnpm test session", { exact: true })).toBeVisible();
}

sceneTest("desktop", "桌面三轮会话保留同轮排版并展开工具", async () => {
  await showThreeTurns("desktop");
  await captureScene("desktop-multi-turn-spacing");
});

sceneTest("mobile", "窄屏深色会话的轮次间距与工具明细", async () => {
  await showThreeTurns("mobile");
  await captureScene("mobile-multi-turn-spacing");
});

async function showCompactProcessSpacing(layout: SceneLayout) {
  await mountSessionWorkspace(layout, { dark: layout === "mobile" });
  await ready(await defaultSession(), compactProcessConversation());
  await expect.element(page.getByText(/^已定位到会话锁：/)).toBeVisible();
  const body = document.querySelector<HTMLElement>(".pwa-message-list > .pwa-message.assistant")!;
  const head = "button.pwa-process-head[aria-expanded='false']";
  const upper = body.previousElementSibling?.querySelector<HTMLButtonElement>(head);
  const lower = body.nextElementSibling?.querySelector<HTMLButtonElement>(head);
  expect(upper).toBeDefined();
  expect(lower).toBeDefined();
  await expect.element(page.elementLocator(upper!)).toBeVisible();
  await expect.element(page.elementLocator(lower!)).toBeVisible();
  const text = body.getBoundingClientRect();
  const upperRow = body.previousElementSibling!.getBoundingClientRect();
  const lowerRow = body.nextElementSibling!.getBoundingClientRect();
  expect([text.top - upperRow.bottom, lowerRow.top - text.bottom]).toEqual([8, 8]);
  const lineHeight = parseFloat(getComputedStyle(body.querySelector(".pwa-markdown > p")!).lineHeight);
  for (const button of [upper!, lower!]) expect(button.getBoundingClientRect().height).toBeCloseTo(lineHeight, 1);
  expect(body.querySelectorAll(".pwa-markdown > p")).toHaveLength(2);
  await expect.element(page.getByText("并发刷新与等待超时的回归均已通过。", { exact: true })).toBeVisible();
  if (layout === "desktop") await userEvent.unhover(upper!);
  return upper!;
}

sceneTest("desktop", "桌面同一轮正文紧接上下折叠工具组", async () => {
  await showCompactProcessSpacing("desktop");
  await captureScene("desktop-collapsed-process-spacing");
});

sceneTest("mobile", "窄屏同一轮正文紧接上下折叠工具组", async () => {
  await showCompactProcessSpacing("mobile");
  await captureScene("mobile-collapsed-process-spacing");
});

async function capturePressed(layout: SceneLayout, target: HTMLButtonElement, capture: () => Promise<void>, foreground?: Element) {
  const restingColor = foreground && getComputedStyle(foreground).color;
  const rect = target.getBoundingClientRect();
  const frame = window.frameElement!.getBoundingClientRect();
  const point = { x: frame.left + (rect.left + rect.width / 2) * frame.width / innerWidth,
    y: frame.top + (rect.top + rect.height / 2) * frame.height / innerHeight };
  if (layout === "mobile") await touch("touchStart", [touchOrigin(target)]);
  else await cdp().send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 });
  try {
    await expect.poll(() => layout === "mobile" ? target.hasAttribute("data-pwa-pressed") : target.matches(":active")).toBe(true);
    if (foreground) {
      await expect.poll(() => getComputedStyle(foreground).color).not.toBe(restingColor);
      expect(getComputedStyle(target).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    } else {
      await expect.poll(() => getComputedStyle(target, "::before").backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    }
    await capture();
  } finally {
    // 在控件外松开，避免触发复制或打开阅读器。
    if (layout === "mobile") await touch("touchCancel", []);
    else await cdp().send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 1, y: 1, button: "left", buttons: 0, clickCount: 1 });
  }
}

sceneTest("desktop", "桌面组头按下只加强前景，回复复制保持行内圆形", async () => {
  const head = await showCompactProcessSpacing("desktop");
  await capturePressed("desktop", head, () => captureScene("desktop-process-head-pressed"), head.querySelector(".pwa-process-summary")!);
});

sceneTest("mobile", "窄屏深色组头按下只加强前景，回复复制保持行内圆形", async () => {
  const head = await showCompactProcessSpacing("mobile");
  await capturePressed("mobile", head, () => captureScene("mobile-process-head-pressed"), head.querySelector(".pwa-process-summary")!);
});

async function captureDetailPress(layout: SceneLayout, capture: () => Promise<void>) {
  await showThreeTurns(layout, { mixedDetails: true });
  await expect.element(page.getByText("核对会话锁的释放时机", { exact: true })).toBeVisible();
  expect(document.querySelector(".pwa-thinking-process-row-static")).not.toBeNull();
  const row = document.querySelector<HTMLButtonElement>(".pwa-process-details .pwa-tool-action")!;
  await capturePressed(layout, row, capture, row.querySelector(".pwa-tool-target")!);
}

sceneTest("desktop", "桌面工具明细按下只加强前景", () =>
  captureDetailPress("desktop", () => captureScene("desktop-process-detail-pressed")));
sceneTest("mobile", "窄屏深色工具明细按下只加强前景", () =>
  captureDetailPress("mobile", () => captureScene("mobile-process-detail-pressed")));

async function captureReplyCopyPress(layout: SceneLayout, capture: () => Promise<void>) {
  await showCompactProcessSpacing(layout);
  const copy = document.querySelector<HTMLButtonElement>(".pwa-turn-copy")!;
  const { width, height } = copy.getBoundingClientRect();
  const size = timelineActionHeight();
  expect([width, height]).toEqual([size, size]);
  await capturePressed(layout, copy, capture);
}

sceneTest("desktop", "桌面时间旁复制按钮的圆形按压反馈", () =>
  captureReplyCopyPress("desktop", () => captureScene("desktop-turn-copy-pressed")));
sceneTest("mobile", "窄屏时间旁复制按钮的圆形按压反馈", () =>
  captureReplyCopyPress("mobile", () => captureScene("mobile-turn-copy-pressed")));

async function showProcessFocus(layout: SceneLayout) {
  await showThreeTurns(layout);
  const button = document.querySelectorAll<HTMLButtonElement>(".pwa-process-details .pwa-tool-action")[1]!;
  await showKeyboardFocus(button, button.closest<HTMLElement>(".pwa-process-details > .pwa-collapse-inner")!);
}

sceneTest("desktop", "桌面过程组的工具行焦点框不裁边", async () => {
  await showProcessFocus("desktop");
  await captureScene("desktop-process-detail-focus");
});

sceneTest("mobile", "窄屏过程组的工具行焦点框不裁边", async () => {
  await showProcessFocus("mobile");
  await captureScene("mobile-process-detail-focus");
});

sceneTest("desktop", "深色大字号会话里的图片和文档草稿都有移除入口", async () => {
  await mountSessionWorkspace("desktop", { dark: true, largeText: true });
  expect(document.documentElement.dataset.pwaTextSize).toBe("large");
  await ready(await defaultSession(), loginConversation());
  const { bytes } = await createDemoImage();
  const image = "布局检查.png";
  const notes = "回归说明.md";
  const input = page.getByPlaceholder(getMessages().composer.placeholder);
  const data = new DataTransfer();
  data.items.add(new File([bytes], image, { type: "image/png" }));
  data.items.add(new File([readerDocument], notes, { type: "text/markdown" }));
  await input.fill("请对照截图和说明检查回归。");
  input.element().dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  await expect.poll(() => document.querySelector<HTMLImageElement>(".pwa-attachment-tile-image")?.naturalWidth ?? 0).toBeGreaterThan(0);
  for (const file of [image, notes]) {
    const remove = page.getByRole("button", { name: getMessages().attachments.remove(file), exact: true });
    await expect.element(remove).toBeVisible();
    const box = remove.element().getBoundingClientRect();
    expect([box.width, box.height]).toEqual([44, 44]);
  }
  await captureScene("desktop-attachment-preview");
});
