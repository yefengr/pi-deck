import { expect } from "vitest";
import { page, userEvent } from "vitest/browser";
import { createDemoImage } from "./shared/demo-data";
import { readerDocument } from "./shared/reader-assets";
import { getMessages } from "@/lib/i18n";
import { captureScene, sceneTest, type SceneLayout } from "./scenes";
import {
  API, API_SESSION, SESSION, HISTORY_REPLY, HISTORY_TITLE, LEAF, LIVE_MARKER, LONG_WORKTREE, NO_CACHE_TITLE, READING_LATEST_QUESTION, READING_LATEST_REPLY, RUN_MARKER, SHOP, STOPPED_REPLY, STOPPED_SESSION_ID, STOPPED_SLOT_ID, STOPPED_TITLE, STREAM_MARKER, THINKING_LEVELS,
  UNNAMED_PROJECT, UNNAMED_QUESTION, backgroundConversation, defaultSession, delegationConversation, disconnectComputer, dropNetwork, dropRelay, emitAutoRetry, emitLoginReply, emitQueue, emitStreaming, simulateEarlierHistory, failNextLocalTimelineWrite,
  fastConnectionHints, loginConversation, loginConversationWithFollowups, mountSessionWorkspace, onlineSession, orderConversation, pickSession, ready, readyReadingWindow,
  publishWorking, rejectHeldModelSwitch, replaceDefaultRuntime, replaceDefaultSession, request, requestAttachmentBegin, unnamedConversation, messageWithdrawConversation, WITHDRAW_QUESTION,
} from "./session-fixtures";

const DESKTOP = "desktop";
const MOBILE = "mobile";
const HISTORY_FAILURE_TIMEOUT_MS = 10_000;
const input = () => page.getByPlaceholder("向 Pi 发送消息…");
const commandButton = () => page.getByRole("button", { name: "Pi 命令", exact: true });
const liveReply = () => page.getByText(LIVE_MARKER, { exact: true });
const stopButton = () => page.getByRole("button", { name: "停止当前任务", exact: true });
const sendButton = () => page.getByRole("button", { name: getMessages().composer.send, exact: true });
const offlineEntry = (title: string, container: Pick<typeof page, "getByRole"> = page) => container
  .getByRole("region", { name: getMessages().chat.sessions, exact: true })
  .getByRole("button", { name: title, exact: true });
const historyEntry = (container?: Pick<typeof page, "getByRole">) => offlineEntry(HISTORY_TITLE, container);

async function selectStoppedSession(layout: SceneLayout) {
  if (layout === DESKTOP) {
    const entry = offlineEntry(STOPPED_TITLE);
    await entry.click();
    await expect.element(entry).toHaveAttribute("aria-current", "true");
    return;
  }
  const navigation = page.getByRole("dialog");
  await page.getByRole("button", { name: "打开导航", exact: true }).click();
  await offlineEntry(STOPPED_TITLE, navigation).click();
  await expect.element(navigation).not.toBeInTheDocument();
}

function sessionStarts(relay: Awaited<ReturnType<typeof openLogin>>["relay"]) {
  return relay.requests.filter(({ type }) => type === "start_slot" || type === "resume_slot" || type === "stop_slot");
}

function pasteAttachments(...files: File[]) {
  const data = new DataTransfer();
  files.forEach((file) => data.items.add(file));
  input().element().dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
}

async function openLogin(layout: SceneLayout = DESKTOP, options?: Parameters<typeof mountSessionWorkspace>[1]) {
  const workspace = await mountSessionWorkspace(layout, options);
  const channel = await defaultSession();
  await ready(channel, loginConversation());
  await expect.element(liveReply()).toBeVisible();
  return { ...workspace, channel };
}

for (const layout of [DESKTOP, MOBILE] as const) {
  sceneTest(layout, '命令纯名称：待发模板与选定的重命名命令', async () => {
    const { channel } = await openLogin(layout, { dark: layout === MOBILE });
    await commandButton().click();
    await page.getByRole('button', { name: '/release-notes', exact: true }).click();
    await input().fill('/release-notes 帮我整理一下这次登录超时修复的更新说明。');
    await sendButton().click();
    await expect.element(input()).toHaveValue('');
    expect(channel.frames.find(frame => frame.type === 'user_message')?.text).toMatch(/^\/release-notes /);
    await expect.element(page.getByTitle('/release-notes', { exact: true })).toHaveTextContent(/^release-notes$/);
    await input().click();
    await userEvent.keyboard('/name');
    await page.getByRole('button', { name: /^\/name / }).click();
    await expect.element(input()).toHaveValue('/name ');
    await expect.element(page.getByRole('region', { name: 'Pi 命令', exact: true })).not.toBeInTheDocument();
    await expect.element(page.getByTitle('/name', { exact: true })).toHaveTextContent(/^name$/);
    if (layout === DESKTOP) await captureScene('desktop-command-labels');
    else await captureScene('mobile-command-labels');
  });

  sceneTest(layout, 'W39 草稿行内引用与更换入口', async () => {
    const { channel } = await openLogin(layout, { dark: layout === MOBILE });
    const text = '请检查本次修改，重点看看并发刷新失败时，原有会话的锁能不能正常释放。';
    await input().fill(text);
    await commandButton().click();
    await page.getByRole('button', { name: '/skill:review', exact: true }).click();
    await expect.element(input()).toHaveValue(`/skill:review ${text}`);
    const reference = page.getByRole('button', { name: '技能 · review', exact: true });
    await expect.element(reference).toBeVisible();
    await expect.element(page.getByRole('region', { name: 'Pi 命令', exact: true })).not.toBeInTheDocument();
    if (layout === DESKTOP) await captureScene('desktop-draft-reference');
    else await captureScene('mobile-draft-reference');
    await reference.click();
    await expect.element(page.getByRole('button', { name: '更换引用' })).toBeVisible();
    await expect.element(page.getByRole('button', { name: '移除引用' })).toBeVisible();
    if (layout === DESKTOP) await captureScene('desktop-draft-details', { settleSelector: '.pwa-skill-modal .pwa-confirm-dialog' });
    else await captureScene('mobile-draft-details', { settleSelector: '.pwa-skill-modal .pwa-confirm-dialog' });
    await userEvent.keyboard('{Escape}');
    await expect.element(reference).toHaveFocus();
    await sendButton().click();
    await expect.element(input()).toHaveValue('');
    expect(channel.frames.filter(frame => frame.type === 'user_message')).toEqual([expect.objectContaining({ text: `/skill:review ${text}` })]);
    await expect.element(page.getByTitle('/skill:review', { exact: true })).toBeVisible();
    if (layout === DESKTOP) await captureScene('desktop-pending-skill');
    else await captureScene('mobile-pending-skill');
  });

  sceneTest(layout, "W39 正式技能引用与只读详情", async () => {
    await mountSessionWorkspace(layout, { history: false, dark: layout === MOBILE });
    const events = loginConversation();
    const user = events[0];
    if (user.kind !== "user") throw new Error("expected a question");
    events[0] = { ...user, skill_ref: true, blocks: [{ type: "text", text: "/skill:review 帮我排查登录接口超时，检查会话锁的释放路径。" }] };
    await ready(await defaultSession(), events);
    await expect.element(liveReply()).toBeVisible();
    const trigger = page.getByRole("button", { name: "查看 review 的完整描述" });
    await expect.element(trigger).toBeVisible();
    trigger.element().scrollIntoView({ block: "center" });
    if (layout === DESKTOP) await captureScene("desktop-skill-message");
    else await captureScene("mobile-skill-message");
    await trigger.click();
    const detail = page.getByRole("dialog", { name: "review" });
    await expect.element(detail).toHaveTextContent("审查当前代码变更");
    await expect.element(detail.getByRole("button", { name: "使用技能" })).not.toBeInTheDocument();
    if (layout === DESKTOP) await captureScene("desktop-sent-skill-details", { settleSelector: ".pwa-skill-modal .pwa-confirm-dialog" });
    else await captureScene("mobile-sent-skill-details", { settleSelector: ".pwa-skill-modal .pwa-confirm-dialog" });
    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveFocus();
  });

  sceneTest(layout, `${layout} 从中间一条正式消息进入撤回编辑确认`, async () => {
    await mountSessionWorkspace(layout, { history: false, dark: layout === MOBILE });
    const channel = await defaultSession();
    await ready(channel, messageWithdrawConversation());
    if (layout === MOBILE) channel.emit({ protocol_version: 2, type: "execution_state", session_id: SESSION, leaf_id: LEAF, group_id: "running-demo", background_active: false });
    const trigger = page.getByText(WITHDRAW_QUESTION, { exact: true });
    await expect.element(trigger).toBeVisible();
    const row = trigger.element().closest<HTMLElement>(".pwa-user-row")!;
    row.scrollIntoView({ block: "center" });
    const button = page.elementLocator(row).getByRole("button", { name: "撤回编辑", exact: true });
    await expect.element(button).toBeEnabled();
    if (layout === DESKTOP) await trigger.hover();
    if (layout === DESKTOP) await captureScene("desktop-message-withdraw-action");
    else await captureScene("mobile-message-withdraw-action");
    await button.click();
    const dialog = page.getByRole("dialog", { name: "撤回这条消息并编辑？" });
    const confirm = dialog.getByRole("button", { name: "撤回编辑", exact: true });
    await expect.element(confirm).toBeVisible();
    const runningNotice = dialog.getByText(/正在运行的任务会先停止/);
    if (layout === DESKTOP) {
      await captureScene("desktop-message-withdraw-confirm", { settleSelector: ".pwa-confirm-dialog" });
      // 桌面保留原有的空闲确认图，再模拟确认时任务已开始运行。
      channel.emit({ protocol_version: 2, type: "execution_state", session_id: SESSION, leaf_id: LEAF, group_id: "running-demo", background_active: false });
    } else {
      await expect.element(runningNotice).toBeVisible();
      await captureScene("mobile-message-withdraw-confirm", { settleSelector: ".pwa-confirm-dialog" });
    }
    await expect.element(runningNotice).toBeVisible();
    await confirm.click();
    const withdraw = await request(channel, "session_message_withdraw");
    const reply = { protocol_version: 2, type: "action_ok", action: withdraw.type, in_reply_to: withdraw.id,
      target_channel_id: withdraw.channel_id, session_id: withdraw.session_id, message_id: withdraw.message_id } as const;
    channel.emit({ ...reply, phase: "accepted" });
    await expect.poll(() => document.querySelector(".pwa-confirm-dialog")).toBeNull();
    await expect.element(page.getByText("正在撤回消息…", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "正在停止当前任务", exact: true })).toBeDisabled();
    if (layout === DESKTOP) await captureScene("desktop-message-withdraw-pending");
    else await captureScene("mobile-message-withdraw-pending");
    channel.emit({ ...reply, phase: "cancelled" });
    await expect.element(stopButton()).toBeEnabled();
  });
}

