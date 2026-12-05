import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { MODEL_THINKING_LEVELS_CAPABILITY } from "@pi-deck/protocol/session";
import { GALLERY_DOCUMENT } from "@/dev/ui-state-fixtures";
import { getMessages } from "@/lib/i18n";
import { captureScene, type SceneLayout } from "./scenes";
import {
  API, API_SESSION, HISTORY_REPLY, HISTORY_TITLE, LIVE_MARKER, RUN_MARKER, SHOP, STREAM_MARKER, THINKING_LEVELS,
  defaultSession, dropNetwork, dropRelay, emitAutoRetry, emitQueue, emitStreaming, fastConnectionHints,
  loginConversation, mountSessionWorkspace, onlineSession, orderConversation, pickSession, ready, request,
} from "./session-fixtures";

const DESKTOP = "desktop";
const MOBILE = "mobile";
const input = () => page.getByPlaceholder("向 Pi 发送消息…");
const commandButton = () => page.getByRole("button", { name: "Pi 命令", exact: true });
const liveReply = () => page.getByText(LIVE_MARKER, { exact: true });
const stopButton = () => page.getByRole("button", { name: "停止当前任务", exact: true });
const historyEntry = (container: Pick<typeof page, "getByRole"> = page) => container
  .getByRole("region", { name: getMessages().chat.offlineSessions, exact: true })
  .getByRole("button", { name: HISTORY_TITLE, exact: true });
const capture = (layout: SceneLayout, name: string) => captureScene("session", layout, name);

async function openLogin(layout: SceneLayout = DESKTOP, options?: Parameters<typeof mountSessionWorkspace>[1]) {
  const workspace = await mountSessionWorkspace(layout, options);
  const channel = await defaultSession();
  await ready(channel, loginConversation());
  await expect.element(liveReply()).toBeVisible();
  return { ...workspace, channel };
}

async function openModelView(name: RegExp) {
  await page.getByRole("button", { name: /^模型与思考设置/ }).click();
  await page.getByRole("menuitem", { name }).click();
}

async function closeOverlay() {
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
}

test("initialization and empty conversation", async () => {
  await mountSessionWorkspace(DESKTOP, { history: false });
  const channel = await defaultSession();
  await expect.element(page.getByText("正在加载…", { exact: true })).toBeInTheDocument();
  await expect.poll(() => document.querySelectorAll(".pwa-skeleton-rows .pwa-skeleton").length).toBe(3);
  await capture(DESKTOP, "session-loading");

  await ready(channel);
  await expect.element(page.getByText("向 Pi 发送消息开始。", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /模型与思考设置，当前 Atlas Pro/ })).toBeVisible();
  await capture(DESKTOP, "empty-session");
});

test("desktop conversation and sidebar history", async () => {
  await openLogin();
  await expect.element(historyEntry()).toBeVisible();
  await expect.element(page.getByText("fix/session-timeout", { exact: true })).toBeVisible();
  await capture(DESKTOP, "conversation");
});

test("mobile conversation and its status drawer", async () => {
  await openLogin(MOBILE, { dark: true });
  await expect.element(input()).toBeVisible();
  await capture(MOBILE, "conversation-dark");

  await page.getByRole("button", { name: "会话状态", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "会话状态", exact: true });
  await expect.element(drawer.getByText("fix/session-timeout", { exact: true })).toBeVisible();
  await expect.element(drawer.getByText("42.0%", { exact: true })).toBeVisible();
  await capture(MOBILE, "session-status");
});

test("mobile navigation and local history while the Pi is online", async () => {
  await openLogin(MOBILE);
  await page.getByRole("button", { name: "打开导航", exact: true }).click();
  const nav = page.getByRole("dialog");
  await expect.element(nav.getByRole("region", { name: getMessages().chat.onlineSessions, exact: true }).getByRole("button", { name: SHOP.metadata.name, exact: true })).toHaveAttribute("aria-current", "true");
  await expect.element(historyEntry(nav)).toBeVisible();
  await capture(MOBILE, "history-list");
});

test("saved conversation remains readable with no network", async () => {
  await mountSessionWorkspace(DESKTOP, { offline: true });
  await historyEntry().click();
  await expect.element(page.getByText(HISTORY_REPLY, { exact: true })).toBeVisible();
  await expect.element(page.getByRole("main").getByRole("status").filter({ hasText: getMessages().chat.offline })).toBeVisible();
  await expect.element(historyEntry()).toHaveAttribute("aria-current", "true");
  await expect.element(page.getByPlaceholder("无法发送消息")).toBeDisabled();
  await capture(DESKTOP, "offline-history");
});

