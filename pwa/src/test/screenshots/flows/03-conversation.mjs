import { expect } from "playwright/test";
import { CONVERSATION_FOLLOWUPS, CONVERSATION_QUESTION, CONVERSATION_REPLY_CHUNKS, CONVERSATION_THINKING_TITLE } from "../shared/conversation-data.ts";
import { DEMO_TITLE, DEMO_TOOL_PATH } from "../shared/demo-data.ts";

export async function runConversation({ page, url, layout, step }) {
  const mobile = layout === "mobile";
  const action = (locator) => mobile ? locator.tap() : locator.click();
  const main = page.locator(".pwa-main");
  const composer = main.getByPlaceholder("向 Pi 发送消息…", { exact: true });
  const messageList = main.locator(".pwa-message-list");
  const process = messageList.locator(".pwa-process-group");
  const processHead = process.locator(".pwa-process-head");
  const working = messageList.locator(".pwa-turn-activity[data-working]");
  const advanceOutput = () => page.evaluate(() => window.__pwaRecording.advanceConversation());
  const reply = messageList.locator(".pwa-message.assistant.partial");
  const stop = main.getByRole("button", { name: "停止当前任务", exact: true });
  const queue = main.getByRole("region", { name: "排队的消息", exact: true });
  const queueToggle = (count) => main.getByRole("button", { name: new RegExp(`^排队\\s*${count}\\s*条`) });
  const scrollGeometry = () => messageList.evaluate(({ clientHeight, scrollHeight, scrollTop }) => ({ clientHeight, scrollHeight, scrollTop }));
  const withdraw = (text) => queue.getByRole("article").filter({ has: page.getByText(text, { exact: true }) })
    .getByRole("button", { name: /^撤回编辑/ });
  const commands = page.getByRole("region", { name: "Pi 命令", exact: true });
  const modelChip = main.getByRole("button", { name: /^模型与思考设置，当前 Atlas Pro/ });
  const modelSettings = page.getByRole("region", { name: "模型与思考", exact: true });
  const models = modelSettings.getByRole("group", { name: "切换模型", exact: true });
  const thinking = modelSettings.getByRole("slider", { name: "思考级别", exact: true });
  const audit = () => page.evaluate(() => window.__pwaRecording.snapshot());
  const send = async (text) => {
    await composer.fill(text);
    await action(main.getByRole("button", { name: "发送消息", exact: true }));
    await expect(composer).toHaveValue("");
  };

  await step("打开在线空会话", async () => {
    await page.goto(url);
    const title = mobile ? main.locator(".pwa-session-trigger") : main.locator(".pwa-title-bar").getByRole("heading", { level: 1 });
    await expect(title).toContainText(DEMO_TITLE);
    await expect(main.getByRole("heading", { name: "开始新会话", exact: true })).toBeVisible();
    await expect(main.getByRole("button", { name: "Pi 命令", exact: true })).toBeEnabled();
    await expect(composer).toBeEditable();
    await expect(process).toHaveCount(0);
    await expect(queue).toHaveCount(0);
  });
  await step("发送第一条消息，等待首包时显示 Working", async () => {
    await send(CONVERSATION_QUESTION);
    await expect(messageList.locator(".pwa-message.user:not(.pending)")).toContainText(CONVERSATION_QUESTION);
    await expect(working).toBeVisible();
    await expect(process).toHaveCount(0);
  });
  await step("首包显示思考，交接自 Working", async () => {
    await advanceOutput();
    await expect(processHead).toHaveAttribute("aria-expanded", "false");
    await expect(processHead).toContainText(CONVERSATION_THINKING_TITLE);
  });
  await step("思考接到工具，过程组保持折叠", async () => {
    await advanceOutput();
    await expect(process).toHaveCount(1);
    await expect(processHead).toHaveAttribute("aria-expanded", "false");
    await expect(processHead).toContainText(DEMO_TOOL_PATH);
    await expect(working).toHaveCount(0);
    await expect(process.locator(".pwa-process-details")).toHaveCount(0);
    await expect(reply).toHaveCount(0);
    await expect(stop).toBeEnabled();
  });
  await step("手动展开过程组，查看运行工具明细", async () => {
    await action(processHead);
    await expect(processHead).toHaveAttribute("aria-expanded", "true");
    await expect(process.locator('.pwa-tool-card[data-tool-status="running"]').getByRole("button", { name: DEMO_TOOL_PATH })).toBeVisible();
  });
  await step("开始流式回复，过程组保持手动展开", async () => {
    await advanceOutput();
    await expect(reply.getByText(CONVERSATION_REPLY_CHUNKS[0], { exact: true })).toBeVisible();
    await expect(processHead).toHaveAttribute("aria-expanded", "true");
  });
  await step("同一条回复继续增长，手动收起过程组", async () => {
    await expect(reply).toHaveCount(1);
    await expect(reply.getByText(CONVERSATION_REPLY_CHUNKS[1].trim(), { exact: true })).toBeVisible();
    await expect(processHead).toHaveAttribute("aria-expanded", "true");
    await action(processHead);
    await expect(processHead).toHaveAttribute("aria-expanded", "false");
    await expect(process.locator(".pwa-process-details")).toHaveCount(0);
    await expect(stop).toBeEnabled();
  });
  const beforeQueueOpen = await scrollGeometry();
  for (const [index, text] of CONVERSATION_FOLLOWUPS.entries()) {
    await step(`运行中发送第 ${index + 1} 条消息，排队抽屉${index === 0 ? "自动展开" : "保持展开"}`, async () => {
      await send(text);
      await expect(queueToggle(index + 1)).toHaveAttribute("aria-expanded", "true");
      await expect(withdraw(text)).toBeInViewport();
      await expect(messageList.getByText(text, { exact: true })).toHaveCount(0);
      expect(await scrollGeometry()).toEqual(beforeQueueOpen);
    });
  }
  await step("收起并重新展开，聊天仍停在原处", async () => {
    await action(queueToggle(2));
    await expect(queueToggle(2)).toHaveAttribute("aria-expanded", "false");
    await expect(queue).toHaveCount(0);
    expect(await scrollGeometry()).toEqual(beforeQueueOpen);
    await action(queueToggle(2));
    await expect(queueToggle(2)).toHaveAttribute("aria-expanded", "true");
    await expect(withdraw(CONVERSATION_FOLLOWUPS[1])).toBeInViewport();
  });
  await step("撤回第二条排队消息，原文回填输入框", async () => {
    const [kept, withdrawn] = CONVERSATION_FOLLOWUPS;
    await action(withdraw(withdrawn));
    await expect(composer).toHaveValue(withdrawn);
    await expect(queue.getByText(withdrawn, { exact: true })).toHaveCount(0);
    await expect(withdraw(kept)).toBeEnabled();
    await expect(queueToggle(1)).toHaveAttribute("aria-expanded", "true");
    await action(queueToggle(1));
    await expect(queueToggle(1)).toHaveAttribute("aria-expanded", "false");
  });
  await step("清空回填草稿，键入 / 打开 Pi 命令菜单", async () => {
    await composer.fill("");
    await action(composer);
    await composer.press("/");
    await expect(composer).toHaveValue("/");
    await expect(commands.getByRole("button", { name: "/skill:review", exact: true })).toBeEnabled();
    await expect(commands.getByRole("button", { name: /^\/compact/ })).toBeDisabled();
  });
  await step("关闭 Pi 命令面板，打开模型与思考设置", async () => {
    await page.keyboard.press("Escape");
    await expect(commands).toHaveCount(0);
    await action(modelChip);
    await expect(modelSettings.getByRole("button", { name: /^切换模型/ })).toBeEnabled();
    await expect(thinking).toBeVisible();
    await expect(thinking).toHaveAttribute("aria-valuetext", "medium");
  });
  await step("进入模型列表，核对当前模型和可选模型", async () => {
    await action(modelSettings.getByRole("button", { name: /^切换模型/ }));
    await expect(models.getByRole("button", { name: /^Atlas Pro/ })).toHaveAttribute("data-selected", "true");
    await expect(models.getByRole("button", { name: /^Cedar Code/ })).toBeEnabled();
    await expect(thinking).toHaveCount(0);
  });
  await step("返回模型与思考设置，保留原思考级别", async () => {
    await action(models.getByRole("button", { name: "返回", exact: true }));
    await expect(models).toHaveCount(0);
    await expect(thinking).toBeVisible();
    await expect(thinking).toHaveAttribute("aria-valuetext", "medium");
  });

  await step("正文定稿，等待轮次结束前显示 Working", async () => {
    await page.keyboard.press("Escape");
    await expect(modelSettings).toHaveCount(0);
    await advanceOutput();
    await expect(reply).toHaveCount(0);
    await expect(working).toBeVisible();
    await expect(messageList.locator(".pwa-turn-meta")).toHaveCount(0);
  });
  await step("实际轮次结束，Working 交接到完成时间", async () => {
    await advanceOutput();
    await expect(messageList.locator(".pwa-turn-meta time")).toBeVisible();
    await expect(working).toHaveCount(0);
  });
  const compacting = messageList.locator(".pwa-compaction-status");
  const compactionNotice = messageList.locator(".pwa-compaction-notice");
  for (const [outcome, notice] of [["失败", "未能压缩上下文。"], ["取消", "已取消压缩"]]) {
    await step(`开始压缩上下文，等待${outcome}结果`, async () => {
      await advanceOutput();
      await expect(compacting).toBeInViewport();
    });
    await step(`压缩${outcome}，显示真实终态`, async () => {
      await advanceOutput();
      await expect(compactionNotice.filter({ hasText: notice })).toBeInViewport();
      await expect(compacting).toHaveCount(0);
    });
  }

  const protocol = await audit();
  expect(protocol.session.requests).toMatchObject({ user_message: 3, queued_message_clear: 1 });
  for (const type of ["session_hello", "list_commands", "list_models"]) expect(protocol.session.requests[type]).toBeGreaterThan(0);
  expect(protocol.session.responses).toMatchObject({ user_message_started: 1, timeline_event: 5, timeline_partial: 4, compaction_activity: 4 });
  for (const type of ["session_ready", "models_list", "commands_list"]) expect(protocol.session.responses[type]).toBeGreaterThan(0);
  expect(protocol.session.responses.queued_message_state).toBeGreaterThanOrEqual(4);
  expect(protocol.session.responses.user_message_status).toBeGreaterThanOrEqual(4);
  expect(protocol.errors).toEqual([]);
  return protocol;
}