const modelButton = () => page.getByRole("button", { name: /^模型与思考设置/ });
const modelPanel = () => page.getByRole("region", { name: "模型与思考", exact: true });
const currentModelButton = (name: string) => modelPanel().getByRole("button", { name: `切换模型 · ${name}`, exact: true });
const modelPanelCapture = { settleSelector: '[data-composer-inline-panel="open"]' };
const thinkingSlider = () => modelPanel().getByRole("slider", { name: "思考级别", exact: true });
const modelList = () => modelPanel().getByRole("group", { name: "切换模型", exact: true });

async function openModelView(expanded = false) {
  await expect.element(modelButton()).toBeEnabled();
  await modelButton().click();
  if (expanded) await modelPanel().getByRole("button", { name: /^切换模型/ }).click();
}

async function closeOverlay() {
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelector(".pwa-composer-panel-slot")).toBeNull();
}

sceneTest(DESKTOP, "initialization and empty conversation", async () => {
  await mountSessionWorkspace(DESKTOP, { history: false });
  const channel = await defaultSession();
  await expect.element(page.getByText("正在加载…", { exact: true })).toBeInTheDocument();
  await expect.poll(() => document.querySelectorAll(".pwa-skeleton-rows .pwa-skeleton").length).toBe(3);
  await captureScene("desktop-session-loading");

  await ready(channel);
  await expect.element(page.getByRole("heading", { name: "开始新会话", exact: true })).toHaveClass("pwa-sr-only");
  await expect.element(page.getByRole("button", { name: /模型与思考设置，当前 Atlas Pro/ })).toBeVisible();
  await captureScene("desktop-empty-session");
});

sceneTest(MOBILE, "空热会话在窄屏沿用新会话空态", async () => {
  await mountSessionWorkspace(MOBILE, { history: false });
  await ready(await defaultSession());
  await expect.element(page.getByRole("heading", { name: "开始新会话", exact: true })).toHaveClass("pwa-sr-only");
  await expect.element(input()).toBeEnabled();
  await expect.element(page.getByTestId("chat-target-project")).not.toBeInTheDocument();
  await captureScene("mobile-empty-session");
});

async function openUnnamedSession(layout: SceneLayout) {
  await mountSessionWorkspace(layout, { unnamed: true, history: false });
  await ready(await defaultSession(), unnamedConversation());
  const messages = getMessages();
  if (layout === DESKTOP) await expect.element(page.getByRole("heading", { level: 1, name: UNNAMED_PROJECT, exact: true })).toBeVisible();
  else {
    const trigger = page.getByRole("button", { name: messages.navigation.open, exact: true });
    await expect.element(trigger).toHaveAttribute("title", UNNAMED_PROJECT);
    await trigger.click();
  }
  const navigation = layout === DESKTOP ? page.getByRole("complementary", { name: messages.navigation.workspaceNavigation }) : page.getByRole("dialog");
  const preview = navigation.getByRole("region", { name: messages.chat.sessions, exact: true })
    .getByRole("button", { name: UNNAMED_QUESTION, exact: true });
  await expect.element(preview).toHaveAttribute("aria-current", "true");
  const label = preview.element().querySelector(".pwa-chat-session-copy > strong")!;
  expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
  expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
}

sceneTest(DESKTOP, "桌面未命名会话的顶栏显示项目名，侧栏省略首条正文", async () => {
  await openUnnamedSession(DESKTOP);
  await captureScene("desktop-unnamed-session");
});

sceneTest(MOBILE, "窄屏未命名会话的顶栏显示项目名，导航省略首条正文", async () => {
  await openUnnamedSession(MOBILE);
  await captureScene("mobile-unnamed-session-navigation", { settleSelector: ".pwa-session-sheet" });
});

const REPLACEMENT_SESSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
async function openRemoteEmptySession(layout: SceneLayout) {
  const { channel } = await openLogin(layout);
  await ready(await replaceDefaultSession(channel, REPLACEMENT_SESSION), [], REPLACEMENT_SESSION);
  await expect.element(page.getByRole("heading", { name: "开始新会话", exact: true })).toHaveClass("pwa-sr-only");
  await expect.element(page.getByText(getMessages().workspace.sessionSwitched, { exact: true })).toBeVisible();
  const list = document.querySelector(".pwa-message-list")!;
  expect(list.scrollHeight).toBe(list.clientHeight);
}

sceneTest(DESKTOP, "桌面 Pi 端切换提示不挤出空态滚动", async () => {
  await openRemoteEmptySession(DESKTOP);
  await captureScene("desktop-remote-empty-session");
});
sceneTest(MOBILE, "窄屏 Pi 端切换提示不挤出空态滚动", async () => {
  await openRemoteEmptySession(MOBILE);
  await captureScene("mobile-remote-empty-session");
});

const workspaceFrame = { protocol_version: 2, type: "workspace_switch", operation_id: "switch-demo", session_id: SESSION,
  leaf_id: LEAF, workspace_name: "login-fix", created: true } as const;
for (const layout of [DESKTOP, MOBILE] as const) {
  sceneTest(layout, `${layout} 工作区切换时暂停发送，握手后交接草稿`, async () => {
    const { channel } = await openLogin(layout, { worktree: "switch" });
    expect(document.querySelector(".pwa-worktree-location")).toBeNull();
    const draft = "请再检查一次并发刷新。";
    await input().fill(draft);
    channel.emit({ ...workspaceFrame, status: "started" });
    const progress = page.getByText(getMessages().workspace.switching, { exact: true });
    await expect.element(progress).toBeVisible();
    await expect.element(commandButton()).toBeDisabled();
    if (layout === DESKTOP) await captureScene("desktop-workspace-switch");
    else await captureScene("mobile-workspace-switch");
    channel.emit({ ...workspaceFrame, status: "completed", target_session_id: REPLACEMENT_SESSION });
    const next = await replaceDefaultSession(channel, REPLACEMENT_SESSION);
    await ready(next, loginConversation().map(event => ({ ...event, session_id: REPLACEMENT_SESSION })), REPLACEMENT_SESSION);
    await expect.element(progress).not.toBeInTheDocument();
    await expect.element(page.getByText(getMessages().workspace.entered("login-fix"), { exact: true })).toBeVisible();
    await expect.element(input()).toHaveValue(draft);
    await expect.element(liveReply()).toBeVisible();
    await expect.poll(() => document.querySelector(".pwa-title-bar .pwa-worktree-name")?.textContent).toBe("login-fix");
    if (layout === DESKTOP) await captureScene("desktop-workspace-draft");
    else await captureScene("mobile-workspace-draft");
  });
  sceneTest(layout, `${layout} 工作区创建成功但迁移失败`, async () => {
    const { channel } = await openLogin(layout);
    await input().fill("保留当前输入，稍后再试。");
    channel.emit({ ...workspaceFrame, status: "started" });
    await expect.element(commandButton()).toBeDisabled();
    channel.emit({ ...workspaceFrame, status: "failed", code: "busy" });
    await expect.element(commandButton()).toBeEnabled();
    await expect.element(page.getByText(/工作树已创建，工作区未切换/)).toBeVisible();
    if (layout === DESKTOP) await captureScene("desktop-workspace-failed");
    else await captureScene("mobile-workspace-failed");
  });
  sceneTest(layout, `${layout} 工作树关联链接位于在线会话开头`, async () => {
    await openLogin(layout, { dark: layout === MOBILE, history: false, offlineSlot: "stopped", worktree: "linked" });
    const source = page.getByRole("button", { name: `${getMessages().workspace.sourceSession} · 商店登录流程优化`, exact: true });
    await expect.element(source).toBeVisible();
    const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
    expect(source.element().parentElement).toBe(list.firstElementChild);
    expect(source.element().parentElement?.nextElementSibling).toBe(list.querySelector(".pwa-user-row"));
    list.scrollTop = 0;
    if (layout === DESKTOP) await captureScene("desktop-worktree-source");
    else await captureScene("mobile-worktree-source");
  });
  sceneTest(layout, `${layout} 工作树关联链接进入已移除的只读历史`, async () => {
    await mountSessionWorkspace(layout, { dark: layout === MOBILE, unnamed: layout === MOBILE, history: false, offlineSlot: "stopped", worktree: "removed" });
    await ready(await defaultSession(), delegationConversation());
    const { workspace, composer } = getMessages();
    const link = page.getByRole("button", { name: `${workspace.viewSession} · ${STOPPED_TITLE}`, exact: true });
    await expect.element(link).toBeVisible();
    expect(link.element().textContent).toBe(STOPPED_TITLE);
    await expect.element(input()).toBeEnabled();
    // 首次接管骨架的列表通过 Web Animations 淡入，不在 CSS 过渡等待范围内。
    if (layout === DESKTOP) await captureScene("desktop-worktree-links", { settleSelector: ".pwa-message-list" });
    else await captureScene("mobile-worktree-links", { settleSelector: ".pwa-message-list" });

    await link.click();
    await expect.element(page.getByText(STOPPED_REPLY, { exact: true })).toBeVisible();
    const sourceName = layout === MOBILE ? workspace.mainSession : SHOP.metadata.name;
    const source = page.getByRole("button", { name: `${workspace.sourceSession} · ${sourceName}`, exact: true });
    await expect.element(source).toBeVisible();
    expect(source.element().textContent).toBe(sourceName);
    await expect.element(page.getByText(workspace.branchPreserved, { exact: true })).toBeVisible();
    await expect.element(page.getByText(workspace.worktreeRemoved, { exact: true })).toBeVisible();
    await expect.element(page.getByPlaceholder(composer.readOnlyPlaceholder)).toBeDisabled();
    await expect.element(input()).not.toBeInTheDocument();
    if (layout === DESKTOP) await captureScene("desktop-worktree-removed");
    else await captureScene("mobile-worktree-removed");
  });
  sceneTest(layout, `${layout} 工作区不可用时仍可阅读历史`, async () => {
    const { relay } = await openLogin(layout, { offlineSlot: "stopped", worktree: "unavailable" });
    await selectStoppedSession(layout);
    await expect.element(page.getByText(STOPPED_REPLY, { exact: true })).toBeVisible();
    await expect.element(page.getByPlaceholder(getMessages().composer.readOnlyPlaceholder)).toBeDisabled();
    expect(sessionStarts(relay)).toEqual([]);
    await expect.element(page.getByText(getMessages().workspace.unavailable, { exact: true })).toBeVisible();
    expect(document.querySelector(".pwa-title-bar .pwa-worktree-name")?.textContent).toBe("login-fix");
    if (layout === DESKTOP) await captureScene("desktop-workspace-unavailable");
    else await captureScene("mobile-workspace-unavailable");
  });
}

