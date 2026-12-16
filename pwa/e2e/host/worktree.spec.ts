import { execFileSync } from "node:child_process";
import { fillLocalHistory, leaveAndExpectReclaim } from "./history-pressure";
import { expect, test, type Page } from "playwright/test";
import {
  desktopNavigation, inner, observeWire, pairPage, prepareContext, reply, selectSession, sessionRows, startLiveSession, startWorld,
  type World,
} from "./fixture";

const worktree = "deck-search";
const prompt = "工作树中的独立会话";

function initRepository(world: World) {
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: world.project, encoding: "utf8",
    env: { ...world.world, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  git("init", "-b", "main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Initial fixture");
  return git;
}

async function expectWorktreeLocation(page: Page, removed: boolean) {
  const row = sessionRows(desktopNavigation(page), removed ? "stopped" : "online");
  for (const scope of [row, page.locator(".pwa-title-bar-heading")]) {
    const name = scope.locator(".pwa-worktree-name");
    await expect(name).toHaveText(worktree);
    await expect(name.locator(removed ? ".lucide-folder-x" : ".lucide-folder-git-2")).toBeVisible();
  }
}

async function expectRemovedHistory(page: Page) {
  await expectWorktreeLocation(page, true);
  await expect(page.getByText("工作树已移除，仅可查看历史记录", { exact: true })).toBeVisible();
  await expect(page.getByPlaceholder("无法发送消息")).toBeDisabled();
  await expect(page.getByTestId("chat-resume")).toHaveCount(0);
  await expect(page.locator(".pwa-message-list").getByText(prompt, { exact: true })).toBeVisible();
  await expect(reply(page)).toBeVisible();
}

test("真实 Host：手动创建工作树只在首发启动，停止后从设置移除，另一浏览器零 Worker 回查历史", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ serviceWorkers: "block" });
  const reader = await browser.newContext({ serviceWorkers: "block" });
  try {
    const git = initRepository(world);
    const head = git("rev-parse", "main");
    const mainOnly = git("worktree", "list", "--porcelain");
    const project = await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    const sent = (type: string) => wire.sent.map(inner).filter((frame) => frame?.type === type);
    await pairPage(page, world, wire);
    const nav = desktopNavigation(page);
    const picker = page.getByTestId("chat-target-worktree");
    await expect(page.getByTestId("chat-target-project")).toContainText(project.name);
    await expect(picker).toHaveText("主工作区");
    await picker.click();
    await page.getByRole("menuitem", { name: "新建工作树" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "工作树名称" }).fill(worktree);
    await dialog.getByRole("button", { name: "创建并选中", exact: true }).click();
    await expect(picker).toHaveText(worktree);
    expect(sent("create_worktree")).toMatchObject([{ project_id: project.project_id,
      worktree: { name: worktree, mode: "new-branch", branch: worktree, base_ref: "main" } }]);
    const created = wire.received.map(inner).find((frame) => frame?.type === "create_worktree_result")?.result;
    expect(created).toMatchObject({ worktree_id: expect.stringMatching(/^[a-f0-9]{64}$/), head, session_count: 0, status: "idle" });
    const { worktree_id } = created as { worktree_id: string };
    expect(git("worktree", "list", "--porcelain")).toContain(`branch refs/heads/${worktree}`);
    expect(await world.cli("ps")).toHaveLength(0);
    expect((await world.cli("status")).active_workers).toBe(0);
    expect(sent("start_slot")).toHaveLength(0);
    expect(sent("session_hello")).toHaveLength(0);
    expect(world.inputs).toHaveLength(0);

    await startLiveSession(page, wire, prompt);
    expect(sent("start_slot")).toMatchObject([{ project_id: project.project_id, worktree_id }]);
    expect(sent("user_message")).toMatchObject([{ text: prompt }]);
    const [slot] = await world.cli("ps");
    await expectWorktreeLocation(page, false);
    const online = sessionRows(nav, "online");
    await online.hover();
    await online.getByRole("button", { name: "会话操作", exact: true }).click();
    await page.getByRole("menuitem", { name: "停止实例", exact: true }).click();
    await expect.poll(async () => (await world.cli("status")).active_workers).toBe(0);
    await expect(page.getByTestId("chat-resume")).toBeEnabled();
    expect(sent("stop_slot")).toMatchObject([{ slot_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id }]);

    // 先在工作树仍保留时从空缓存回读；删除后再用另一个独立浏览器，避免缓存掩盖回查失败。
    const beforeRemoval = await browser.newContext({ serviceWorkers: "block" });
    try {
      await prepareContext(beforeRemoval, world);
      const preview = await beforeRemoval.newPage();
      const observed = await observeWire(preview, world);
      await pairPage(preview, world, observed);
      await selectSession(sessionRows(desktopNavigation(preview), "stopped"));
      await expect(reply(preview)).toBeVisible();
      await expect(preview.getByTestId("chat-resume")).toBeEnabled();
      const requests = observed.sent.map(inner);
      expect(requests.filter(frame => frame?.type === "read_session_history")).toMatchObject([{ slot_id: slot.slot_id, session_id: slot.session_id }]);
      expect(requests.some(frame => ["start_slot", "resume_slot", "session_hello"].includes(String(frame?.type)))).toBe(false);
      expect((await world.cli("status")).active_workers).toBe(0);
      await fillLocalHistory(preview, world.device);
      await leaveAndExpectReclaim(preview, slot.session_id, [observed]);
      await selectSession(sessionRows(desktopNavigation(preview), "stopped"));
      await expect(reply(preview)).toBeVisible();
      await expect(preview.getByTestId("chat-resume")).toBeEnabled();
      expect((await world.cli("status")).active_workers).toBe(0);
    } finally { await beforeRemoval.close(); }

    await page.getByRole("button", { name: "打开设置", exact: true }).click();
    await page.getByTestId("settings-worktrees").click();
    await page.getByRole("button", { name: worktree }).click();
    await expect(page.getByRole("heading", { name: "关联会话 · 1", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "删除工作树", exact: true }).click();
    await expect(dialog.getByRole("checkbox", { name: "同时删除本地分支" })).not.toBeChecked();
    await dialog.getByRole("button", { name: "删除工作树", exact: true }).click();
    await expect(page.getByText("工作树已删除，本地分支已保留。", { exact: true })).toBeVisible();
    await expect(page.getByText("这台电脑上没有工作树。", { exact: true })).toBeVisible();
    expect(sent("remove_worktree")).toMatchObject([{ project_id: project.project_id, worktree_id, head, branch: worktree, confirmed: true, delete_branch: false }]);
    expect(git("worktree", "list", "--porcelain")).toBe(mainOnly);
    expect(git("rev-parse", `refs/heads/${worktree}`)).toBe(head);
    await page.getByRole("button", { name: "返回设置", exact: true }).click();
    await page.getByRole("button", { name: "返回工作区", exact: true }).click();
    await expectRemovedHistory(page);
    await nav.getByTestId("chat-new").click();
    await expect(picker).toHaveText("主工作区");
    await expect(page.locator(".pwa-title-bar .pwa-worktree-name")).toHaveCount(0);
    expect(sent("start_slot")).toHaveLength(1);
    expect(sent("resume_slot")).toHaveLength(0);

    // 独立 Owner 没有首个浏览器的 IndexedDB，消息必须来自 Host 的只读回查。
    await prepareContext(reader, world);
    const other = await reader.newPage();
    const observed = await observeWire(other, world);
    await pairPage(other, world, observed);
    await selectSession(sessionRows(desktopNavigation(other), "stopped"));
    await expectRemovedHistory(other);
    const requests = observed.sent.map(inner);
    expect(requests).toContainEqual(expect.objectContaining({ type: "read_session_history", slot_id: slot.slot_id, session_id: slot.session_id }));
    expect(requests.filter((frame) => frame?.type === "start_slot" || frame?.type === "resume_slot" || frame?.type === "session_hello")).toHaveLength(0);
    expect((await world.cli("status")).active_workers).toBe(0);
    expect(world.inputs).toHaveLength(1);
    await fillLocalHistory(other, world.device);
    await leaveAndExpectReclaim(other, slot.session_id, [observed]);
    await selectSession(sessionRows(desktopNavigation(other), "stopped"));
    await expectRemovedHistory(other);
    expect((await world.cli("status")).active_workers).toBe(0);

    // 验完零 Worker 回查后再主动首发，普通会话的位置仍只显示电脑和项目。
    await startLiveSession(page, wire, "主工作区中的普通会话");
    expect(sent("start_slot")).toHaveLength(2);
    expect(sent("start_slot")[1]).not.toHaveProperty("worktree_id");
    const location = `deck-browser-host · ${project.name}`;
    await expect(online.getByText(location, { exact: true })).toBeVisible();
    await expect(page.locator(".pwa-title-bar-heading .pwa-title-bar-project")).toHaveText(location);
    await expect(online.locator(".pwa-worktree-name")).toHaveCount(0);
    await expect(page.locator(".pwa-title-bar .pwa-worktree-name")).toHaveCount(0);
  } finally { await Promise.all([context.close(), reader.close()]); await world.cleanup(); }
});