test("switches to an online session, streams new output, then displays the actual queued messages", async () => {
  await openLogin();
  const channel = await pickSession(API);
  await ready(channel, orderConversation(), API_SESSION);
  await expect.element(page.getByText(RUN_MARKER, { exact: true })).toBeVisible();
  await expect.element(liveReply()).not.toBeInTheDocument();
  await expect.element(stopButton()).toBeEnabled();
  await capture(DESKTOP, "switch-to-running-pi");

  emitStreaming(channel);
  await expect.element(page.getByText(STREAM_MARKER, { exact: true })).toBeVisible();
  await capture(DESKTOP, "streaming-reply");

  emitQueue(channel);
  const queue = page.getByRole("region", { name: "排队的消息", exact: true });
  await expect.element(queue.getByText("检查 CSV 单元格中的逗号与换行。", { exact: true })).toBeVisible();
  await expect.element(queue.getByRole("button", { name: /^撤回编辑/ }).first()).toBeEnabled();
  await capture(DESKTOP, "queued-messages");
});

test("drops the Relay while retaining the timeline and draft", async () => {
  const { relay } = await openLogin();
  const draft = "恢复后再跑一次并发刷新测试。";
  await input().fill(draft);
  fastConnectionHints(true);
  dropRelay(relay);
  await expect.element(page.getByRole("button", { name: "立即重试", exact: true })).toBeVisible();
  await expect.element(page.getByText("无法连接 Relay，正在自动重试…", { exact: true })).toBeVisible();
  await expect.element(liveReply()).toBeVisible();
  await expect.element(input()).toHaveValue(draft);
  await capture(DESKTOP, "relay-reconnecting");
});

test("keeps conversation and draft after the browser goes offline", async () => {
  await openLogin(MOBILE);
  const draft = "也检查一下刷新失败时的提示文案。";
  await input().fill(draft);
  fastConnectionHints(false);
  dropNetwork();
  await expect.element(page.getByText("网络不可用，恢复后自动重新连接", { exact: true })).toBeVisible();
  await expect.element(liveReply()).toBeVisible();
  await expect.element(input()).toHaveValue(draft);
  await expect.element(page.getByRole("button", { name: "发送消息", exact: true })).toBeDisabled();
  await capture(MOBILE, "network-offline");
});

test.each([
  { layout: MOBILE, name: "retrieve-resume-draft" },
  { layout: DESKTOP, name: "retrieved-resume-draft" },
] as const)("shows the resume draft on $layout", async ({ layout, name }) => {
  const resumeDraft = "恢复后请再跑一次并发刷新测试。\n同时确认超时后客户端能重试。";
  const { channel } = await openLogin(layout, { resumeDraft });
  const retrieve = page.getByRole("button", { name: "取回草稿", exact: true });
  await expect.element(page.getByText("恢复前还有一份未发送的草稿", { exact: true })).toBeVisible();
  await expect.element(retrieve).toBeVisible();
  await expect.element(input()).toHaveValue("");
  if (layout === DESKTOP) {
    await retrieve.click();
    await expect.element(input()).toHaveValue(resumeDraft);
    await expect.element(retrieve).not.toBeInTheDocument();
  }
  expect(channel.frames.filter(({ type }) => type === "user_message")).toHaveLength(0);
  await capture(layout, name);
});

test("shows the model's automatic retry countdown and cancel action", async () => {
  const { channel } = await openLogin(MOBILE);
  await emitAutoRetry(channel);
  await expect.element(page.getByText(/^第 2\/3 次自动重试，约 \d+ 秒后$/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "取消重试", exact: true })).toBeEnabled();
  await capture(MOBILE, "agent-auto-retry");
});

test("lists slash commands and confirms /new; /compact has its own running line", async () => {
  const { channel } = await openLogin();
  await input().fill("/");
  const menu = page.getByRole("menu", { name: "Pi 命令", exact: true });
  await expect.element(menu.getByRole("menuitem", { name: "/skill:review", exact: true })).toBeVisible();
  await expect.element(menu.getByRole("menuitem", { name: /^\/compact/ })).toBeEnabled();
  await capture(DESKTOP, "slash-commands");

  await menu.getByRole("menuitem", { name: /^\/new/ }).click();
  const confirm = page.getByRole("dialog", { name: "开始新会话？", exact: true });
  await expect.element(confirm.getByRole("button", { name: "开始新会话", exact: true })).toBeVisible();
  await capture(DESKTOP, "new-session-confirmation");
  await confirm.getByRole("button", { name: "取消", exact: true }).click();
  await expect.element(confirm).not.toBeInTheDocument();
  await input().fill("");
  await commandButton().click();
  await menu.getByRole("menuitem", { name: /^\/compact/ }).click();
  await request(channel, "session_compact");
  await expect.element(page.getByText("正在压缩上下文…", { exact: true })).toBeVisible();
  await capture(DESKTOP, "compact-in-progress");
});