sceneTest(DESKTOP, "桌面工作树长名称在最窄侧栏保留首尾", async () => {
  await openLogin(DESKTOP, { dark: true, worktree: "long" });
  const row = onlineSession(SHOP);
  await expect.element(row).toHaveAttribute("aria-description", `工作电脑 · 商店服务 · 工作树 ${LONG_WORKTREE}`);
  await expect.element(page.getByText("fix/session-timeout", { exact: true })).toBeVisible();
  await captureScene("desktop-worktree-label");
});

sceneTest(MOBILE, "窄屏工作树长名称、导航及状态抽屉", async () => {
  await openLogin(MOBILE, { dark: true, worktree: "long" });
  const trigger = page.getByRole("button", { name: "打开导航", exact: true });
  await expect.element(trigger).toHaveAttribute("aria-description", `工作电脑 · 商店服务 · 工作树 ${LONG_WORKTREE}`);
  await captureScene("mobile-worktree-label");
  await trigger.click();
  const row = onlineSession(SHOP, page.getByRole("dialog"));
  await expect.element(row).toHaveAttribute("aria-current", "true");
  await captureScene("mobile-worktree-navigation", { settleSelector: ".pwa-session-sheet" });
  await page.getByRole("button", { name: "关闭导航", exact: true }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "会话状态", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "会话状态", exact: true });
  // 工作树位置已在工作区顶栏说明，状态内容不再另设工作环境块。
  await expect.element(drawer.getByText(LONG_WORKTREE, { exact: true })).not.toBeInTheDocument();
  const branch = drawer.getByText("fix/session-timeout", { exact: true });
  await expect.element(branch).toBeVisible();
  branch.element().scrollIntoView({ block: "center", behavior: "instant" });
  await captureScene("mobile-worktree-details", { settleSelector: ".pwa-session-status-drawer" });
});

for (const layout of [DESKTOP, MOBILE] as const) sceneTest(layout, "发送前不恢复实例，发送后保留历史并允许输入下一条", async () => {
  const { relay, channel } = await openLogin(layout, { offlineSlot: "stopped", resumeResult: "hold", dark: layout === MOBILE });
  await selectStoppedSession(layout);
  const history = page.getByText(STOPPED_REPLY, { exact: true });
  await expect.element(history).toBeVisible();
  await expect.element(page.getByRole("main").getByRole("button", { name: /^(停止实例|恢复会话)$/ })).not.toBeInTheDocument();
  const draft = "请继续检查并发请求的锁释放路径。";
  await input().fill(draft);
  expect(sessionStarts(relay)).toEqual([]);
  await sendButton().click();
  await expect.element(page.getByText(draft, { exact: true })).toBeVisible();
  await expect.poll(() => document.querySelector('.pwa-turn-activity[data-working]')).not.toBeNull();
  await expect.element(history).toBeVisible();
  await expect.element(input()).toHaveValue("");
  await input().fill("再帮我确认重试次数。");
  await expect.element(sendButton()).toBeDisabled();
  expect(sessionStarts(relay)).toEqual([expect.objectContaining({ type: "resume_slot", slot_id: STOPPED_SLOT_ID, session_id: STOPPED_SESSION_ID })]);
  expect(channel.frames.some(({ type }) => type === "user_message")).toBe(false);
  expect(document.querySelector(".pwa-title-bar .pwa-chat-title-status")).toBeNull();
  if (layout === DESKTOP) await captureScene("desktop-resuming-session");
  else await captureScene("mobile-resuming-session");
});

for (const layout of [DESKTOP, MOBILE] as const) for (const resumeResult of ["rejected", "unconfirmed"] as const) {
  sceneTest(layout, `恢复发送原位处理：${resumeResult}`, async () => {
    await openLogin(layout, { offlineSlot: "stopped", resumeResult });
    await selectStoppedSession(layout);
    await expect.element(page.getByText(STOPPED_REPLY, { exact: true })).toBeVisible();
    const draft = "请继续检查并发请求的锁释放路径。";
    await input().fill(draft);
    await sendButton().click();
    const timeline = getMessages().timeline;
    const action = resumeResult === "rejected" ? timeline.deliveryRetry : timeline.deliveryCheck;
    await expect.element(page.getByRole("button", { name: action, exact: true })).toBeVisible();
    await expect.element(page.getByText(draft, { exact: true })).toBeVisible();
    await expect.element(input()).toHaveValue("");
    if (resumeResult === "rejected") {
      if (layout === DESKTOP) await captureScene("desktop-resume-rejected");
      else await captureScene("mobile-resume-rejected");
    } else if (layout === DESKTOP) await captureScene("desktop-resume-unconfirmed");
    else await captureScene("mobile-resume-unconfirmed");
  });
}

for (const layout of [DESKTOP, MOBILE] as const) for (const outcome of ["shell", "unknown"] as const) {
  sceneTest(layout, `恢复环境结果留在原气泡：${outcome}`, async () => {
    const resumeResult = outcome === "unknown" ? "slot_unknown" : layout === DESKTOP ? "shell_init_timeout" : "shell_init_failed";
    const { relay, channel } = await openLogin(layout, { offlineSlot: "stopped", resumeResult, dark: layout === MOBILE });
    await selectStoppedSession(layout);
    await expect.element(page.getByText(STOPPED_REPLY, { exact: true })).toBeVisible();
    const draft = "请继续检查并发请求的锁释放路径。";
    await input().fill(draft);
    await sendButton().click();
    const { controlErrors, timeline, queued } = getMessages();
    await expect.element(page.getByText(controlErrors[resumeResult], { exact: true })).toBeVisible();
    await expect.element(page.getByText(draft, { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: timeline.deliveryCheck, exact: true })).not.toBeInTheDocument();
    expect(sessionStarts(relay)).toHaveLength(1);
    expect(channel.frames.some(({ type }) => type === "user_message")).toBe(false);
    const retry = page.getByRole("button", { name: timeline.deliveryRetry, exact: true });
    const restore = page.getByRole("button", { name: queued.restore, exact: true });
    if (outcome === "shell") {
      await expect.element(retry).toBeEnabled();
      await expect.element(restore).toBeEnabled();
      if (layout === DESKTOP) await captureScene("desktop-resume-shell-timeout");
      else await captureScene("mobile-resume-shell-failed");
    } else {
      await expect.element(retry).not.toBeInTheDocument();
      await expect.element(restore).not.toBeInTheDocument();
      if (layout === DESKTOP) await captureScene("desktop-resume-slot-unknown");
      else await captureScene("mobile-resume-slot-unknown");
    }
  });
}

sceneTest(DESKTOP, "desktop conversation and sidebar history", async () => {
  await openLogin();
  await expect.element(historyEntry()).toBeVisible();
  await expect.element(page.getByText("fix/session-timeout", { exact: true })).toBeVisible();
  await captureScene("desktop-conversation");
});

sceneTest(DESKTOP, "desktop dark conversation and session status", async () => {
  await openLogin(DESKTOP, { dark: true });
  await expect.element(historyEntry()).toBeVisible();
  await expect.element(page.getByText("fix/session-timeout", { exact: true })).toBeVisible();
  await expect.element(input()).toBeEnabled();
  expect(document.documentElement.dataset.mantineColorScheme).toBe("dark");
  await captureScene("desktop-conversation-dark");
});

sceneTest(DESKTOP, "shows context nearing capacity in the desktop status card", async () => {
  await openLogin(DESKTOP, { context: { tokens: 192_000, window: 200_000, auto_compact: true, level: "full" } });
  const status = page.getByRole("complementary", { name: getMessages().sessionStatus.title });
  await expect.element(status.getByText(getMessages().sessionStatus.full, { exact: true })).toHaveAttribute("data-level", "full");
  await expect.element(status.getByText("96.0%", { exact: true })).toBeVisible();
  await captureScene("desktop-context-warning");
});

function expectNoHistoryControls(list: HTMLElement) {
  const labels = Array.from(list.querySelectorAll("button"), button => button.getAttribute("aria-label") ?? button.textContent ?? "");
  expect(labels.filter(label => /加载更多|继续向下阅读|重试/.test(label))).toEqual([]);
}

