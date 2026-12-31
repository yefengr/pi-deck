import { expect, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { PwaApp } from "@/components/pwa/pwa-app";
import { messagesFor } from "@/lib/i18n";
import { writeStoredDrafts } from "@/lib/pwa/draft-storage";
import { NEW_SESSION_DRAFT_KEY } from "@/lib/pwa/new-session-draft";
import { previewTextSize, resetTextSizeStateForTest } from "@/lib/ui/text-size";
import {
  DEMO_MAC, DEMO_PROJECT, DEMO_PROJECT_ID, DeviceSceneRelay, EXTRA_PROJECT, EXTRA_PROJECT_ID, OFFLINE_REPLY, OFFLINE_TITLE, RESUMED_PI, RUNNING,
  RUNNING_PI, seedDeviceScene, UNKNOWN, STOPPED, STUDIO_MAC, STUDIO_PROJECT_ID, STUDIO_PROJECT_NAME, STUDIO_READY, TRAVEL_MAC, worktreeSceneOptions, type DeviceSceneHistory, type RelaySceneOptions,
} from "./devices-fixtures";
import { captureScene, prepareScene, renderScene, sceneTest, type SceneLayout } from "./scenes";
import { createDemoImage } from "./shared/demo-data";
import { DEMO_LAUNCH_ALTERNATIVE, DEMO_LAUNCH_MODEL, DEMO_LAUNCH_PROMPT, DEMO_LAUNCH_SKILL } from "./shared/launch-catalog-fixture";

vi.mock("@/lib/pi-air/relay-client", async () => ({ RelayClient: (await import("./devices-fixtures")).DeviceSceneRelay }));

const copy = messagesFor("zh-CN");
const noStartOrResume = (relay: DeviceSceneRelay) => expect(relay.requests.filter(({ type }) => type === "start_slot" || type === "resume_slot")).toHaveLength(0);

async function expectLaunchModel(relay: DeviceSceneRelay, projectId: string) {
  await expect.poll(() => relay.requests.some((request) => request.type === "inspect_project_launch" && request.project_id === projectId)).toBe(true);
  const { name, thinking_level } = DEMO_LAUNCH_MODEL;
  const chip = page.getByRole("button", { name: copy.commands.modelChipLabel(name, thinking_level), exact: true });
  await expect.element(chip).toHaveTextContent(new RegExp(`^${name}$`));
}

const desktopNavigation = () => page.getByRole("complementary", { name: copy.navigation.workspaceNavigation });
const managementPanel = (layout: SceneLayout) => page.getByRole("dialog", {
  name: layout === "desktop" ? new RegExp(copy.chat.allComputers) : copy.chat.filterComputers,
  exact: layout === "mobile",
});

async function mountApp(layout: SceneLayout, options: RelaySceneOptions & { dark?: boolean; draft?: string; extraLarge?: boolean } = {}, history?: DeviceSceneHistory) {
  await prepareScene(layout, { appearance: options.dark ? "dark" : "light" });
  if (options.draft) writeStoredDrafts({ [NEW_SESSION_DRAFT_KEY]: options.draft });
  if (options.extraLarge) {
    previewTextSize("xlarge");
    onTestFinished(resetTextSizeStateForTest);
  }
  DeviceSceneRelay.current = null;
  DeviceSceneRelay.options = options;
  const removeMeta = await seedDeviceScene(history);
  const view = await renderScene(<PwaApp />);
  onTestFinished(async () => { await view.unmount(); removeMeta(); });
  await expect.poll(() => DeviceSceneRelay.current?.subscribed).toBe(true);
  return DeviceSceneRelay.current!;
}

async function openMobileNavigation() {
  await page.getByRole("button", { name: copy.navigation.open, exact: true }).click();
  const drawer = page.getByRole("dialog", { name: /Pi Air.*工作区/ });
  await expect.element(drawer).toBeVisible();
  return drawer;
}

async function openComputerManagement(layout: SceneLayout) {
  const navigation = layout === "desktop" ? desktopNavigation() : await openMobileNavigation();
  const entry = navigation.getByRole("button").filter({ hasText: copy.chat.allComputers });
  await expect.element(entry).toHaveTextContent(copy.chat.computersOnline(2, 3));
  await entry.click();
  const panel = managementPanel(layout);
  await expect.element(panel).toBeVisible();
  return panel;
}

for (const layout of ["desktop", "mobile"] as const) {
  sceneTest(layout, "全部离线后恢复在线：功能图标切换为新会话标识", async () => {
    const options = { allOffline: true, dark: layout === "mobile" };
    const relay = await mountApp(layout, options);
    relay.publishDiscovery();
    const main = page.getByRole("main");
    const offline = main.getByRole("heading", { name: copy.chat.noOnlineComputers });
    await expect.element(offline).toBeVisible();
    expect(getComputedStyle(offline.element()).fontSize).toBe(layout === "mobile" ? "22px" : "24px");
    expect(main.element().querySelector(".lucide-monitor-off")).toBeVisible();
    expect(main.element().querySelector(".pwa-brand-mark")).toBeNull();
    if (layout === "mobile") await captureScene("mobile-no-online-computers");

    options.allOffline = false;
    relay.publishDiscovery();
    await expectLaunchModel(relay, STUDIO_PROJECT_ID);
    await expect.element(offline).not.toBeInTheDocument();
    await expect.element(main.getByRole("heading", { name: copy.chat.startNew })).toHaveClass("pwa-sr-only");
    expect(main.element().querySelector(".pwa-chat-new-mark")).toBeVisible();
    expect(main.element().querySelector(".lucide-monitor-off")).toBeNull();
    noStartOrResume(relay);
    if (layout === "desktop") await captureScene("desktop-new-session");
    else await captureScene("mobile-new-session");
  });
}

sceneTest("desktop", "desktop-new-session-target：顶托盘独立选择电脑与项目，切换目标不启动 Worker", async () => {
  const relay = await mountApp("desktop");
  relay.publishDiscovery();
  const main = page.getByRole("main");
  await expect.element(main.getByRole("heading", { level: 1, name: copy.chat.startNew })).toBeInTheDocument();
  await expect.element(page.getByTestId("chat-first-input")).toBeVisible();
  await expect.element(page.getByTestId("chat-first-send")).toBeDisabled();
  const computer = page.getByTestId("chat-target-computer");
  await computer.click();
  const menu = page.getByRole("menu");
  await expect.element(menu.getByTestId("chat-computer").filter({ hasText: DEMO_MAC.nickname! })).toBeEnabled();
  await menu.getByTestId("chat-computer").filter({ hasText: STUDIO_MAC.nickname! }).click();
  await expect.element(computer).toHaveTextContent(STUDIO_MAC.nickname!);
  await expect.element(page.getByTestId("chat-target-project")).toHaveTextContent(STUDIO_PROJECT_NAME);
  await expectLaunchModel(relay, STUDIO_PROJECT_ID);
  await computer.click();
  await expect.element(menu.getByTestId("chat-computer").filter({ hasText: TRAVEL_MAC.nickname! })).toBeDisabled();
  await expect.element(menu.getByText(copy.devices.status.offline, { exact: true })).toBeVisible();
  noStartOrResume(relay);
  await captureScene("desktop-new-session-target", { settleSelector: ".pwa-chat-target-panel:not([inert])" });
});

sceneTest("mobile", "移动端新会话可选择在线目标，离线电脑不提供启动入口", async () => {
  const relay = await mountApp("mobile");
  relay.publishDiscovery();
  await expect.element(page.getByRole("heading", { level: 1, name: copy.chat.startNew })).toBeInTheDocument();
  const computer = page.getByTestId("chat-target-computer");
  await computer.click();
  const menu = page.getByRole("menu");
  await expect.element(menu.getByTestId("chat-computer").filter({ hasText: STUDIO_MAC.nickname! })).toBeEnabled();
  await menu.getByTestId("chat-computer").filter({ hasText: DEMO_MAC.nickname! }).click();
  await expect.element(computer).toHaveTextContent(DEMO_MAC.nickname!);
  await expect.element(page.getByTestId("chat-first-send")).toBeDisabled();
  await expectLaunchModel(relay, DEMO_PROJECT_ID);
  const project = page.getByTestId("chat-target-project");
  await project.click();
  await expect.element(menu.getByTestId("chat-project").filter({ hasText: DEMO_PROJECT })).toBeEnabled();
  noStartOrResume(relay);
  await captureScene("mobile-new-session-target", { settleSelector: ".pwa-chat-target-panel:not([inert])" });
});

async function openWorktreeScene(layout: SceneLayout, worktreeUnavailable?: RelaySceneOptions["worktreeUnavailable"]) {
  const mobile = layout === "mobile";
  const relay = await mountApp(layout, { ...worktreeSceneOptions(mobile), dark: mobile, worktreeUnavailable });
  const navigation = mobile ? await openMobileNavigation() : desktopNavigation();
  await navigation.getByTestId("chat-new").click();
  if (mobile) await expect.element(navigation).not.toBeInTheDocument();
  relay.publishDiscovery();
  await page.getByTestId("chat-target-computer").click();
  await page.getByTestId("chat-computer").filter({ hasText: DEMO_MAC.nickname! }).click();
  await expectLaunchModel(relay, DEMO_PROJECT_ID);
  return relay;
}

async function openWorktreeManagement(layout: SceneLayout) {
  const state = history.state;
  onTestFinished(() => history.replaceState(state, ""));
  const navigation = layout === "mobile" ? await openMobileNavigation() : desktopNavigation();
  await navigation.getByRole("button", { name: copy.navigation.openSettings, exact: true }).click();
  await page.getByTestId("settings-worktrees").click();
  await expect.element(page.getByRole("heading", { name: copy.workspace.manageWorktrees })).toBeVisible();
  await page.getByRole("combobox", { name: copy.chat.filterComputers }).selectOptions(DEMO_MAC.deviceId);
  return page.getByRole("main", { name: copy.workspace.manageWorktrees });
}

for (const layout of ["desktop", "mobile"] as const) {
  const mobile = layout === "mobile";
  sceneTest(layout, `${layout} 新会话默认主工作区，工作树列表与高级创建`, async () => {
    const relay = await openWorktreeScene(layout);
    const picker = page.getByTestId("chat-target-worktree");
    await expect.element(picker).toHaveTextContent("主工作区");
    await picker.click();
    const busy = page.getByRole("menuitem", { name: /ui-controls.*使用中/ });
    await expect.element(busy).toBeEnabled();
    await expect.element(page.getByRole("menuitem", { name: /form-layout/ })).toBeEnabled();
    const menu = { settleSelector: ".pwa-chat-target-panel:not([inert])" };
    if (mobile) await captureScene("mobile-worktree-picker", menu);
    else await captureScene("desktop-worktree-picker", menu);

    await busy.click();
    await expect.element(picker).toHaveTextContent("ui-controls");
    const firstInput = page.getByTestId("chat-first-input");
    await firstInput.fill("请继续核对控件状态。");
    await expect.element(page.getByTestId("chat-first-send")).toBeEnabled();
    noStartOrResume(relay);
    await firstInput.fill("");
    await picker.click();
    await page.getByRole("menuitem", { name: "新建工作树" }).click();
    const dialog = page.getByRole("dialog", { name: "新建工作树" });
    await dialog.getByRole("textbox", { name: "工作树名称" }).fill(mobile ? "layout-preview" : "pwa-search");
    await dialog.getByText("高级选项").click();
    const submit = dialog.getByRole("button", { name: "创建并选中" });
    if (mobile) {
      await dialog.getByRole("combobox", { name: "创建方式" }).selectOptions("detached");
      await dialog.getByRole("textbox", { name: "起始提交" }).fill("723ac915e08e");
      await expect.element(dialog.getByRole("checkbox")).not.toBeChecked();
      await expect.element(submit).toBeDisabled();
      await captureScene("mobile-worktree-create");
    } else {
      await dialog.getByRole("textbox", { name: "新分支名称" }).fill("feat/search");
      await expect.element(dialog.getByText("从 main 新建分支 feat/search。")).toBeVisible();
      await expect.element(submit).toBeEnabled();
      await captureScene("desktop-worktree-create");
    }
    noStartOrResume(relay);
  });

  sceneTest(layout, `${layout} 工作树管理分组与删除确认`, async () => {
    const relay = await openWorktreeScene(layout);
    const management = await openWorktreeManagement(layout);
    await expect.element(management.getByRole("heading", { name: EXTRA_PROJECT })).toBeVisible();
    await management.getByRole("button", { name: /ui-controls.*使用中/ }).click();
    await expect.element(management.getByText(RUNNING_PI, { exact: true })).toBeVisible();
    const busyRemove = management.getByRole("button", { name: "删除工作树", exact: true });
    await expect.element(busyRemove).toBeEnabled();
    await busyRemove.click();
    const busyDialog = page.getByRole("dialog", { name: "删除工作树？" });
    await expect.element(busyDialog.getByRole("button", { name: "删除工作树", exact: true })).toBeEnabled();
    await busyDialog.getByRole("button", { name: copy.common.cancel, exact: true }).click();
    await expect.element(busyDialog).not.toBeInTheDocument();
    expect(relay.requests.some(({ type }) => type === "remove_worktree")).toBe(false);
    await page.getByRole("button", { name: /form-layout.*空闲/ }).click();
    await expect.element(management.getByText(RESUMED_PI, { exact: true })).toBeVisible();
    const remove = page.getByRole("button", { name: "删除工作树", exact: true });
    await expect.element(remove).toBeEnabled();
    if (mobile) await captureScene("mobile-worktree-management");
    else await captureScene("desktop-worktree-management");

    await remove.click();
    const dialog = page.getByRole("dialog", { name: "删除工作树？" });
    await expect.element(dialog.getByRole("checkbox", { name: "同时删除本地分支" })).not.toBeChecked();
    await expect.element(dialog.getByRole("button", { name: "删除工作树" })).toBeEnabled();
    noStartOrResume(relay);
    if (mobile) await captureScene("mobile-worktree-remove", { settleSelector: ".pwa-confirm-dialog" });
    else await captureScene("desktop-worktree-remove", { settleSelector: ".pwa-confirm-dialog" });
  });

  sceneTest(layout, `${layout} 工作树读取错误的 Git 排查提示`, async () => {
    const relay = await openWorktreeScene(layout, { list: DEMO_PROJECT_ID });
    const picker = page.getByTestId("chat-target-worktree");
    await picker.click();
    const menu = page.getByRole("menu");
    const status = menu.getByRole("status");
    await expect.element(status).toHaveTextContent(copy.workspace.worktreeGitHelp);
    await expect.poll(() => {
      const title = status.element();
      const range = document.createRange();
      range.selectNodeContents(title);
      return Array.from(range.getClientRects()).every(({ left, right }) => left >= 0 && right <= innerWidth);
    }).toBe(true);
    await expect.element(menu.getByRole("menuitem", { name: "新建工作树" })).toBeDisabled();
    const settle = { settleSelector: ".pwa-chat-target-panel:not([inert])" };
    if (mobile) await captureScene("mobile-worktree-picker-unavailable", settle);
    else await captureScene("desktop-worktree-picker-unavailable", settle);
    await menu.getByRole("menuitem", { name: "主工作区" }).click();
    await expect.element(menu).not.toBeInTheDocument();

    const management = await openWorktreeManagement(layout);
    await expect.element(management.getByRole("status").filter({ hasText: copy.workspace.worktreeGitHelp })).toBeVisible();
    await expect.element(management.getByRole("button", { name: /preview-docs/ })).toBeVisible();
    if (mobile) await captureScene("mobile-worktree-management-unavailable");
    else await captureScene("desktop-worktree-management-unavailable");
    noStartOrResume(relay);
  });

  sceneTest(layout, `${layout} 工作树写入错误的 Git 排查提示`, async () => {
    const relay = await openWorktreeScene(layout, { create: true, remove: true });
    await page.getByTestId("chat-target-worktree").click();
    await page.getByRole("menuitem", { name: "新建工作树" }).click();
    const create = page.getByRole("dialog", { name: "新建工作树" });
    await create.getByRole("textbox", { name: "工作树名称" }).fill("pwa-search");
    if (mobile) await create.getByRole("checkbox").click();
    const submit = create.getByRole("button", { name: "创建并选中" });
    await submit.click();
    await expect.element(create.getByRole("alert")).toHaveTextContent(copy.workspace.worktreeGitHelp);
    await expect.element(submit).toBeDisabled();
    const settle = { settleSelector: ".pwa-confirm-dialog" };
    if (mobile) await captureScene("mobile-worktree-create-unavailable", settle);
    else await captureScene("desktop-worktree-create-unavailable", settle);
    await create.getByRole("button", { name: copy.common.cancel, exact: true }).click();
    await expect.element(create).not.toBeInTheDocument();

    const management = await openWorktreeManagement(layout);
    await management.getByRole("button", { name: /form-layout.*空闲/ }).click();
    await management.getByRole("button", { name: "删除工作树", exact: true }).click();
    const remove = page.getByRole("dialog", { name: "删除工作树？" });
    await remove.getByRole("button", { name: "删除工作树", exact: true }).click();
    await expect.element(remove).not.toBeInTheDocument();
    await expect.element(management.getByRole("alert")).toHaveTextContent(copy.workspace.worktreeGitHelp);
    await expect.element(management.getByRole("button", { name: "刷新工作树", exact: true })).not.toHaveAttribute("aria-disabled", "true");
    if (mobile) await captureScene("mobile-worktree-remove-unavailable");
    else await captureScene("desktop-worktree-remove-unavailable");
    noStartOrResume(relay);
  });
}

for (const layout of ['desktop', 'mobile'] as const) {
  sceneTest(layout, '新会话核对长名称、额度和分支，发送期间保持预览', async () => {
    const mobile = layout === 'mobile';
    const relay = await mountApp(layout, { launchStatus: true, start: 'waiting', dark: mobile });
    relay.publishDiscovery();
    await page.getByTestId('chat-target-computer').click();
    await page.getByTestId('chat-computer').filter({ hasText: DEMO_MAC.nickname! }).click();
    const open = async () => {
      if (mobile) await page.getByRole('button', { name: copy.sessionStatus.title, exact: true }).click();
      const status = page.getByRole(mobile ? 'dialog' : 'complementary', { name: copy.sessionStatus.title });
      await expect.element(status.getByText(/58\.20 CNY/)).toBeVisible();
      await expect.element(status.getByText('Codex · pro')).toBeVisible();
      expect(status.element().querySelector('time')).toBeNull();
      return status;
    };
    const status = await open();
    const model = status.getByText('Atlas Pro · Extended Context Preview', { exact: true });
    await expect.element(model).toHaveAttribute('data-cut');
    noStartOrResume(relay);
    if (mobile) await captureScene('mobile-launch-status', { settleSelector: '.pwa-session-status-drawer' });
    else await captureScene('desktop-launch-status');
    await model.click();
    await expect.element(page.getByRole('tooltip')).toBeVisible();
    if (mobile) {
      const head = status.element().querySelector('.pwa-session-status-head')!;
      await expect.poll(() => page.getByRole('tooltip').element().getBoundingClientRect().top)
        .toBeGreaterThanOrEqual(head.getBoundingClientRect().bottom);
      await captureScene('mobile-launch-full-name');
    } else await captureScene('desktop-launch-full-name');
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
    await expect.element(status).toBeVisible();
    if (mobile) {
      await userEvent.keyboard('{Escape}');
      await expect.element(status).not.toBeInTheDocument();
    }
    await page.getByTestId('chat-first-input').fill('请检查组件目录，列出需要补充的交互状态。');
    await page.getByTestId('chat-first-send').click();
    await expect.poll(() => relay.requests.filter(request => request.type === 'start_slot')).toHaveLength(1);
    await open();
    if (mobile) await captureScene('mobile-launch-sending', { settleSelector: '.pwa-session-status-drawer' });
    else await captureScene('desktop-launch-sending');
  });
}

async function sendDemoFirstMessage(layout: SceneLayout, start: RelaySceneOptions["start"], withFiles = false) {
  const relay = await mountApp(layout, { start });
  relay.publishDiscovery();
  await page.getByTestId("chat-target-computer").click();
  await page.getByTestId("chat-computer").filter({ hasText: DEMO_MAC.nickname! }).click();
  await expect.element(page.getByTestId("chat-target-project")).toHaveTextContent(DEMO_PROJECT);
  await expectLaunchModel(relay, DEMO_PROJECT_ID);
  const text = "请检查组件目录，列出需要补充的交互状态。";
  await page.getByTestId("chat-first-input").fill(text);
  if (withFiles) {
    const data = new DataTransfer();
    data.items.add(new File([(await createDemoImage()).bytes], "布局.png", { type: "image/png" }));
    data.items.add(new File([text], "任务.md", { type: "text/markdown" }));
    page.getByTestId("chat-first-input").element().dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  }
  await page.getByTestId("chat-first-send").click();
  const main = page.getByRole("main");
  await expect.element(main.getByText(text, { exact: true })).toBeVisible();
  await expect.element(main.getByPlaceholder(copy.composer.placeholder)).toHaveValue("");
  await expect.element(main.getByRole("heading", { name: copy.chat.startNew, exact: true })).not.toBeInTheDocument();
  await expect.element(main.getByTestId("chat-target-project")).not.toBeInTheDocument();
  expect(relay.requests.filter(({ type }) => type === "start_slot")).toHaveLength(1);
  if (layout === "desktop" && start === "waiting") await expect.element(main.getByText(copy.sessionStatus.loading, { exact: true })).not.toBeInTheDocument();
  return main;
}

for (const layout of ["desktop", "mobile"] as const) {
  sceneTest(layout, "首发附件在启动气泡里允许逐件移除", async () => {
    await sendDemoFirstMessage(layout, "waiting", true);
    await expect.poll(() => document.querySelector<HTMLImageElement>(".pwa-launch-tiles img")?.naturalWidth).toBeGreaterThan(0);
    expect(document.querySelectorAll(".pwa-launch-tiles button").length).toBeGreaterThan(0);
    if (layout === "mobile") await captureScene("mobile-first-message-attachments");
    else await captureScene("desktop-first-message-attachments");
  });
}

sceneTest("desktop", "首发立即显示气泡、Working 和选中的临时在线会话", async () => {
  const main = await sendDemoFirstMessage("desktop", "waiting");
  await expect.element(main.getByText(copy.timeline.working, { exact: true })).toBeVisible();
  const sessions = desktopNavigation().getByRole("region", { name: copy.chat.sessions, exact: true });
  await expect.element(sessions.getByRole("button", { name: DEMO_PROJECT, exact: true })).toHaveAttribute("aria-current", "true");
  await captureScene("desktop-first-message-launching");
});

sceneTest("mobile", "首发明确失败后在原气泡下显示重试", async () => {
  const main = await sendDemoFirstMessage("mobile", "rejected");
  await expect.element(main.getByText(copy.timeline.deliveryFailed.unavailable, { exact: true })).toBeVisible();
  await expect.element(main.getByRole("button", { name: copy.timeline.deliveryRetry, exact: true })).toBeEnabled();
  await captureScene("mobile-first-message-failed");
});

sceneTest("mobile", "首发启动结果未知时，在原气泡下只提供核对", async () => {
  const main = await sendDemoFirstMessage("mobile", "unconfirmed");
  await expect.element(main.getByText(copy.timeline.launchUnconfirmed, { exact: true })).toBeVisible();
  await expect.element(main.getByRole("button", { name: copy.timeline.deliveryCheck, exact: true })).toBeEnabled();
  await expect.element(main.getByRole("button", { name: copy.timeline.deliveryRetry, exact: true })).not.toBeInTheDocument();
  await captureScene("mobile-first-message-unconfirmed");
});

for (const layout of ["desktop", "mobile"] as const) for (const outcome of ["shell", "unknown"] as const) {
  sceneTest(layout, `首发环境结果留在原气泡：${outcome}`, async () => {
    const code = outcome === "unknown" ? "slot_unknown" : layout === "desktop" ? "shell_init_failed" : "shell_init_timeout";
    const main = await sendDemoFirstMessage(layout, code, true);
    await expect.element(main.getByText(copy.controlErrors[code], { exact: true })).toBeVisible();
    await expect.element(main.getByRole("group", { name: "任务.md", exact: true })).toBeVisible();
    await expect.element(main.getByRole("button", { name: copy.timeline.deliveryCheck, exact: true })).not.toBeInTheDocument();
    const retry = main.getByRole("button", { name: copy.timeline.deliveryRetry, exact: true });
    if (outcome === "shell") {
      await expect.element(retry).toBeEnabled();
      if (layout === "desktop") await captureScene("desktop-first-message-shell-failed");
      else await captureScene("mobile-first-message-shell-timeout");
    } else {
      await expect.element(retry).not.toBeInTheDocument();
      if (layout === "desktop") await captureScene("desktop-first-message-slot-unknown");
      else await captureScene("mobile-first-message-slot-unknown");
    }
  });
}

sceneTest("desktop", "新会话的模型面板从所选项目读取模型并内嵌在输入卡顶部", async () => {
  const relay = await mountApp("desktop");
  relay.publishDiscovery();
  await page.getByTestId("chat-target-computer").click();
  await page.getByTestId("chat-computer").filter({ hasText: DEMO_MAC.nickname! }).click();
  await expectLaunchModel(relay, DEMO_PROJECT_ID);
  const { name, thinking_level } = DEMO_LAUNCH_MODEL;
  await page.getByRole("button", { name: copy.commands.modelChipLabel(name, thinking_level), exact: true }).click();
  const panel = page.getByRole("region", { name: copy.commands.modelSettings, exact: true });
  await panel.getByRole("button", { name: new RegExp(`^${copy.commands.changeModel}`) }).click();
  const modelList = panel.getByRole("group", { name: copy.commands.changeModel, exact: true });
  await expect.element(modelList.getByRole("button", { name: new RegExp(DEMO_LAUNCH_ALTERNATIVE.name) })).toBeEnabled();
  noStartOrResume(relay);
  await captureScene("desktop-new-session-models", { settleSelector: '[data-composer-inline-panel="open"]' });
});

for (const layout of ["desktop", "mobile"] as const) {
  sceneTest(layout, "失效默认隐藏草稿；手动恢复后可用单星保存新组合", async () => {
    const mobile = layout === "mobile";
    const projectDefault = { groupId: null, provider: "local", modelId: "Atlas Experimental International Preview", thinkingLevel: "high" } as const;
    const draft = "请核对异常登录案例，暂不发送。";
    const relay = await mountApp(layout, { projectDefault, draft, dark: mobile, extraLarge: mobile });
    relay.publishDiscovery();
    await page.getByTestId("chat-target-computer").click();
    await page.getByTestId("chat-computer").filter({ hasText: DEMO_MAC.nickname! }).click();

    const input = page.getByTestId("chat-first-input");
    const send = page.getByTestId("chat-first-send");
    const warning = page.getByText("默认模型不可用，请切换模型", { exact: true });
    await expect.element(warning).toBeVisible();
    expect(warning.element().scrollWidth).toBeLessThanOrEqual(warning.element().clientWidth);
    await expect.element(input).not.toBeVisible();
    await expect.element(input).toHaveValue("");
    await expect.element(send).toBeDisabled();
    input.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    (send.element() as HTMLButtonElement).click();
    noStartOrResume(relay);
    if (mobile) await captureScene("mobile-project-default-unavailable");
    else await captureScene("desktop-project-default-unavailable");

    await page.getByRole("button", { name: /^模型与思考设置.*Atlas Experimental/ }).click();
    const panel = page.getByRole("region", { name: copy.commands.modelSettings, exact: true });
    const models = panel.getByRole("group", { name: copy.commands.changeModel, exact: true });
    await expect.element(models.getByRole("button", { name: /Atlas Experimental.*默认模型不可用/ })).toBeDisabled();
    await expect.element(panel.getByRole("button", { name: /项目默认/ })).not.toBeInTheDocument();
    await models.getByRole("button", { name: /^Atlas Pro/ }).click();
    await expect.element(input).toHaveValue(draft);
    await expect.element(input).not.toHaveAttribute("readonly");
    await expect.element(send).toBeEnabled();
    await expect.element(models).not.toBeInTheDocument();
    await expect.element(panel.getByRole("slider", { name: "思考级别" })).toHaveAttribute("aria-valuetext", "high");
    noStartOrResume(relay);
    const star = panel.getByRole("button", { name: "设为项目默认", exact: true });
    await expect.element(star).toHaveAttribute("aria-pressed", "false");
    const saves = () => relay.requests.flatMap(request => request.type === "provider_manage" && request.operation.kind === "save_default" ? [request.operation] : []);
    expect(saves()).toEqual([]);
    await star.click();
    const saved = panel.getByRole("button", { name: "已设为项目默认", exact: true });
    await expect.element(saved).toHaveAttribute("aria-pressed", "true");
    expect(panel.getByRole("button", { name: /项目默认/ }).elements()).toHaveLength(1);
    if (mobile) await captureScene("mobile-project-default-saved");
    else await captureScene("desktop-project-default-saved");
    await saved.click();
    expect(saves()).toMatchObject([{ revision: "a".repeat(64), choice: { groupId: null, provider: "demo", modelId: "atlas-pro", thinkingLevel: "high" } }]);
    noStartOrResume(relay);
  });
}

sceneTest("mobile", "新会话只展示项目静态命令，窄屏内嵌面板不遮挡顶托盘", async () => {
  const relay = await mountApp("mobile");
  relay.publishDiscovery();
  await page.getByTestId("chat-target-computer").click();
  await page.getByTestId("chat-computer").filter({ hasText: DEMO_MAC.nickname! }).click();
  await expectLaunchModel(relay, DEMO_PROJECT_ID);
  await page.getByRole("button", { name: copy.commands.piCommands, exact: true }).click();
  const commands = page.getByRole("region", { name: copy.commands.piCommands, exact: true });
  await expect.element(commands.getByRole("button", { name: `/${DEMO_LAUNCH_PROMPT}`, exact: true })).toBeEnabled();
  await expect.element(commands.getByRole("button", { name: `/${DEMO_LAUNCH_SKILL}`, exact: true })).toBeEnabled();
  await expect.element(commands.getByRole("button", { name: /^\/(new|compact)\b/ })).not.toBeInTheDocument();
  noStartOrResume(relay);
  await captureScene("mobile-new-session-commands", { settleSelector: '[data-composer-inline-panel="open"]' });
});

sceneTest("desktop", "已选电脑没有项目时顶托盘承接空态，不跨电脑回退", async () => {
  const relay = await mountApp("desktop", { projects: "empty" });
  relay.publishDiscovery();
  await page.getByTestId("chat-target-computer").click();
  await page.getByTestId("chat-computer").filter({ hasText: DEMO_MAC.nickname! }).click();
  await expect.element(page.getByTestId("chat-target-computer")).toHaveTextContent(DEMO_MAC.nickname!);
  await expect.element(page.getByTestId("chat-target-project")).toHaveTextContent(copy.chat.noProjects);
  await expect.element(page.getByTestId("chat-first-send")).toBeDisabled();
  noStartOrResume(relay);
  await captureScene("desktop-new-session-no-projects");
});

sceneTest("mobile", "新会话本地附件与文字在选项目时保持，不预先启动或上传", async () => {
  const relay = await mountApp("mobile", { projects: "paged" });
  relay.publishDiscovery();
  const menu = page.getByRole("menu");
  await page.getByTestId("chat-target-computer").click();
  await menu.getByTestId("chat-computer").filter({ hasText: DEMO_MAC.nickname! }).click();
  await expectLaunchModel(relay, DEMO_PROJECT_ID);
  const input = page.getByTestId("chat-first-input");
  const draft = "请结合这份材料检查界面。\n先确认目标，再整批发送。";
  await input.fill(draft);
  const fileName = "交互回归说明.md";
  const markdown = "# 交互回归说明\n\n" + "检查顶托盘与输入卡的交互衔接。\n".repeat(64);
  const data = new DataTransfer();
  data.items.add(new File([markdown], fileName, { type: "text/markdown" }));
  input.element().dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  const attachment = page.getByRole("group", { name: fileName, exact: true });
  await expect.element(attachment).toBeVisible();
  const project = page.getByTestId("chat-target-project");
  await project.click();
  await menu.getByTestId("chat-more-projects").click();
  await menu.getByTestId("chat-project").filter({ hasText: EXTRA_PROJECT }).click();
  await expect.element(project).toHaveTextContent(EXTRA_PROJECT);
  await expect.element(menu).not.toBeInTheDocument();
  await expectLaunchModel(relay, EXTRA_PROJECT_ID);
  await expect.element(input).toHaveValue(draft);
  await expect.element(attachment).toHaveAttribute("data-status", "draft");
  await expect.element(page.getByTestId("chat-first-send")).toBeEnabled();
  noStartOrResume(relay);
  await captureScene("mobile-new-session-attachments");
});

sceneTest("desktop", "三台已配对电脑均离线时显示空态与管理入口", async () => {
  const relay = await mountApp("desktop", { allOffline: true });
  relay.publishDiscovery();
  const main = page.getByRole("main");
  await expect.element(main.getByRole("heading", { level: 1, name: copy.chat.noOnlineComputers })).toBeVisible();
  await expect.element(main.getByText(copy.chat.noOnlineNote, { exact: true })).toBeVisible();
  await expect.element(main.getByTestId("chat-first-send")).toBeDisabled();
  await expect.element(main.getByTestId("chat-target-computer")).not.toBeInTheDocument();
  const manage = main.getByRole("button", { name: copy.chat.manageComputers, exact: true });
  await expect.element(manage).toBeEnabled();
  const entry = desktopNavigation().getByRole("button").filter({ hasText: copy.chat.allComputers });
  await expect.element(entry).toHaveTextContent(copy.chat.computersOnline(0, 3));
  await captureScene("desktop-no-online-computers");
  await manage.click();
  await expect.element(managementPanel("desktop").getByText(DEMO_MAC.nickname!, { exact: true })).toBeVisible();
  noStartOrResume(relay);
});

sceneTest("desktop", "收起侧栏后左上角并排保留展开和新会话按钮", async () => {
  const relay = await mountApp("desktop");
  relay.publishDiscovery();
  await expect.element(page.getByTestId("chat-first-input")).not.toHaveAttribute("readonly");
  await page.getByRole("button", { name: copy.navigation.collapseSidebar, exact: true }).click();
  const expand = page.getByRole("button", { name: copy.navigation.expandSidebar, exact: true });
  const startNew = page.getByRole("button", { name: copy.chat.newSession, exact: true });
  await expect.element(expand).toBeVisible();
  await expect.element(startNew).toBeVisible();
  await expect.element(desktopNavigation()).not.toBeInTheDocument();
  await expect.poll(() => {
    const toggle = expand.element().getBoundingClientRect();
    const button = startNew.element().getBoundingClientRect();
    return Math.abs(toggle.top - button.top) < 1 && toggle.right <= button.left;
  }).toBe(true);
  await captureScene("desktop-sidebar-collapsed");
  await expand.click();
  await expect.element(desktopNavigation()).toBeVisible();
  noStartOrResume(relay);
});

sceneTest("desktop", "会话行菜单提供重命名与置顶，已停止行没有实例操作", async () => {
  const relay = await mountApp("desktop", { slots: [{ ...RUNNING, session_name: RUNNING_PI }, { ...STOPPED, session_name: RESUMED_PI }] });
  const navigation = desktopNavigation();
  await navigation.getByTestId("chat-new").click();
  relay.publishDiscovery();
  const online = navigation.getByTestId("chat-session-row").filter({ hasText: RUNNING_PI });
  const stopped = navigation.getByTestId("chat-session-row").filter({ hasText: RESUMED_PI });
  await expect.element(online).toHaveAttribute("data-liveness", "online");
  await expect.element(stopped).toHaveAttribute("data-liveness", "stopped");

  await expect.element(stopped.getByRole("button", { name: RESUMED_PI, exact: true })).toBeVisible();
  await expect.element(stopped.getByRole("button", { name: copy.chat.sessionActions, exact: true })).toBeVisible();
  expect(stopped.getByRole("button").all()).toHaveLength(2);
  const trigger = online.getByRole("button", { name: copy.chat.sessionActions, exact: true });
  await userEvent.keyboard("{Tab}");
  trigger.element().focus();
  await expect.element(trigger).toHaveFocus();
  await expect.poll(() => getComputedStyle(trigger.element()).opacity).toBe("1");
  await trigger.click();
  const menu = page.getByRole("menu");
  const rename = menu.getByRole("menuitem", { name: copy.chat.renameSession, exact: true });
  await expect.element(rename).toBeVisible();
  await expect.element(menu.getByRole("menuitem", { name: copy.chat.pinSession })).toBeVisible();
  expect(menu.getByRole("menuitem").all()).toHaveLength(2);
  await focusMenuOption(rename.element());
  noStartOrResume(relay);
  expect(relay.requests.some(({ type }) => type === "stop_slot")).toBe(false);
  await captureScene("desktop-session-actions-menu", { settleSelector: ".pwa-peer-menu-panel:not([inert])" });
});

async function openSessionRename(layout: SceneLayout) {
  const relay = await mountApp(layout, { slots: [{ ...RUNNING, session_name: RUNNING_PI }, STOPPED] });
  const initialNavigation = layout === "mobile" ? await openMobileNavigation() : desktopNavigation();
  await initialNavigation.getByTestId("chat-new").click();
  if (layout === "mobile") await expect.element(initialNavigation).not.toBeInTheDocument();
  relay.publishDiscovery();
  const navigation = layout === "mobile" ? await openMobileNavigation() : desktopNavigation();
  const row = navigation.getByTestId("chat-session-row").filter({ hasText: RUNNING_PI });
  const trigger = row.getByRole("button", { name: copy.chat.sessionActions, exact: true });
  await expect.element(trigger).toBeVisible();
  await trigger.click();
  const menu = page.getByRole("menu");
  const rename = menu.getByRole("menuitem", { name: copy.chat.renameSession, exact: true });
  await expect.element(rename).toBeVisible();
  expect(menu.getByRole("menuitem").all()).toHaveLength(2);
  await rename.click();
  const dialog = page.getByRole("dialog", { name: copy.chat.renameSession, exact: true });
  await expect.element(dialog.getByRole("textbox")).toHaveValue(RUNNING_PI);
  noStartOrResume(relay);
  return dialog;
}

sceneTest("desktop", "桌面会话重命名对话框读取 Pi 名称", async () => {
  await openSessionRename("desktop");
  await captureScene("desktop-rename-session", { settleSelector: ".pwa-rename-dialog" });
});

sceneTest("mobile", "手机导航中的会话重命名对话框", async () => {
  await openSessionRename("mobile");
  await captureScene("mobile-rename-session", { settleSelector: ".pwa-rename-dialog" });
});

sceneTest("mobile", "移动导航在同一个列表汇总两台电脑的在线会话与已停止会话", async () => {
  const relay = await mountApp("mobile", {
    slots: [{ ...RUNNING, created_at: 10 }, { ...STOPPED, session_name: RESUMED_PI, created_at: 20 }],
    studioSlots: [{ ...STUDIO_READY, created_at: 30 }],
  });
  const firstDrawer = await openMobileNavigation();
  await firstDrawer.getByTestId("chat-new").click();
  await expect.element(firstDrawer).not.toBeInTheDocument();
  relay.publishDiscovery();
  const drawer = await openMobileNavigation();
  const sessions = drawer.getByRole("region", { name: copy.chat.sessions, exact: true });
  for (const [project, computer] of [[DEMO_PROJECT, DEMO_MAC.nickname!], [STUDIO_PROJECT_NAME, STUDIO_MAC.nickname!]]) {
    const row = sessions.getByTestId("chat-session-row").filter({ has: page.getByRole("button", { name: project, exact: true }) });
    await expect.element(row).toHaveAttribute("data-liveness", "online");
    await expect.element(row.getByRole("button", { name: project, exact: true })).toHaveAttribute("aria-description", computer);
  }
  expect(sessions.getByTestId("chat-session-row").all().map(row => row.element().getAttribute("data-liveness"))).toEqual(["online", "stopped", "online"]);
  await captureScene("mobile-cross-device-navigation", { settleSelector: ".pwa-session-sheet" });
});

for (const layout of ["desktop", "mobile"] as const) {
  for (const continuation of ["loading", "failed"] as const) sceneTest(layout, `会话续页 ${continuation}`, async () => {
    const topics = ["整理组件目录", "检查移动端布局", "补充表单校验", "更新界面说明", "复核深色主题", "验证工作树切换"];
    const slots = Array.from({ length: 32 }, (_, index) => ({ ...STOPPED, slot_id: crypto.randomUUID(), session_id: crypto.randomUUID(),
      session_name: `${topics[index % topics.length]} · ${Math.floor(index / topics.length) + 1}`, created_at: 100 - index }));
    const relay = await mountApp(layout, { slots, continuation });
    relay.publishDiscovery();
    const nav = layout === "mobile" ? await openMobileNavigation() : desktopNavigation();
    await expect.poll(() => nav.getByTestId("chat-session-row").all().length).toBe(32);
    const list = nav.element().querySelector<HTMLElement>(".pwa-navigation-scroll")!;
    list.scrollTop = list.scrollHeight;
    await expect.poll(() => {
      list.dispatchEvent(new WheelEvent("wheel", { deltaY: 80, bubbles: true }));
      return relay.requests.some(request => request.type === "list_slots" && request.cursor === "older");
    }).toBe(true);
    await expect.element(nav.getByText(continuation === "failed" ? copy.chat.retrySessions : copy.chat.loadingSessions)).toBeVisible();
    expect(nav.getByTestId("chat-session-row").all()).toHaveLength(32);
    if (continuation === "failed") {
      if (layout === "mobile") await captureScene("mobile-session-page-failed");
      else await captureScene("desktop-session-page-failed");
    } else if (layout === "mobile") await captureScene("mobile-session-page-loading");
    else await captureScene("desktop-session-page-loading");
  });

  sceneTest(layout, "置顶跨电脑汇总，保留已停止会话及取消置顶入口", async () => {
    const mobile = layout === "mobile";
    const relay = await mountApp(layout, {
      slots: [{ ...RUNNING, session_name: RUNNING_PI, created_at: 3 }, { ...STOPPED, session_name: RESUMED_PI, created_at: 1, pinned_at: 9 }],
      studioSlots: [{ ...STUDIO_READY, session_name: "整理设计评审记录", created_at: 2, pinned_at: 8 }],
    });
    const initial = mobile ? await openMobileNavigation() : desktopNavigation();
    await initial.getByTestId("chat-new").click();
    if (mobile) await expect.element(initial).not.toBeInTheDocument();
    relay.publishDiscovery();
    const navigation = mobile ? await openMobileNavigation() : desktopNavigation();
    const group = navigation.getByRole("region", { name: copy.chat.pinnedSessions, exact: true });
    await expect.element(group.getByRole("button", { name: RESUMED_PI })).toBeVisible();
    expect(group.getByTestId("chat-session-row").all()).toHaveLength(2);
    expect(navigation.getByTestId("chat-session-row").all()).toHaveLength(3);
    if (mobile) {
      await group.getByTestId("chat-session-menu").first().click();
      await expect.element(page.getByRole("menuitem", { name: copy.chat.unpinSession })).toBeVisible();
      await captureScene("mobile-pinned-sessions", { settleSelector: ".pwa-peer-menu-panel:not([inert])" });
    } else await captureScene("desktop-pinned-sessions");
    noStartOrResume(relay);
  });

  sceneTest(layout, "置顶请求在途时已经换位，同条防重复且保留重命名", async () => {
    const mobile = layout === "mobile";
    const relay = await mountApp(layout, {
      slots: [{ ...RUNNING, session_name: RUNNING_PI, created_at: 3 }, { ...STOPPED, session_name: RESUMED_PI, created_at: 1 }],
      studioSlots: [{ ...STUDIO_READY, session_name: "整理设计评审记录", created_at: 2 }],
      pin: "waiting",
    });
    const initial = mobile ? await openMobileNavigation() : desktopNavigation();
    await initial.getByTestId("chat-new").click();
    if (mobile) await expect.element(initial).not.toBeInTheDocument();
    relay.publishDiscovery();
    const navigation = mobile ? await openMobileNavigation() : desktopNavigation();
    const target = navigation.getByTestId("chat-session-row").filter({ hasText: RESUMED_PI });
    await target.getByTestId("chat-session-menu").click();
    await page.getByRole("menuitem", { name: copy.chat.pinSession, exact: true }).click();
    const pinned = navigation.getByRole("region", { name: copy.chat.pinnedSessions, exact: true });
    await expect.element(pinned.getByRole("button", { name: RESUMED_PI, exact: true })).toBeVisible();
    expect(relay.requests.filter(({ type }) => type === "set_session_pin")).toHaveLength(1);
    await target.getByTestId("chat-session-menu").click();
    await expect.element(page.getByRole("menuitem", { name: copy.chat.unpinSession, exact: true })).toHaveAttribute("aria-disabled", "true");
    await expect.element(page.getByRole("menuitem", { name: copy.chat.renameSession, exact: true })).toBeEnabled();
    if (mobile) await captureScene("mobile-session-pin-pending", { settleSelector: ".pwa-peer-menu-panel:not([inert])" });
    else await captureScene("desktop-session-pin-pending", { settleSelector: ".pwa-peer-menu-panel:not([inert])" });
    noStartOrResume(relay);
  });

  sceneTest(layout, "筛选后仅列出该电脑的会话，保留主区与新会话目标选择", async () => {
    const relay = await mountApp(layout, { slots: [{ ...RUNNING, session_name: RUNNING_PI }, { ...STOPPED, session_name: RESUMED_PI }], studioSlots: [STUDIO_READY] });
    const mobile = layout === "mobile";
    const navigation = mobile ? await openMobileNavigation() : desktopNavigation();
    await navigation.getByTestId("chat-new").click();
    if (mobile) await expect.element(navigation).not.toBeInTheDocument();
    relay.publishDiscovery();
    const computer = page.getByTestId("chat-target-computer");
    await computer.click();
    await page.getByTestId("chat-computer").filter({ hasText: STUDIO_MAC.nickname! }).click();
    await expectLaunchModel(relay, STUDIO_PROJECT_ID);
    const panel = await openComputerManagement(layout);
    await panel.getByText(DEMO_MAC.nickname!, { exact: true }).click();
    await expect.element(panel).not.toBeInTheDocument();
    const rows = navigation.getByTestId("chat-session-row");
    await expect.element(rows.filter({ hasText: RUNNING_PI })).toBeVisible();
    await expect.element(rows.filter({ hasText: RESUMED_PI })).toBeVisible();
    await expect.element(rows.filter({ hasText: STUDIO_MAC.nickname! })).not.toBeInTheDocument();
    await expect.element(computer).toHaveTextContent(STUDIO_MAC.nickname!);
    const trigger = navigation.getByRole("button", { name: /^Demo Mac/ });
    await expect.element(trigger).toHaveTextContent(copy.devices.status.online);
    if (mobile) await captureScene("mobile-computer-filter");
    else await captureScene("desktop-computer-filter");

    await trigger.click();
    const selected = page.getByRole("button", { name: /^Demo Mac/, pressed: true });
    await expect.element(selected).toBeVisible();
    if (!mobile) await captureScene("desktop-computer-selected", { settleSelector: ".pwa-device-popover" });
    await page.getByRole("dialog").getByText(TRAVEL_MAC.nickname!, { exact: true }).click();
    await expect.element(navigation.getByRole("button", { name: /^Travel Mac/ })).toHaveTextContent(copy.devices.status.offline);
    await navigation.getByTestId("chat-new").click();
    if (mobile) await expect.element(navigation).not.toBeInTheDocument();
    await expect.element(computer).toHaveTextContent(copy.chat.chooseComputer);
    await expect.element(page.getByText(copy.chat.filteredComputerOffline)).toBeVisible();
    await expect.element(page.getByTestId("chat-first-send")).toBeDisabled();
    noStartOrResume(relay);
    if (mobile) await captureScene("mobile-filter-offline-new");
    else await captureScene("desktop-filter-offline-new");
  });
}

sceneTest("desktop", "桌面已配对电脑 Popover 显示在线和离线电脑及配对入口", async () => {
  const relay = await mountApp("desktop");
  relay.publishDiscovery();
  const panel = await openComputerManagement("desktop");
  await expect.element(panel.getByText(DEMO_MAC.nickname!, { exact: true })).toBeVisible();
  await expect.element(panel.getByText(STUDIO_MAC.nickname!, { exact: true })).toBeVisible();
  await expect.element(panel.getByText(TRAVEL_MAC.nickname!, { exact: true })).toBeVisible();
  await expect.element(panel.getByText(copy.devices.status.offline, { exact: true })).toBeVisible();
  await expect.element(panel.getByRole("button", { name: copy.chat.pairComputer, exact: true })).toBeEnabled();
  await captureScene("desktop-computer-management", { settleSelector: ".pwa-device-popover" });
});

sceneTest("mobile", "移动端从导航底部打开已配对电脑管理", async () => {
  const relay = await mountApp("mobile");
  relay.publishDiscovery();
  const panel = await openComputerManagement("mobile");
  await expect.element(panel.getByText(TRAVEL_MAC.nickname!, { exact: true })).toBeVisible();
  await expect.element(panel.getByText(copy.devices.status.offline, { exact: true })).toBeVisible();
  await expect.element(panel.getByRole("button", { name: copy.devices.actionsFor(TRAVEL_MAC.nickname!), exact: true })).toBeVisible();
  await captureScene("mobile-computer-management", { settleSelector: ".pwa-device-drawer" });
});

async function focusMenuOption(item: Element) {
  await userEvent.keyboard("{Home}");
  (item as HTMLElement).focus({ preventScroll: true });
  expect(item.matches(":focus-visible")).toBe(true);
  const visual = getComputedStyle(item, "::before");
  expect([visual.outlineStyle, visual.outlineWidth, visual.outlineOffset]).toEqual(["solid", "2px", "0px"]);
}

sceneTest("mobile", "移动电脑行菜单提供针对该电脑的重命名与删除配对", async () => {
  const relay = await mountApp("mobile");
  relay.publishDiscovery();
  const panel = await openComputerManagement("mobile");
  const computer = TRAVEL_MAC.nickname!;
  const trigger = panel.getByRole("button", { name: copy.devices.actionsFor(computer), exact: true });
  await trigger.click();
  const menu = page.getByRole("menu");
  const rename = menu.getByRole("menuitem", { name: copy.devices.renameLabel(computer), exact: true });
  await expect.element(rename).toBeVisible();
  await expect.element(menu.getByRole("menuitem", { name: copy.devices.removeLabel(computer), exact: true })).toBeVisible();
  await expect.element(panel).toBeVisible();
  await focusMenuOption(rename.element());
  await captureScene("mobile-computer-actions-menu", { settleSelector: ".pwa-peer-menu-panel:not([inert])" });
});

sceneTest("desktop", "从桌面电脑操作菜单打开重命名对话框，预填现有名称", async () => {
  const relay = await mountApp("desktop");
  relay.publishDiscovery();
  const panel = await openComputerManagement("desktop");
  const computer = STUDIO_MAC.nickname!;
  await panel.getByRole("button", { name: copy.devices.actionsFor(computer), exact: true }).click();
  await page.getByRole("menuitem", { name: copy.devices.renameLabel(computer), exact: true }).click();
  const dialog = page.getByRole("dialog", { name: copy.rename.title, exact: true });
  await expect.element(dialog).toHaveAttribute("aria-modal", "true");
  await expect.element(panel).not.toBeInTheDocument();
  const name = dialog.getByRole("textbox", { name: copy.rename.label, exact: true });
  await expect.element(name).toHaveValue(computer);
  await expect.element(name).toHaveFocus();
  await expect.element(dialog.getByRole("button", { name: copy.rename.save, exact: true })).toBeEnabled();
  await captureScene("desktop-rename-computer", { settleSelector: ".pwa-rename-dialog" });
});

sceneTest("mobile", "移动端删除配对先要求确认，取消后仍保留这台电脑", async () => {
  const relay = await mountApp("mobile");
  relay.publishDiscovery();
  const panel = await openComputerManagement("mobile");
  const computer = TRAVEL_MAC.nickname!;
  await panel.getByRole("button", { name: copy.devices.actionsFor(computer), exact: true }).click();
  await page.getByRole("menuitem", { name: copy.devices.removeLabel(computer), exact: true }).click();
  const dialog = page.getByRole("dialog", { name: copy.confirm.removeTitle(computer), exact: true });
  await expect.element(dialog).toHaveAttribute("aria-modal", "true");
  await expect.element(panel).not.toBeInTheDocument();
  await expect.element(dialog.getByText(copy.confirm.removeBody, { exact: true })).toBeVisible();
  await expect.element(dialog.getByRole("button", { name: copy.confirm.removeConfirm, exact: true })).toBeEnabled();
  await captureScene("mobile-remove-pairing-confirm", { settleSelector: ".pwa-confirm-dialog" });
  await dialog.getByRole("button", { name: copy.common.cancel, exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  const navigation = page.getByRole("dialog", { name: /Pi Air.*工作区/ });
  await expect.element(navigation.getByRole("button").filter({ hasText: copy.chat.allComputers })).toHaveTextContent(copy.chat.computersOnline(2, 3));
});

for (const layout of ["desktop", "mobile"] as const) for (const completion of ["fault", "empty"] as const) {
  sceneTest(layout, `会话终态：${completion}`, async () => {
    const mobile = layout === "mobile";
    const relay = await mountApp(layout, { dark: mobile, completion, slots: [{ ...UNKNOWN, session_name: RESUMED_PI }] });
    relay.publishDiscovery();
    const nav = mobile ? await openMobileNavigation() : desktopNavigation();
    await nav.getByRole("button", { name: RESUMED_PI, exact: true }).click();
    const marker = page.getByText(completion === "fault" ? copy.settings.notificationFaultBlocked : copy.settings.notificationEmpty);
    await expect.element(marker).toBeVisible();
    await expect.poll(() => {
      const node = marker.element();
      const { left, top, width, height } = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    }).toBe(true);
    noStartOrResume(relay);
    if (completion === "fault") {
      if (mobile) await captureScene("mobile-completion-fault");
      else await captureScene("desktop-completion-fault");
    } else if (mobile) await captureScene("mobile-completion-empty");
    else await captureScene("desktop-completion-empty");
  });
}

sceneTest("desktop", "电脑离线时仍可阅读本地正文，且不能恢复该会话", async () => {
  const relay = await mountApp("desktop", {}, "offline");
  relay.publishDiscovery();
  const row = page.getByTestId("chat-session-row").filter({ hasText: OFFLINE_TITLE });
  await expect.element(row).toHaveAttribute("data-liveness", "device_offline");
  await row.getByRole("button", { name: OFFLINE_TITLE, exact: true }).click();
  const main = page.getByRole("main");
  await expect.element(main.getByText(OFFLINE_REPLY, { exact: true })).toBeVisible();
  await expect.element(main.getByPlaceholder(copy.composer.readOnlyPlaceholder)).toBeDisabled();
  await expect.element(row.getByTestId("chat-session-menu")).not.toBeInTheDocument();
  noStartOrResume(relay);
  await captureScene("desktop-offline-session-reading");
});