test("shows available models and only the negotiated thinking levels", async () => {
  const { channel } = await openLogin(MOBILE);
  await openModelView(/^切换模型/);
  await expect.element(page.getByRole("menuitem", { name: /demo \/ Atlas Pro/ })).toHaveAttribute("data-selected", "true");
  await expect.element(page.getByRole("menuitem", { name: /local \/ Cedar Code/ })).toBeVisible();
  await capture(MOBILE, "model-picker");

  await closeOverlay();
  await openModelView(/^思考级别/);
  await expect.element(page.getByRole("menuitem", { name: /medium/ })).toHaveAttribute("data-selected", "true");
  const group = page.getByRole("group", { name: "思考级别", exact: true });
  expect([...group.element().querySelectorAll(".pwa-command-choice")].map((choice) => choice.textContent)).toEqual(THINKING_LEVELS);
  expect(await request(channel, "list_models")).toHaveProperty("model_thinking_levels", MODEL_THINKING_LEVELS_CAPABILITY);
  await capture(MOBILE, "thinking-levels");
});

test.each([
  { outcome: "loading", label: "正在加载模型…", name: "model-loading" },
  { outcome: "error", label: "未能加载模型。", name: "model-error" },
] as const)("shows the model picker $outcome state", async ({ outcome, label, name }) => {
  await openLogin(MOBILE, { modelOutcome: outcome });
  await openModelView(/^切换模型/);
  await expect.element(page.getByRole("group", { name: "切换模型", exact: true }).getByText(label, { exact: true })).toBeVisible();
  await capture(MOBILE, name);
});

test("previews attachments, shows upload progress and confirms leaving", async () => {
  const { channel } = await openLogin(MOBILE);
  await expect.element(page.getByRole("button", { name: "添加附件", exact: true })).toBeEnabled();
  await input().fill("请按这两份材料再检查一次。");
  const data = new DataTransfer();
  const samples = Array.from({ length: 16_000 }, (_, index) => `example-${index + 1},${2000 + index}`).join("\n");
  data.items.add(new File([`request_id,duration_ms\n${samples}\n`], "延迟样本.csv", { type: "text/csv" }));
  data.items.add(new File([GALLERY_DOCUMENT], "交互回归说明.md", { type: "text/markdown" }));
  input().element().dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  await expect.element(page.getByRole("group", { name: "交互回归说明.md", exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
  await capture(MOBILE, "attachment-preview");

  await page.getByRole("button", { name: "移除 交互回归说明.md", exact: true }).click();
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const status = await request(channel, "attachment_status_request");
  const upload = { protocol_version: 2 as const, target_channel_id: channel.channelId, session_id: status.session_id, upload_scope: status.upload_scope, upload_id: status.upload_id };
  channel.emit({ ...upload, type: "attachment_error", in_reply_to: status.id, code: "not_found", retryable: false });
  const begin = await request(channel, "attachment_begin");
  channel.emit({ ...upload, type: "attachment_state", in_reply_to: begin.id, received_bytes: 0, status: "receiving" });
  const chunk = await request(channel, "attachment_chunk");
  channel.emit({ ...upload, type: "attachment_state", in_reply_to: chunk.id, received_bytes: atob(chunk.data_base64).length, status: "receiving" });
  const progress = page.getByRole("progressbar");
  await expect.element(progress).toBeVisible();
  await expect.poll(() => {
    const percent = Number(progress.element().getAttribute("aria-valuenow"));
    return percent > 0 && percent < 100;
  }).toBe(true);
  await capture(MOBILE, "attachment-upload-in-progress");

  await page.getByRole("button", { name: "打开导航", exact: true }).click();
  await onlineSession(API, page.getByRole("dialog")).click();
  await expect.element(page.getByRole("dialog", { name: "停止发送附件？", exact: true })).toBeVisible();
  await capture(MOBILE, "attachment-upload-leave-confirm");
}, 12000);

test("distinguishes uncertain delivery from a rejected message", async () => {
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
  await capture(DESKTOP, "message-delivery-status");
}, 12000);