for (const layout of [DESKTOP, MOBILE] as const) {
  sceneTest(layout, `${layout} 较远的回看位置重开后直接显示最新连续正文`, async () => {
    await mountSessionWorkspace(layout, { reading: true });
    await readyReadingWindow(await defaultSession());
    const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
    await expect.element(page.getByText(READING_LATEST_QUESTION, { exact: true })).toBeVisible();
    await expect.poll(() => list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);
    expect(list.textContent).not.toContain("登录接口偶尔会超时，帮我查一下原因并修复。");
    expectNoHistoryControls(list);
    if (layout === DESKTOP) await captureScene("desktop-reading-window");
    else await captureScene("mobile-reading-window");
  });

  sceneTest(layout, `${layout} 上翻历史慢加载只在顶部留白显示图标`, async () => {
    await mountSessionWorkspace(layout, { dark: layout === MOBILE });
    const channel = await defaultSession();
    await readyReadingWindow(channel);
    const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
    await expect.poll(() => list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);
    const requests = simulateEarlierHistory(channel, "slow");
    list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -list.clientHeight }));
    list.scrollTo({ top: 0, behavior: "instant" });
    const first = list.querySelector<HTMLElement>("[data-viewport-row]")!;
    const initialTop = first.getBoundingClientRect().top;
    await expect.poll(() => list.querySelector(".pwa-earlier-loading svg")).not.toBeNull();
    const indicator = list.querySelector<HTMLElement>(".pwa-earlier-loading")!;
    expect(indicator.getBoundingClientRect().bottom).toBeLessThanOrEqual(initialTop);
    expect(first.getBoundingClientRect().top).toBe(initialTop);
    expectNoHistoryControls(list);
    if (layout === DESKTOP) await captureScene("desktop-earlier-loading");
    else await captureScene("mobile-earlier-loading");
    expect(requests()).toHaveLength(1);
  });

  sceneTest(layout, `${layout} 上翻历史首次及三次自动重试失败后只显示文字提示`, async () => {
    await mountSessionWorkspace(layout, { dark: layout === MOBILE });
    const channel = await defaultSession();
    await readyReadingWindow(channel);
    const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
    await expect.poll(() => list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);
    const requests = simulateEarlierHistory(channel, "failed");
    list.scrollTo({ top: 0, behavior: "instant" });
    list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -list.clientHeight }));
    const failure = page.getByText(getMessages().timeline.loadEarlierFailed, { exact: true });
    await expect.element(failure, { timeout: HISTORY_FAILURE_TIMEOUT_MS }).toBeVisible();
    expect(requests()).toHaveLength(4);
    await expect.element(page.getByText(READING_LATEST_REPLY, { exact: true })).toBeInTheDocument();
    await expect.element(commandButton()).toBeEnabled();
    expectNoHistoryControls(list);
    expect(document.querySelector(".pwa-operation-notification")).toBeNull();
    expect(document.querySelector(".pwa-status-error")).toBeNull();
    if (layout === DESKTOP) await captureScene("desktop-earlier-failed");
    else await captureScene("mobile-earlier-failed");
    expect(requests()).toHaveLength(4);
  });
}

sceneTest(DESKTOP, "counts new output without leaving the current reading position", async () => {
  await mountSessionWorkspace(DESKTOP);
  const channel = await defaultSession();
  const events = loginConversationWithFollowups();
  await ready(channel, events);
  await expect.element(liveReply()).toBeInTheDocument();
  const list = document.querySelector<HTMLDivElement>(".pwa-message-list")!;
  await expect.poll(() => list.scrollTop).toBeGreaterThan(list.clientHeight);
  list.scrollTo({ top: 0, behavior: "instant" });
  await expect.element(page.getByRole("button", { name: getMessages().actions.latest, exact: true })).toBeVisible();

  emitLoginReply(channel, events.length + 1, "发布前的冒烟测试也已通过，可以安排灰度发布。");
  const latest = page.getByRole("button", { name: getMessages().actions.newOutput(1), exact: true });
  await expect.element(latest).toBeVisible();
  expect(list.scrollTop).toBe(0);
  await captureScene("desktop-floating-latest");
  await latest.click();
  await expect.poll(() => list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);
});

sceneTest(DESKTOP, "shows a dismissible local error while retaining the conversation", async () => {
  const { channel } = await openLogin();
  await failNextLocalTimelineWrite();
  emitLoginReply(channel, 4, "我又确认了一次：锁等待超时时，客户端可以安全重试。");
  const error = page.getByRole("status").filter({ hasText: "无法更新本地历史。" });
  await expect.element(error).toHaveClass("pwa-status-error");
  await expect.element(liveReply()).toBeVisible();
  await expect.element(input()).toBeEnabled();
  await captureScene("desktop-local-status-error", { settleSelector: ".pwa-status-error" });
  await error.getByRole("button", { name: getMessages().common.dismiss, exact: true }).click();
  await expect.element(error).not.toBeInTheDocument();
});

sceneTest(MOBILE, "mobile-conversation-dark: conversation with touch controls", async () => {
  await openLogin(MOBILE, { dark: true });
  await expect.element(input()).toBeVisible();
  expect(getComputedStyle(input().element()).fontSize).toBe("17px");
  const model = await page.getByRole("button", { name: /^模型与思考设置/ }).findElement();
  expect(model.getBoundingClientRect().height).toBe(44);
  expect(getComputedStyle(model, "::before").borderRadius).toBe("999px");
  await captureScene("mobile-conversation-dark");
});

sceneTest(MOBILE, "mobile conversation status drawer", async () => {
  await openLogin(MOBILE, { dark: true });
  await page.getByRole("button", { name: "会话状态", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "会话状态", exact: true });
  await expect.element(drawer.getByText("fix/session-timeout", { exact: true })).toBeVisible();
  await expect.element(drawer.getByText("42.0%", { exact: true })).toBeVisible();
  await captureScene("mobile-session-status", { settleSelector: ".pwa-session-status-drawer" });
});

sceneTest(MOBILE, "mobile navigation and local history while the Pi is online", async () => {
  await openLogin(MOBILE);
  await page.getByRole("button", { name: "打开导航", exact: true }).click();
  const nav = page.getByRole("dialog");
  await expect.element(nav.getByRole("region", { name: getMessages().chat.sessions, exact: true }).getByRole("button", { name: SHOP.metadata.name, exact: true })).toHaveAttribute("aria-current", "true");
  await expect.element(historyEntry(nav)).toBeVisible();
});

sceneTest(DESKTOP, "saved conversation remains readable with no network", async () => {
  await mountSessionWorkspace(DESKTOP, { offline: true });
  await historyEntry().click();
  await expect.element(page.getByText(HISTORY_REPLY, { exact: true })).toBeVisible();
  await expect.element(page.getByRole("main").getByRole("status").filter({ hasText: getMessages().chat.offline })).toBeVisible();
  await expect.element(historyEntry()).toHaveAttribute("aria-current", "true");
  await expect.element(page.getByPlaceholder("无法发送消息")).toBeDisabled();
});

for (const layout of [DESKTOP, MOBILE] as const) {
  sceneTest(layout, `${layout} 已淘汰的正文在电脑离线时保留入口和回读提示`, async () => {
    await mountSessionWorkspace(layout, { history: false, offline: true, dark: layout === MOBILE, evicted: true });
    await selectStoppedSession(layout);
    await expect.element(page.getByText(getMessages().chat.offlineNoCache, { exact: true })).toBeVisible();
    await expect.element(input()).not.toBeInTheDocument();
    await expect.element(page.getByPlaceholder(getMessages().composer.readOnlyPlaceholder)).toBeDisabled();
    if (layout === DESKTOP) await captureScene("desktop-evicted-offline");
    else await captureScene("mobile-evicted-offline");
  });

  sceneTest(layout, `${layout} 无缓存的普通会话回查失败后可重试`, async () => {
    const { relay } = await openLogin(layout, { offlineSlot: "stopped", history: false, dark: layout === MOBILE, failHistoryOnce: true });
    await selectStoppedSession(layout);
    const retry = page.getByRole("button", { name: getMessages().actions.tryAgain, exact: true });
    await expect.element(retry).toBeVisible();
    await expect.element(page.getByText("无法读取会话历史，请重试。", { exact: true })).toBeVisible();
    await expect.element(input()).not.toHaveAttribute("readonly");
    if (layout === DESKTOP) await captureScene("desktop-history-retry");
    else await captureScene("mobile-history-retry");
    await retry.click();
    await expect.element(page.getByText(STOPPED_REPLY, { exact: true })).toBeVisible();
    await expect.element(retry).not.toBeInTheDocument();
    await expect.element(input()).not.toHaveAttribute("readonly");
    expect(sessionStarts(relay)).toEqual([]);
    if (layout === MOBILE) await captureScene("mobile-stopped-resumable");
  });
}

sceneTest(DESKTOP, "reads the saved conversation of a stopped resumable slot", async () => {
  const { relay } = await openLogin(DESKTOP, { offlineSlot: "stopped" });
  await selectStoppedSession(DESKTOP);
  await expect.element(page.getByText(STOPPED_REPLY, { exact: true })).toBeVisible();
  await expect.element(input()).not.toHaveAttribute("readonly");
  await expect.element(sendButton()).toBeDisabled();
  expect(sessionStarts(relay)).toEqual([]);
  await captureScene("desktop-stopped-resumable");
});

