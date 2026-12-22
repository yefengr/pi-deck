import { expect, test } from "playwright/test";
import { composer, desktopNavigation, firstMessageInput, inner, observeWire, pairPage, prepareContext, reply, sessionRows, startLiveSession, startWorld, stopFixtureSlot } from "./fixture";

const DESKTOP = { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" as const };

test("改名写入 Pi 原生会话，停止后无缓存浏览器零 Worker 只读名称和正文", async ({ browser }) => {
  const world = await startWorld();
  const first = await browser.newContext(DESKTOP);
  const second = await browser.newContext(DESKTOP);
  try {
    await world.cli("project", "add", world.project);
    await world.host();
    await world.online();
    await prepareContext(first, world);
    const page = await first.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await startLiveSession(page, wire);
    const online = sessionRows(desktopNavigation(page), "online");
    const menu = online.getByRole("button", { name: "会话操作", exact: true });
    const initialModelRequests = world.inputs.length;

    // 从另一视图改名不会切换会话或接管当前草稿。
    await desktopNavigation(page).getByTestId("chat-new").click();
    await firstMessageInput(page).fill("保留在新会话的草稿");
    await online.hover();
    await menu.click();
    await expect(page.getByRole("menuitem")).toHaveText(["重命名会话", "置顶会话"]);
    await page.getByRole("menuitem", { name: "重命名会话", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "重命名会话", exact: true });
    const input = dialog.getByRole("textbox");
    await expect(input).toBeFocused();
    await input.fill("侧栏改名");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(firstMessageInput(page)).toHaveValue("保留在新会话的草稿");
    await online.getByRole("button", { name: "侧栏改名", exact: true }).click();
    await expect(composer(page)).toBeEnabled();

    const watcher = await first.newPage();
    const watcherWire = await observeWire(watcher, world);
    await watcher.goto(`${world.baseURL}/app`);
    await expect(composer(watcher)).toBeEnabled();
    const lastName = "会话验收周报";
    await composer(page).fill(`/name ${lastName}`);
    await page.locator(".pwa-composer-send").click();
    await expect(online.getByRole("button", { name: lastName, exact: true })).toBeVisible();
    await expect.poll(() => watcherWire.received.map(inner).some((frame) => frame?.type === "session_name_changed" && frame.session_name === lastName)).toBe(true);
    await expect(sessionRows(desktopNavigation(watcher), "online").getByRole("button", { name: lastName, exact: true })).toBeVisible();
    await composer(page).fill("/name");
    await page.locator(".pwa-composer-send").click();
    await expect(composer(page)).toHaveValue("");
    expect(wire.sent.map(inner).filter((frame) => frame?.type === "session_name_set").map((frame) => frame?.session_name)).toEqual(["侧栏改名", lastName]);
    expect(wire.sent.map(inner).filter((frame) => frame?.type === "user_message")).toHaveLength(1);
    expect(world.inputs).toHaveLength(initialModelRequests);

    // 命名推进原生叶节点，但当前标签仍可从同分支旧叶接着对话，不要求换会话或重握手。
    await composer(page).fill("改名后继续对话");
    await page.locator(".pwa-composer-send").click();
    await expect(reply(page)).toHaveCount(2);
    expect(world.inputs).toHaveLength(initialModelRequests + 1);
    await expect(online.getByRole("button", { name: lastName, exact: true })).toBeVisible();

    const [slot] = await world.cli("ps");
    await stopFixtureSlot(world, slot);
    expect((await world.cli("status")).active_workers).toBe(0);
    await first.close();

    await prepareContext(second, world);
    const freshPage = await second.newPage();
    const freshWire = await observeWire(freshPage, world);
    await pairPage(freshPage, world, freshWire);
    const stopped = sessionRows(desktopNavigation(freshPage), "stopped");
    await expect(stopped.getByRole("button", { name: lastName, exact: true })).toBeVisible();
    await stopped.hover();
    await stopped.getByRole("button", { name: "会话操作", exact: true }).click();
    await expect(freshPage.getByRole("menuitem")).toHaveText(["重命名会话", "置顶会话"]);
    await freshPage.keyboard.press("Escape");
    await stopped.getByRole("button", { name: lastName, exact: true }).click();
    await expect(composer(freshPage)).toBeEditable();
    await expect(freshPage.locator(".pwa-message-list")).toContainText("改名后继续对话");
    await expect(reply(freshPage)).toHaveCount(2);
    const requests = freshWire.sent.map(inner);
    expect(requests.filter((frame) => frame?.type === "read_session_history")).toHaveLength(1);
    expect(requests.filter((frame) => ["session_hello", "resume_slot", "start_slot"].includes(String(frame?.type)))).toHaveLength(0);
    expect((await world.cli("status")).active_workers).toBe(0);
  } finally {
    await first.close();
    await second.close();
    await world.cleanup();
  }
});
