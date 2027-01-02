import { expect } from "playwright/test";
import { DEMO_IMAGE_NAME, DEMO_PUBLICATION_ID, DEMO_RELAY_URL, DEMO_SAVED_RELAY_URL, DEMO_TITLE, DEMO_TOOL_MARKER } from "../shared/demo-data.ts";

const settings = /\/app\/settings$/;
const workspace = /\/app$/;

export async function runReadersSettings({ page, url, layout, step }) {
  const mobile = layout === "mobile";
  const action = (locator) => mobile ? locator.tap() : locator.click();
  const root = page.locator(".pwa-root");
  const main = page.locator(".pwa-main");
  const navigation = page.locator(".pwa-session-sheet");
  const toolReader = page.locator(".pwa-tool-reader-scroll");
  const fileReader = page.locator(".pwa-file-reader");
  const image = fileReader.locator(".pwa-file-image-stage img");
  const imageCard = page.locator(`[data-publication-id="${DEMO_PUBLICATION_ID}"].pwa-published-file`);
  const relayInput = page.getByRole("textbox", { name: "Relay 地址" });
  const html = page.locator("html");
  const audit = () => page.evaluate(() => window.__pwaRecording.snapshot());
  const liveSession = async () => {
    if (mobile) await expect(main.locator(".pwa-session-trigger")).toContainText(DEMO_TITLE);
    else await expect(main.getByRole("heading", { name: DEMO_TITLE, exact: true })).toBeVisible();
    await expect(main.locator(".pwa-composer-input")).toBeEditable();
  };
  const scheme = async (appearance) => {
    await expect(html).toHaveAttribute("data-mantine-color-scheme", appearance);
    await expect.poll(() => page.evaluate(() => !document.documentElement.matches(":active-view-transition"))).toBe(true);
  };
  const expectFrames = (route, direction, ...types) => expect.poll(async () => {
    const counts = (await audit())[route][direction];
    return types.every((type) => counts[type] > 0);
  }).toBe(true);

  await step("打开工作区，发现电脑并完成会话握手", async () => {
    await page.goto(url);
    await liveSession();
    await expect(main.locator(".pwa-message.assistant")).toContainText("工作区导航已核对");
    await expectFrames("control", "requests", "subscribe_devices", "list_projects", "list_slots");
    await expectFrames("control", "responses", "device_state", "list_projects_result", "list_slots_result");
    await expectFrames("session", "requests", "session_hello");
    await expectFrames("session", "responses", "session_ready", "session_history_chunk", "retry_state");
    expect((await audit()).sessionResource.requests.tool_details_open).toBeUndefined();
    expect(await page.evaluate(() => ({
      coarse: matchMedia("(pointer: coarse)").matches,
      hover: matchMedia("(hover: hover)").matches,
      motion: matchMedia("(prefers-reduced-motion: no-preference)").matches,
    }))).toEqual({ coarse: mobile, hover: !mobile, motion: true });
  });
  await step("展开过程组", async () => {
    const toggle = main.locator(".pwa-process-head");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await action(toggle);
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(main.locator(".pwa-tool-action")).toBeVisible();
    expect((await audit()).sessionResource.requests.tool_details_open).toBeUndefined();
  });
  await step("按需获取工具详情并打开阅读器", async () => {
    await action(main.locator(".pwa-tool-action"));
    await expect(toolReader).toBeVisible();
    await expect(toolReader).toHaveAttribute("aria-busy", "false");
    await expect(toolReader).toContainText(DEMO_TOOL_MARKER);
    await expectFrames("control", "requests", "session_resource");
    await expectFrames("control", "responses", "session_resource_result", "session_resource_event");
    await expectFrames("sessionResource", "requests", "tool_details_open");
    await expectFrames("sessionResource", "events", "tool_details_chunk");
  });
  if (!mobile) await step("分屏时临时查看会话状态", async () => {
    await expect(root).toHaveAttribute("data-reader-split", "true");
    await action(main.locator(".pwa-session-status-trigger"));
    const status = page.locator(".pwa-session-status-drawer");
    await expect(status).toBeVisible();
    await expect.poll(() => status.evaluate(node => Math.round(node.getBoundingClientRect().right))).toBe(page.viewportSize().width);
    await page.keyboard.press("Escape");
    await expect(status).toHaveCount(0);
    await expect(toolReader).toBeVisible();
  });
  await step("关闭工具阅读器，回到同一会话", async () => {
    await action(page.getByRole("button", { name: "关闭工具详情", exact: true }));
    await expect(toolReader).toHaveCount(0);
    await liveSession();
  });
  await step("读取发布图片原件并打开图片阅读器", async () => {
    await expect(imageCard.getByText(DEMO_IMAGE_NAME, { exact: true })).toBeVisible();
    // 小图可能已由进入视口触发真实协议预读；有缩略图时由它发起几何交接。
    const view = imageCard.getByRole("button", { name: /^(查看图片|获取)$/ });
    await action(view);
    await expect(fileReader).toBeVisible();
    await expect(image).toHaveAttribute("alt", DEMO_IMAGE_NAME);
    await expect(image).toHaveAttribute("src", /^blob:/);
    await expect.poll(() => image.evaluate((element) => [element.naturalWidth, element.naturalHeight])).toEqual([800, 500]);
    await expect(fileReader).not.toHaveAttribute("data-pwa-moving", "true");
    await expectFrames("sessionResource", "requests", "file_open", "file_digest", "read", "file_close");
    await expectFrames("sessionResource", "responses", "file_opened", "file_digest_result", "data", "file_closed");
  });
  await step("放大图片到 150%", async () => {
    await action(fileReader.getByRole("button", { name: "放大", exact: true }));
    await expect(fileReader.getByRole("button", { name: "还原缩放" })).toHaveText("150%");
    await expect.poll(() => image.evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).a)).toBe(1.5);
  });
  if (!mobile) await step("进入灯箱，退出后保留分屏缩放", async () => {
    await action(fileReader.getByRole("button", { name: "全屏查看图片", exact: true }));
    const lightbox = page.locator(".pwa-file-reader[data-image-reader]");
    await expect(lightbox).toBeVisible();
    await expect(lightbox).not.toHaveAttribute("data-pwa-moving", "true");
    await action(lightbox.getByRole("button", { name: "退出全屏", exact: true }));
    await expect(lightbox).toHaveCount(0);
    await expect(fileReader.getByRole("button", { name: "还原缩放" })).toHaveText("150%");
  });
  await step("关闭图片阅读器，回到同一会话", async () => {
    await action(fileReader.getByRole("button", { name: "关闭文件阅读器", exact: true }));
    await expect(fileReader).toHaveCount(0);
    await liveSession();
  });
  if (mobile) await step("打开移动导航", async () => {
    await action(page.getByRole("button", { name: "打开导航", exact: true }));
    await expect(navigation).toBeVisible();
  });
  await step("打开设置页并等待页面滑入", async () => {
    await action((mobile ? navigation : page).locator(".pwa-nav-settings"));
    await expect(page).toHaveURL(settings);
    await expect(page.getByRole("heading", { name: "设置", exact: true })).toBeVisible();
    await expect(root).not.toHaveAttribute("data-view-transition", "true");
    await scheme("light");
  });
  for (const [label, appearance] of [["深色", "dark"], ["浅色", "light"]]) {
    await step(`切换为${label}外观`, async () => {
      const choice = page.locator(`[name="pwa-appearance"][value="${appearance}"]`);
      await action(choice);
      await expect(choice).toBeChecked();
      await scheme(appearance);
    });
  }
  await step("修改并保存 Relay 地址，显示全局 Toast", async () => {
    await expect(relayInput).toHaveValue(DEMO_RELAY_URL);
    const toast = page.locator(".pwa-operation-notifications .pwa-operation-notification").getByText("设置已保存", { exact: true });
    await expect(toast).toHaveCount(0);
    await relayInput.fill(DEMO_SAVED_RELAY_URL);
    await action(page.getByRole("button", { name: "保存设置", exact: true }));
    await expect(toast).toBeVisible();
    await expect.poll(() => toast.evaluate((element) => getComputedStyle(element.closest(".pwa-operation-notification")).opacity)).toBe("1");
    await expect(relayInput).toHaveValue(DEMO_SAVED_RELAY_URL);
    await expect(page).toHaveURL(settings);
    await expect.poll(async () => (await audit()).relayUrls).toContain(DEMO_SAVED_RELAY_URL);
  });
  await step("退出设置，返回工作区", async () => {
    await action(page.locator(".pwa-settings-back"));
    await expect(page).toHaveURL(workspace);
    await expect(page.locator(".pwa-settings-view")).toHaveCount(0);
    if (mobile) {
      await expect(navigation).toBeVisible();
      await action(navigation.getByRole("button", { name: "关闭导航", exact: true }));
      await expect(navigation).toHaveCount(0);
    }
    await liveSession();
    await expect(main.locator(".pwa-message.assistant")).toContainText("工作区导航已核对");
    await expect.poll(async () => (await audit()).session.responses.session_ready).toBeGreaterThanOrEqual(2);
  });
  const protocol = await audit();
  const { requests, responses, events } = protocol.sessionResource;
  const sum = (counts) => Object.values(counts).reduce((total, count) => total + count, 0);
  expect(requests.tool_details_open).toBe(1);
  expect(events).toEqual({ tool_details_chunk: 1 });
  expect(responses.file_opened).toBe(requests.file_open);
  expect(responses.file_digest_result).toBe(requests.file_digest);
  expect(responses.data).toBe(requests.read);
  expect(responses.file_closed).toBe(requests.file_close);
  expect(responses.file_error).toBeUndefined();
  expect(protocol.control.requests.session_resource).toBe(sum(requests));
  expect(protocol.control.responses.session_resource_result).toBe(sum(requests));
  expect(protocol.control.responses.session_resource_event).toBe(sum(events));
  for (const counts of Object.values(protocol.session)) {
    expect(Object.keys(counts).filter((type) => /^(file_|tool_details_)/.test(type))).toEqual([]);
  }
  expect(protocol.errors).toEqual([]);
  return protocol;
}