for (const layout of [DESKTOP, MOBILE] as const) sceneTest(layout, "已停止的会话选择本地附件，发送前不启动或上传", async () => {
  const { relay, channel } = await openLogin(layout, { offlineSlot: "stopped", dark: layout === MOBILE });
  await selectStoppedSession(layout);
  await expect.element(page.getByText(STOPPED_REPLY, { exact: true })).toBeVisible();
  const text = "请结合这两份记录继续检查并发请求。";
  await expect.element(page.getByRole("button", { name: getMessages().attachments.add, exact: true })).toBeEnabled();
  await input().fill(text);
  const image = await createDemoImage();
  pasteAttachments(new File([image.bytes], "复现截图.png", { type: "image/png" }), new File([text], "检查记录.md", { type: "text/markdown" }));
  await expect.element(page.getByRole("button", { name: getMessages().attachments.remove("检查记录.md"), exact: true })).toBeVisible();
  await expect.poll(() => document.querySelector<HTMLImageElement>(".pwa-attachment-tile-image")?.naturalWidth).toBeGreaterThan(0);
  await expect.element(sendButton()).toBeEnabled();
  expect(sessionStarts(relay)).toEqual([]);
  expect(channel.frames.some(({ type }) => type === "attachment_status_request" || type === "attachment_begin" || type === "user_message")).toBe(false);
  if (layout === DESKTOP) await captureScene("desktop-stopped-session-attachments");
  else await captureScene("mobile-stopped-session-attachments");
});

sceneTest(DESKTOP, "shows a read-only empty view for an unconfirmed slot without cached history", async () => {
  const { relay } = await openLogin(DESKTOP, { offlineSlot: "unknown" });
  const entry = offlineEntry(NO_CACHE_TITLE);
  await entry.click();
  await expect.element(entry).toHaveAttribute("aria-current", "true");
  await expect.element(page.getByText(getMessages().chat.noCache, { exact: true })).toBeVisible();
  await expect.element(page.getByPlaceholder(getMessages().composer.readOnlyPlaceholder)).toBeDisabled();
  await expect.element(input()).not.toBeInTheDocument();
  expect(sessionStarts(relay)).toEqual([]);
  await captureScene("desktop-offline-no-cache");
});

sceneTest(DESKTOP, "switches to an online session, streams new output, then displays the actual queued messages", async () => {
  await openLogin();
  const channel = await pickSession(API);
  await ready(channel, orderConversation(), API_SESSION);
  await expect.element(page.getByText(RUN_MARKER, { exact: true })).toBeVisible();
  await expect.element(liveReply()).not.toBeInTheDocument();
  await expect.element(stopButton()).toBeEnabled();
  await captureScene("desktop-switch-to-running-pi");

  emitStreaming(channel);
  await expect.element(page.getByText(STREAM_MARKER, { exact: true })).toBeVisible();
  await waitForStreamReveal();
  await captureScene("desktop-streaming-reply");

  const toggle = await showQueue(channel);
  await captureScene("desktop-queued-messages");
  await userEvent.keyboard("{Tab}");
  (toggle.element() as HTMLButtonElement).focus({ preventScroll: true });
  await expect.element(toggle).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(toggle).toHaveFocus();
  expect(toggle.element().matches(":focus-visible")).toBe(true);
  await captureScene("desktop-queued-messages-collapsed");
});

async function waitForStreamReveal() {
  const lastLine = page.getByText("下一步比对重构前后的导出结果。", { exact: true });
  await expect.element(lastLine).toBeVisible();
  await expect.poll(() => lastLine.element().getAnimations({ subtree: true }).length).toBe(0);
}

async function showQueue(channel: Parameters<typeof emitQueue>[0]) {
  emitQueue(channel);
  const toggle = page.getByRole("button", { name: /^排队\s*2\s*条/ });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  const queue = page.getByRole("region", { name: "排队的消息", exact: true });
  await expect.element(queue.getByText("检查 CSV 单元格中的逗号与换行。", { exact: true })).toBeVisible();
  await expect.element(queue.getByRole("button", { name: /^撤回编辑/ }).first()).toBeEnabled();
  return toggle;
}

sceneTest(MOBILE, "the queue opens automatically and can be collapsed on touch", async () => {
  await openLogin(MOBILE, { dark: true });
  await page.getByRole("button", { name: "打开导航", exact: true }).click();
  const channel = await pickSession(API);
  await ready(channel, orderConversation(), API_SESSION);
  await expect.element(stopButton()).toBeEnabled();
  emitStreaming(channel);
  await expect.element(page.getByText(STREAM_MARKER, { exact: true })).toBeVisible();
  await waitForStreamReveal();
  const toggle = await showQueue(channel);
  await captureScene("mobile-queued-messages");
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await captureScene("mobile-queued-messages-collapsed");
});

for (const layout of [DESKTOP, MOBILE] as const) sceneTest(layout, "模型重试提示在排队抽屉之上", async () => {
  await openLogin(layout, { dark: layout === MOBILE });
  if (layout === MOBILE) await page.getByRole("button", { name: "打开导航", exact: true }).click();
  const channel = await pickSession(API);
  await ready(channel, orderConversation(), API_SESSION);
  await showQueue(channel);
  await emitAutoRetry(channel);
  const retry = page.getByRole("button", { name: "取消重试", exact: true });
  await expect.element(retry).toBeEnabled();
  await expect.element(page.getByRole("region", { name: "排队的消息", exact: true })).toBeVisible();
  if (layout === DESKTOP) await captureScene("desktop-queue-retry");
  else await captureScene("mobile-queue-retry");
});

for (const layout of [DESKTOP, MOBILE] as const) sceneTest(layout, "withdrawal preserves new input and offers manual restore", async () => {
  await openLogin(layout);
  if (layout === MOBILE) await page.getByRole("button", { name: "打开导航", exact: true }).click();
  const channel = await pickSession(API);
  await ready(channel, orderConversation(), API_SESSION);
  emitStreaming(channel);
  await waitForStreamReveal();
  await showQueue(channel);
  await page.getByRole("button", { name: /^撤回编辑.*10 万行/ }).click();
  const request = channel.frames.find(frame => frame.type === "queued_message_clear");
  if (!request) throw new Error("未发送撤回请求");
  const text = "另外，保留导出的原始列顺序。";
  await input().fill(text);
  const scope = { protocol_version: 2, session_id: API_SESSION, leaf_id: LEAF } as const;
  channel.emit({ ...scope, type: "queued_message_state", snapshot_id: "3", chunk_index: 0, final: true, items: [] });
  channel.emit({ ...scope, type: "queued_message_result", target_channel_id: channel.channelId,
    in_reply_to: request.id, target_id: request.target_id, status: "cancelled" });
  await expect.element(input()).toHaveValue(text);
  await expect.element(page.getByRole("button", { name: "恢复到输入框", exact: true })).toBeVisible();
  if (layout === DESKTOP) await captureScene("desktop-queue-restore");
  else await captureScene("mobile-queue-restore");
});

sceneTest(DESKTOP, "stopping a running task disables the square button without replacing its icon", async () => {
  await openLogin();
  const channel = await pickSession(API);
  await ready(channel, orderConversation(), API_SESSION);
  await expect.element(page.getByText(RUN_MARKER, { exact: true })).toBeVisible();
  await stopButton().click();
  const stopping = page.getByRole("button", { name: getMessages().composer.stoppingTask, exact: true });
  await expect.element(stopping).toBeDisabled();
  expect(stopping.element().querySelector("svg.lucide-square")).not.toBeNull();
  expect(stopping.element().querySelector(".pwa-spin")).toBeNull();
  await captureScene("desktop-stopping-task");
});

for (const layout of [DESKTOP, MOBILE] as const) {
  sceneTest(layout, "background-only execution stays stoppable after acknowledgement", async () => {
    await mountSessionWorkspace(layout, { dark: layout === MOBILE });
    const channel = await defaultSession();
    await ready(channel, backgroundConversation());
    channel.emit({ type: "execution_state", protocol_version: 2, session_id: SESSION, leaf_id: LEAF, background_active: true });
    await stopButton().click();
    const cancel = await request(channel, "cancel");
    expect(cancel).not.toHaveProperty("group_id");
    channel.emit({ type: "cancelled", protocol_version: 2, target_channel_id: channel.channelId, in_reply_to: cancel.id });
    await expect.element(stopButton()).toBeEnabled();
    if (layout === MOBILE) await captureScene("mobile-background-stop");
    else await captureScene("desktop-background-stop");
  });
}

async function openRunningProcess(layout: SceneLayout) {
  await openLogin(layout, { dark: layout === MOBILE });
  if (layout === MOBILE) await page.getByRole("button", { name: "打开导航", exact: true }).click();
  const channel = await pickSession(API);
  await ready(channel, orderConversation(), API_SESSION);
  await expect.element(page.getByText(RUN_MARKER, { exact: true })).toBeVisible();
  const scope = { protocol_version: 2, type: "timeline_partial", session_id: API_SESSION, leaf_id: LEAF, group_id: "reply-turn" } as const;
  channel.emit({ ...scope, partial_id: "process-read", kind: "tool", tool_call_id: "process-read", tool: "read", status: "running", args: { path: "src/orders/export.ts" } });
  channel.emit({ ...scope, partial_id: "process-command", kind: "tool", tool_call_id: "process-command", tool: "bash", status: "running", args: { command: "pnpm test orders-export" } });
  await expect.poll(() => document.querySelector(".pwa-process-head")?.textContent).toContain("pnpm test orders-export");
  const head = document.querySelector<HTMLButtonElement>(".pwa-process-head")!;
  expect(head.getAttribute("aria-expanded")).toBe("false");
  expect(head.textContent).toContain("+1");
  return async () => {
    const thinking = { ...scope, partial_id: "orders-process:thinking:0", kind: "thinking", status: "delta" } as const;
    const preview = () => document.querySelector(".pwa-thinking-tail");
    channel.emit({ ...thinking, delta: "**核对导出的边界" });
    await expect.poll(() => head.textContent).toContain("核对导出的边界");
    await userEvent.click(head);
    if (layout === DESKTOP) await userEvent.unhover(head);
    head.blur();
    await expect.poll(() => head.getAttribute("aria-expanded")).toBe("true");
    await expect.poll(() => preview()?.textContent).toContain("核对导出的边界");
    const row = preview()!.closest("button")!;
    const rowHeight = row.getBoundingClientRect().height;
    expect(rowHeight).toBeGreaterThan(0);
    channel.emit({ ...thinking, delta: "条件**\n" });
    await expect.poll(() => preview()?.textContent).toContain("核对导出的边界条件");
    channel.emit({ ...thinking, delta: "检查分页和换行，确保 CSV 末尾没有重复记录。" });
    await expect.poll(() => preview()?.textContent).toContain("没有重复记录");
    expect(preview()?.closest("button")).toBe(row);
    expect(row.getBoundingClientRect().height).toBe(rowHeight);
  };
}

sceneTest(DESKTOP, "running process defaults to one row and expands with a thinking preview on desktop", async () => {
  const expandThinking = await openRunningProcess(DESKTOP);
  await captureScene("desktop-running-process-collapsed");
  await expandThinking();
  await expect.poll(() => document.querySelector(".pwa-thinking-tail")?.hasAttribute("data-overflow")).toBe(false);
  await captureScene("desktop-running-thinking-expanded", { settleSelector: ".pwa-process-details" });
});

sceneTest(MOBILE, "running process defaults to one row and expands with a thinking preview on mobile", async () => {
  const expandThinking = await openRunningProcess(MOBILE);
  await captureScene("mobile-running-process-collapsed");
  await expandThinking();
  await expect.poll(() => document.querySelector(".pwa-thinking-tail")?.hasAttribute("data-overflow")).toBe(true);
  await captureScene("mobile-running-thinking-expanded", { settleSelector: ".pwa-process-details" });
});

sceneTest(DESKTOP, "drops the Relay while retaining the timeline and draft", async () => {
  const { relay } = await openLogin();
  const draft = "恢复后再跑一次并发刷新测试。";
  await input().fill(draft);
  fastConnectionHints(true);
  dropRelay(relay);
  await expect.element(page.getByRole("button", { name: "立即重试", exact: true })).toBeVisible();
  await expect.element(page.getByText("无法连接 Relay，正在自动重试…", { exact: true })).toBeVisible();
  await expect.element(liveReply()).toBeVisible();
  await expect.element(input()).toHaveValue(draft);
  await captureScene("desktop-relay-reconnecting");
});

sceneTest(DESKTOP, "当前电脑断线时保留状态卡高度并展示最近确认信息", async () => {
  const { relay } = await openLogin();
  const card = page.getByRole("complementary", { name: getMessages().sessionStatus.title });
  await expect.element(card.getByRole("button", { name: /^用量/ })).toHaveAttribute("aria-expanded", "false");
  await expect.poll(() => card.element().querySelector<HTMLElement>(".pwa-status-size")?.style.height).toBeTruthy();
  await expect.poll(() => card.element().querySelector(".pwa-status-size")?.getAnimations().length).toBe(0);
  const height = card.element().getBoundingClientRect().height;
  disconnectComputer(relay);
  await expect.element(card.getByText(getMessages().sessionStatus.disconnected)).not.toBeInTheDocument();
  await expect.element(card.getByText("42.0%")).toBeVisible();
  await expect.element(card.getByText("Atlas Pro")).toBeVisible();
  await expect.element(card.getByText("fix/session-timeout", { exact: true })).toBeVisible();
  expect(card.element().querySelector("time")?.textContent).toMatch(/^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/);
  await expect.element(liveReply()).toBeVisible();
  await captureScene("desktop-computer-disconnected");
  expect(card.element().getBoundingClientRect().height).toBe(height);
});

sceneTest(MOBILE, "电脑断线后从状态抽屉查看最近确认信息", async () => {
  const { relay } = await openLogin(MOBILE);
  disconnectComputer(relay);
  await page.getByRole("button", { name: "会话状态", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "会话状态", exact: true });
  await expect.element(drawer.getByText(getMessages().sessionStatus.disconnected)).not.toBeInTheDocument();
  await expect.element(drawer.getByText("42.0%")).toBeVisible();
  await expect.element(drawer.getByText("Atlas Pro")).toBeVisible();
  await expect.element(drawer.getByText("12 项测试通过")).toBeVisible();
  expect(drawer.element().querySelector("time")?.textContent).toMatch(/^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/);
  expect(sessionStarts(relay)).toEqual([]);
  await captureScene("mobile-computer-disconnected-status", { settleSelector: ".pwa-session-status-drawer" });
});

for (const layout of [DESKTOP, MOBILE] as const) sceneTest(layout, `${layout} 无本地正文时按会话身份读取状态记录`, async () => {
  const { relay } = await mountSessionWorkspace(layout, { offline: true, evicted: true, offlineSlot: "stopped", statusOnly: true, history: false });
  await selectStoppedSession(layout);
  if (layout === MOBILE) await page.getByRole("button", { name: "会话状态", exact: true }).click();
  const status = layout === DESKTOP ? page.getByRole("complementary", { name: "会话状态", exact: true }) : page.getByRole("dialog", { name: "会话状态", exact: true });
  await expect.element(status.getByText("42.0%")).toBeVisible();
  await expect.element(status.getByText("Atlas Pro")).toBeVisible();
  for (const name of ['API Key · 演示线路', '插画工作室', '68.50 CNY', '3 / 5']) await expect.element(status.getByText(name, { exact: true })).toBeVisible();
  await expect.element(status.getByText("fix/session-timeout")).toBeVisible();
  expect(status.element().querySelector("time")?.textContent).toMatch(/^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/);
  expect(sessionStarts(relay)).toEqual([]);
  if (layout === DESKTOP) await captureScene("desktop-session-status-no-body");
  else await captureScene("mobile-session-status-no-body", { settleSelector: ".pwa-session-status-drawer" });
});

sceneTest(MOBILE, "keeps conversation and draft after the browser goes offline", async () => {
  await openLogin(MOBILE);
  const draft = "也检查一下刷新失败时的提示文案。";
  await input().fill(draft);
  fastConnectionHints(false);
  dropNetwork();
  await expect.element(page.getByText("网络不可用，恢复后自动重新连接", { exact: true })).toBeVisible();
  await expect.element(liveReply()).toBeVisible();
  await expect.element(input()).toHaveValue(draft);
  await expect.element(page.getByRole("button", { name: "发送消息", exact: true })).toBeDisabled();
  await captureScene("mobile-network-offline");
});

for (const layout of [DESKTOP, MOBILE] as const) sceneTest(layout, "同一原生会话换运行代后保留原稿与本地附件", async () => {
  const { relay, channel } = await openLogin(layout, { dark: layout === MOBILE });
  const draft = "请再跑一次并发刷新测试。\n同时确认超时后客户端能重试。";
  const name = "并发刷新测试.md";
  const attachment = page.getByRole("button", { name: getMessages().attachments.remove(name), exact: true });
  await expect.element(page.getByRole("button", { name: getMessages().attachments.add, exact: true })).toBeEnabled();
  await input().fill(draft);
  pasteAttachments(new File([draft], name, { type: "text/markdown" }));
  await expect.element(attachment).toBeVisible();
  const next = await replaceDefaultRuntime(relay);
  expect(next).not.toBe(channel);
  await expect.element(liveReply()).toBeVisible();
  await ready(next);
  await expect.element(input()).toHaveValue(draft);
  await expect.element(attachment).toBeVisible();
  await expect.element(sendButton()).toBeEnabled();
  expect(sessionStarts(relay)).toEqual([]);
  for (const peer of [channel, next]) expect(peer.frames.some(({ type }) => type === "user_message" || type === "attachment_begin")).toBe(false);
  if (layout === DESKTOP) await captureScene("desktop-runtime-replaced-draft");
  else await captureScene("mobile-runtime-replaced-draft");
});

sceneTest(MOBILE, "shows the model's automatic retry countdown and cancel action", async () => {
  const { channel } = await openLogin(MOBILE);
  await emitAutoRetry(channel);
  await expect.element(page.getByText(/^第 2\/3 次自动重试，约 \d+ 秒后$/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "取消重试", exact: true })).toBeEnabled();
  await captureScene("mobile-agent-auto-retry");
});

sceneTest(DESKTOP, "lists slash commands without /new; /compact has its own running line", async () => {
  const { channel } = await openLogin();
  await input().click();
  await userEvent.keyboard("/");
  const menu = page.getByRole("region", { name: "Pi 命令", exact: true });
  await expect.element(menu.getByRole("button", { name: "/skill:review", exact: true })).toBeVisible();
  await expect.element(menu.getByRole("button", { name: /^\/compact/ })).toBeEnabled();
  await expect.element(menu.getByRole("button", { name: /^\/name/ })).toBeEnabled();
  await expect.element(menu.getByRole("button", { name: /^\/reload/ })).toBeEnabled();
  await userEvent.keyboard("{ArrowDown}");
  const skill = menu.getByRole("button", { name: "/skill:review", exact: true });
  (skill.element() as HTMLElement).focus();
  await expect.element(skill).toHaveFocus();
  await captureScene("desktop-slash-commands", { settleSelector: '[data-composer-inline-panel="open"]' });
  await menu.getByRole("button", { name: "查看 review 的完整描述" }).click();
  await captureScene("desktop-skill-description", { settleSelector: ".pwa-skill-modal .pwa-confirm-dialog" });
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog", { name: "review" })).not.toBeInTheDocument();

  await expect.element(menu.getByRole("button", { name: /^\/new\b/ })).not.toBeInTheDocument();
  await menu.getByRole("button", { name: /^\/compact/ }).click();
  await request(channel, "session_compact");
  await expect.element(page.getByText("正在压缩上下文…", { exact: true })).toBeVisible();
  await captureScene("desktop-compact-in-progress");
});

async function focusModelOption() {
  const candidate = await page.getByRole("button", { name: /^Atlas Fast/ }).findElement() as HTMLButtonElement;
  await userEvent.keyboard("{Tab}");
  candidate.focus({ preventScroll: true });
  expect(candidate.matches(":focus-visible")).toBe(true);
  const visual = getComputedStyle(candidate, "::before");
  expect([visual.outlineStyle, visual.outlineWidth, visual.outlineOffset]).toEqual(["solid", "2px", "0px"]);
  const { top, bottom } = candidate.getBoundingClientRect();
  expect(top - candidate.previousElementSibling!.getBoundingClientRect().bottom).toBe(4);
  expect(candidate.nextElementSibling!.getBoundingClientRect().top - bottom).toBe(4);
}

sceneTest(DESKTOP, "opens the inline model picker on desktop", async () => {
  const { channel } = await openLogin(DESKTOP);
  const modelsRequest = await request(channel, "list_models");
  await openModelView(true);
  const models = modelList();
  const selected = models.getByRole("button", { name: /^Atlas Pro/ });
  await expect.element(selected).toHaveAttribute("data-selected", "true");
  await expect.element(selected).toHaveAttribute("title", "Atlas Pro · demo · atlas-pro");
  expect(selected.element().querySelector("small")).toBeNull();
  await focusModelOption();
  await captureScene("desktop-model-picker", { settleSelector: '[data-composer-inline-panel="open"]' });
  await closeOverlay();
  await openModelView();
  const range = thinkingSlider();
  await expect.element(range).toHaveAttribute("aria-valuetext", "medium");
  (range.element() as HTMLInputElement).focus();
  await userEvent.keyboard("{End}");
  await expect.element(range).toHaveFocus();
  await expect.element(range).toHaveAttribute("aria-valuetext", "xhigh");
  expect(await request(channel, "thinking_set")).toMatchObject({ provider: "demo", model_id: "atlas-pro", level: "xhigh" });
  await expect.element(modelButton()).not.toHaveAttribute("aria-busy");
  await captureScene("desktop-thinking-levels", modelPanelCapture);

  await modelPanel().getByRole("button", { name: /^切换模型/ }).click();
  await expect.element(range).not.toBeInTheDocument();
  await modelList().getByRole("button", { name: /^Atlas Fast/ }).click();
  await expect.element(modelPanel()).toBeVisible();
  await expect.element(modelList()).not.toBeInTheDocument();
  await expect.element(range).toHaveAttribute("aria-valuetext", "high");
  await expect.element(range).toHaveAttribute("max", "2");
  expect(await request(channel, "model_set")).toMatchObject({ provider: "demo", model_id: "atlas-fast" });
  await modelPanel().getByRole("button", { name: /^切换模型/ }).click();
  await modelList().getByRole("button", { name: /^Cedar Code/ }).click();
  await expect.element(modelPanel().getByRole("button", { name: /^切换模型.*Cedar Code/ })).toBeVisible();
  await expect.element(range).not.toBeInTheDocument();
  expect(channel.frames.filter(frame => frame.type === "list_models")).toEqual([modelsRequest]);
});

sceneTest(MOBILE, "shows inline slash commands on mobile", async () => {
  await openLogin(MOBILE);
  await commandButton().click();
  const menu = page.getByRole("region", { name: "Pi 命令", exact: true });
  await expect.element(menu.getByRole("button", { name: "/skill:review", exact: true })).toBeVisible();
  await expect.element(menu.getByRole("button", { name: /^\/name/ })).toBeEnabled();
  await expect.element(menu.getByRole("button", { name: /^\/reload/ })).toBeEnabled();
  await expect.element(menu.getByRole("button", { name: /^\/new\b/ })).not.toBeInTheDocument();
  await captureScene("mobile-slash-commands", { settleSelector: '[data-composer-inline-panel="open"]' });
  await menu.getByRole("button", { name: "查看 review 的完整描述" }).click();
  await captureScene("mobile-skill-description", { settleSelector: ".pwa-skill-modal .pwa-confirm-dialog" });
  await page.getByRole("button", { name: "使用技能" }).click();
  await expect.element(input()).toHaveValue("/skill:review ");
});

async function showReloadProgress(layout: SceneLayout) {
  const { channel } = await openLogin(layout);
  const draft = "等重载完，再继续检查并发回归。";
  await input().fill(draft);
  await commandButton().click();
  const menu = page.getByRole("region", { name: "Pi 命令", exact: true });
  await menu.getByRole("button", { name: /^\/reload/ }).click();
  const reload = await request(channel, "session_reload");
  channel.emit({ protocol_version: 2, type: "action_ok", action: "session_reload", phase: "accepted", session_id: reload.session_id,
    in_reply_to: reload.id, target_channel_id: channel.channelId });
  await expect.element(page.getByText(/^正在重载/)).toBeVisible();
  await expect.element(input()).toHaveValue(draft);
  await expect.element(page.getByRole("button", { name: "发送消息", exact: true })).toBeDisabled();
  await expect.element(stopButton()).not.toBeInTheDocument();
}

sceneTest(DESKTOP, "桌面重载会话资源时保留草稿", async () => {
  await showReloadProgress(DESKTOP);
  await captureScene("desktop-session-reload-pending");
});

sceneTest(MOBILE, "窄屏重载会话资源时保留草稿", async () => {
  await showReloadProgress(MOBILE);
  await captureScene("mobile-session-reload-pending");
});

sceneTest(MOBILE, "shows available models and only the listed thinking levels at large text size", async () => {
  const { channel } = await openLogin(MOBILE, { dark: true, textSize: "xlarge" });
  const modelsRequest = await request(channel, "list_models");
  await openModelView(true);
  const models = modelList();
  await expect.element(models.getByRole("button", { name: /^Atlas Pro/ })).toHaveAttribute("data-selected", "true");
  await expect.element(models.getByRole("button", { name: /^Cedar Code/ })).toHaveAttribute("title", "Cedar Code · local · cedar-code");
  await focusModelOption();
  await captureScene("mobile-model-picker", { settleSelector: '[data-composer-inline-panel="open"]' });

  await closeOverlay();
  await openModelView();
  const range = thinkingSlider();
  await expect.element(range).toHaveAttribute("aria-valuetext", "medium");
  expect([...modelPanel().element().querySelectorAll(".pwa-composer-effort-ticks > span")].map((tick) => tick.textContent?.toLowerCase())).toEqual(THINKING_LEVELS);
  expect(channel.frames.filter(frame => frame.type === "list_models")).toEqual([modelsRequest]);
  expect(channel.frames.some(frame => "model_thinking_levels" in frame)).toBe(false);
  (range.element() as HTMLInputElement).focus();
  await userEvent.keyboard("{End}");
  await expect.element(range).toHaveFocus();
  await expect.element(range).toHaveAttribute("aria-valuetext", "xhigh");
  expect(range.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  const current = modelPanel().element().querySelector(".pwa-composer-effort-ticks [data-current] b")!;
  expect(current.getClientRects()).toHaveLength(1);
  await expect.element(modelButton()).not.toHaveAttribute("aria-busy");
  await captureScene("mobile-thinking-levels", modelPanelCapture);
});

async function showModelPickerState(modelOutcome: "loading" | "error", label: string) {
  const { channel } = await openLogin(MOBILE, { modelOutcome });
  await request(channel, "list_models");
  await openModelView(true);
  await expect.element(modelList().getByText(label, { exact: true })).toBeVisible();
  await expect.element(thinkingSlider()).not.toBeInTheDocument();
}

sceneTest(MOBILE, "shows the model picker loading state", async () => {
  await showModelPickerState("loading", "正在加载模型…");
  await captureScene("mobile-model-loading", { settleSelector: '[data-composer-inline-panel="open"]' });
});

sceneTest(MOBILE, "shows the model picker error state", async () => {
  await showModelPickerState("error", "未能加载模型。");
  await captureScene("mobile-model-error", modelPanelCapture);
});

async function startModelSwitch(layout: SceneLayout) {
  const { channel } = await openLogin(layout, { dark: layout === MOBILE, holdModelSwitch: true });
  const initial = await request(channel, "list_models");
  await openModelView(true);
  await expect.element(modelList().getByRole("button", { name: /^Atlas Pro/ })).toHaveAttribute("data-selected", "true");
  await modelList().getByRole("button", { name: /^Atlas Fast/ }).click();
  const change = await request(channel, "model_set");
  expect(change).toMatchObject({ provider: "demo", model_id: "atlas-fast", session_id: SESSION, channel_id: channel.channelId, leaf_id: LEAF });
  expect(channel.frames.filter(frame => frame.type === "list_models")).toEqual([initial]);
  return { channel, change };
}

for (const layout of [DESKTOP, MOBILE] as const) {
  sceneTest(layout, "W39 模型切换在途预览，只有底部模型转圈", async () => {
    const { channel, change } = await startModelSwitch(layout);
    await expect.element(modelList()).not.toBeInTheDocument();
    await expect.element(currentModelButton("Atlas Fast")).toBeVisible();
    await expect.element(thinkingSlider()).toBeEnabled();
    await expect.element(thinkingSlider()).toHaveAttribute("aria-valuetext", "medium");
    await expect.element(thinkingSlider()).toHaveAttribute("max", "2");
    await expect.element(modelButton()).toHaveTextContent("Atlas Fast");
    await expect.element(modelButton()).toHaveAttribute("aria-busy", "true");
    const spinner = modelButton().element().querySelector(".pwa-operation-model-pending");
    expect(spinner).not.toBeNull();
    expect(Array.from(modelButton().element().closest("form")!.querySelectorAll(".pwa-spin"))).toEqual([spinner]);
    if (layout === DESKTOP) await captureScene("desktop-model-pending", modelPanelCapture);
    else await captureScene("mobile-model-pending", modelPanelCapture);
    expect(channel.frames.filter(frame => frame.type === "model_set" || frame.type === "thinking_set" || frame.type === "user_message")).toEqual([change]);
  });

  sceneTest(layout, "W39 模型切换失败，按回读继续使用原模型", async () => {
    const { channel, change } = await startModelSwitch(layout);
    const finishReadback = await rejectHeldModelSwitch(channel, change);
    await expect.element(modelButton()).toHaveAttribute("aria-busy", "true");
    finishReadback("ready");
    await expect.element(page.getByText(getMessages().operationFeedback.modelFallback("Atlas Pro", true), { exact: true })).toBeVisible();
    await expect.element(currentModelButton("Atlas Pro")).toBeVisible();
    await expect.element(modelButton()).toHaveTextContent("Atlas Pro");
    await expect.element(modelButton()).not.toHaveAttribute("aria-busy");
    await expect.element(thinkingSlider()).toHaveAttribute("max", "4");
    if (layout === DESKTOP) await captureScene("desktop-model-fallback", modelPanelCapture);
    else await captureScene("mobile-model-fallback", modelPanelCapture);
    expect(channel.frames.filter(frame => frame.type === "model_set" || frame.type === "thinking_set" || frame.type === "user_message")).toEqual([change]);
    expect(channel.frames.filter(frame => frame.type === "list_models")).toHaveLength(2);
  });

  sceneTest(layout, "W39 模型回读失败，原气泡可重试且不覆盖下一条草稿", async () => {
    const { channel, change } = await startModelSwitch(layout);
    await closeOverlay();
    const first = "请核对并发刷新时的锁释放路径。";
    const draft = "再补一条会话超时的回归用例。";
    await input().fill(first);
    await expect.element(sendButton()).toBeEnabled();
    await sendButton().click();
    await expect.element(input()).toHaveValue("");
    await expect.element(page.getByText(first, { exact: true })).toBeVisible();
    expect(channel.frames.filter(frame => frame.type === "user_message")).toEqual([]);
    const finishReadback = await rejectHeldModelSwitch(channel, change);
    await input().fill(draft);
    await expect.element(input()).toHaveValue(draft);
    finishReadback("error");
    const timeline = getMessages().timeline;
    await expect.element(page.getByRole("status").filter({ hasText: timeline.deliveryFailed.unavailable })).toBeVisible();
    await expect.element(page.getByRole("button", { name: timeline.deliveryRetry, exact: true })).toBeVisible();
    await expect.element(input()).toHaveValue(draft);
    await expect.element(modelButton()).not.toHaveAttribute("aria-busy");
    expect(page.getByText(first, { exact: true }).elements()).toHaveLength(1);
    if (layout === DESKTOP) await captureScene("desktop-send-failed");
    else await captureScene("mobile-send-failed");
    expect(channel.frames.filter(frame => frame.type === "model_set" || frame.type === "thinking_set" || frame.type === "user_message")).toEqual([change]);
    expect(channel.frames.filter(frame => frame.type === "list_models")).toHaveLength(2);
  });
}

for (const layout of [DESKTOP, MOBILE] as const) {
  sceneTest(layout, "图片在上传时保持可见", async () => {
    const { channel } = await openLogin(layout, { dark: layout === DESKTOP, largeText: layout === DESKTOP });
    await expect.element(page.getByRole("button", { name: "添加附件", exact: true })).toBeEnabled();
    const { bytes } = await createDemoImage();
    pasteAttachments(new File([bytes, new Uint8Array(135000)], "布局检查.png", { type: "image/png" }));
    await expect.poll(() => document.querySelector<HTMLImageElement>(".pwa-attachment-tile-image")?.naturalWidth).toBeGreaterThan(0);
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    const { upload, begin } = await requestAttachmentBegin(channel);
    channel.emit({ ...upload, type: "attachment_state", in_reply_to: begin.id, received_bytes: 0, status: "receiving" });
    const chunk = await request(channel, "attachment_chunk");
    channel.emit({ ...upload, type: "attachment_state", in_reply_to: chunk.id, received_bytes: atob(chunk.data_base64).length, status: "receiving" });
    await expect.poll(() => Number(document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"))).toBeGreaterThan(0);
    if (layout === MOBILE) await captureScene("mobile-image-upload");
    else await captureScene("desktop-image-upload");
  });
}

for (const layout of [DESKTOP, MOBILE] as const) sceneTest(layout, "previews attachments, shows upload progress and switches without cancelling", async () => {
  const { channel } = await openLogin(layout);
  await expect.element(page.getByRole("button", { name: "添加附件", exact: true })).toBeEnabled();
  await input().fill("请按这两份材料再检查一次。");
  const samples = Array.from({ length: 16_000 }, (_, index) => `example-${index + 1},${2000 + index}`).join("\n");
  pasteAttachments(
    new File([`request_id,duration_ms\n${samples}\n`], "延迟样本.csv", { type: "text/csv" }),
    new File([readerDocument], "交互回归说明.md", { type: "text/markdown" }),
  );
  await expect.element(page.getByRole("group", { name: "交互回归说明.md", exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
  if (layout === MOBILE) await captureScene("mobile-attachment-preview");

  await page.getByRole("button", { name: "移除 交互回归说明.md", exact: true }).click();
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const { upload, begin } = await requestAttachmentBegin(channel);
  channel.emit({ ...upload, type: "attachment_state", in_reply_to: begin.id, received_bytes: 0, status: "receiving" });
  const chunk = await request(channel, "attachment_chunk");
  channel.emit({ ...upload, type: "attachment_state", in_reply_to: chunk.id, received_bytes: atob(chunk.data_base64).length, status: "receiving" });
  const progress = page.getByRole("progressbar");
  await expect.element(progress).toBeVisible();
  await expect.poll(() => {
    const percent = Number(progress.element().getAttribute("aria-valuenow"));
    return percent > 0 && percent < 100;
  }).toBe(true);
  await expect.element(input()).toHaveValue("");
  await input().fill("另外，帮我对比上周的数据。");
  await expect.element(page.getByText("延迟样本.csv", { exact: true })).toBeVisible();
  if (layout === DESKTOP) return captureScene("desktop-attachment-upload-in-progress");
  await captureScene("mobile-attachment-upload-in-progress");

  await page.getByRole("button", { name: "打开导航", exact: true }).click();
  await onlineSession(API, page.getByRole("dialog")).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(progress).not.toBeInTheDocument();
  expect(channel.frames.some(({ type }) => type === "attachment_cancel")).toBe(false);
}, 12000);

for (const layout of [DESKTOP, MOBILE] as const) sceneTest(layout, "queue upload stays local until submitted", async () => {
  const { channel, relay } = await openLogin(layout);
  publishWorking(relay, SHOP, true);
  channel.emit({ protocol_version: 2, type: "execution_state", session_id: SESSION, leaf_id: LEAF, group_id: "running-demo", background_active: false });
  await expect.element(stopButton()).toBeEnabled();
  await expect.element(page.getByRole("button", { name: "添加附件", exact: true })).toBeEnabled();
  await input().fill("检查这份日志。");
  pasteAttachments(new File([new Uint8Array(160000)], "网关日志.txt", { type: "text/plain" }));
  await expect.element(page.getByRole("group", { name: "网关日志.txt", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const { upload, begin } = await requestAttachmentBegin(channel);
  channel.emit({ ...upload, type: "attachment_state", in_reply_to: begin.id, received_bytes: 0, status: "receiving" });
  const chunk = await request(channel, "attachment_chunk");
  channel.emit({ ...upload, type: "attachment_state", in_reply_to: chunk.id, received_bytes: atob(chunk.data_base64).length, status: "receiving" });
  await input().fill("再看一下重试策略。");
  await expect.poll(() => Number(document.querySelector('.pwa-queued-messages [role="progressbar"]')?.getAttribute("aria-valuenow"))).toBeGreaterThan(0);
  expect(document.querySelector('.pwa-user-row [role="progressbar"]')).toBeNull();
  if (layout === DESKTOP) await captureScene("desktop-queue-upload");
  else await captureScene("mobile-queue-upload");
});

sceneTest(MOBILE, "offers to retry an attachment rejected for insufficient disk space", async () => {
  const { channel } = await openLogin(MOBILE);
  const fileName = "交互回归说明.md";
  const draft = "请根据回归说明再检查一次。";
  const { attachments } = getMessages();
  await expect.element(page.getByRole("button", { name: attachments.add, exact: true })).toBeEnabled();
  await input().fill(draft);
  pasteAttachments(new File([readerDocument], fileName, { type: "text/markdown" }));
  await expect.element(page.getByRole("group", { name: fileName, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const { upload, begin } = await requestAttachmentBegin(channel);
  channel.emit({ ...upload, type: "attachment_error", in_reply_to: begin.id, code: "no_space", retryable: true });
  const failed = page.getByRole("group", { name: `${fileName}，${attachments.noSpace}`, exact: true });
  await expect.element(failed).toHaveAttribute("data-status", "failed");
  await expect.element(failed.getByRole("button", { name: attachments.retry(fileName), exact: true })).toBeEnabled();
  await expect.element(input()).toHaveValue("");
  await input().fill("下一条先记在这里。");
  await captureScene("mobile-attachment-upload-failed");
});

sceneTest(DESKTOP, "distinguishes uncertain delivery from a rejected message", async () => {
  const { channel } = await openLogin();
  for (const [text, outcome] of [
    ["请补充超时后的回退说明。", { status: "unknown_delivery" }],
    ["跑一下会话刷新回归测试。", { status: "rejected", code: "unavailable", retryable: true }],
  ] as const) {
    await input().fill(text);
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    const sent = await request(channel, "user_message");
    expect(sent.text).toBe(text);
    channel.emit({ protocol_version: 2, type: "user_message_status", target_channel_id: channel.channelId,
      in_reply_to: sent.id, session_id: sent.session_id, leaf_id: sent.leaf_id, client_request_id: sent.client_request_id, ...outcome });
  }
  await expect.element(page.getByRole("button", { name: "核对状态", exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "重试发送", exact: true })).toBeVisible();
  await captureScene("desktop-message-delivery-status");
}, 12000);
