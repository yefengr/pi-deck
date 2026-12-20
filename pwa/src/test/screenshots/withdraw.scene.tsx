import { expect } from "vitest";
import { page } from "vitest/browser";
import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE, type SequencedTimelineEvent } from "@pi-deck/protocol/session";
import { getMessages } from "@/lib/i18n";
import { prepareAttachmentFile } from "@/lib/pwa/attachment-upload-prepare";
import { captureScene, sceneTest } from "./scenes";
import { createDemoImage, DEMO_BASE_MS, DEMO_SENDER } from "./shared/demo-data";
import { defaultSession, LEAF, loginConversation, messageWithdrawConversation, mountSessionWorkspace, ready, request, SESSION } from "./session-fixtures";

const question = "再帮我看看这张工作区布局图。";
const messageId = "layout-question";
const base = { session_id: SESSION, leaf_id: LEAF };

async function imageTurn() {
  const { bytes, descriptor } = await createDemoImage();
  const file = new File([bytes], descriptor.file_name, { type: descriptor.mime_type });
  const { sha256, preview } = await prepareAttachmentFile(file);
  expect(preview).toBeDefined();
  const item = { attachment_id: "layout", file_name: file.name, mime_type: file.type, byte_length: file.size, sha256 };
  const identity = { version: 1, client_request_id: "layout-upload", sender_ref: DEMO_SENDER };
  const prefix = loginConversation();
  const common = { ...base, timestamp: DEMO_BASE_MS, group_id: "layout-turn" };
  const events: SequencedTimelineEvent[] = [...prefix,
    { ...common, kind: "custom", event_seq: 4, event_id: "metadata", truncated: false,
      payload: { custom_type: ATTACHMENT_METADATA_TYPE, data: { ...identity, text: question, attachments: [{ ...item, preview: preview! }] } } },
    { ...common, kind: "custom", event_seq: 5, event_id: "binding", truncated: false,
      payload: { custom_type: ATTACHMENT_MESSAGE_TYPE, data: { ...identity, message_id: messageId } } },
    { ...common, kind: "user", event_seq: 6, event_id: messageId, message_id: messageId, sender_ref: DEMO_SENDER,
      status: "committed", origin: "pwa", delivery: "normal", blocks: [{ type: "text", text: question }] },
  ];
  return { events, item, prefix };
}

for (const layout of ["desktop", "mobile"] as const) {
  sceneTest(layout, `${layout} 撤回图片消息并恢复预览`, async () => {
    await mountSessionWorkspace(layout, { history: false });
    const channel = await defaultSession();
    const { events, item, prefix } = await imageTurn();
    await ready(channel, events);
    await expect.element(page.getByRole("img", { name: item.file_name })).toBeVisible();
    await page.getByRole("button", { name: "撤回编辑", exact: true }).last().click();
    await page.getByRole("dialog").getByRole("button", { name: "撤回编辑", exact: true }).click();
    const sent = await request(channel, "session_message_withdraw");
    const target = { protocol_version: 2, target_channel_id: channel.channelId, session_id: SESSION } as const;
    channel.emit({ ...target, type: "action_ok", action: sent.type, in_reply_to: sent.id, message_id: sent.message_id, phase: "completed",
      draft: { attachments_unavailable: false, attachments: { upload_scope: "demo-upload", items: [item] } } });
    channel.emit({ ...target, type: "reset", leaf_id: LEAF, reason: "branch_changed" });
    await ready(await defaultSession(2), prefix);
    await expect.element(page.getByPlaceholder("向 Pi 发送消息…")).toHaveValue(question);
    await expect.poll(() => document.querySelector<HTMLImageElement>(".pwa-attachment-tile-image")?.naturalWidth).toBeGreaterThan(0);
    if (layout === "desktop") await captureScene("desktop-message-withdraw-preview");
    else await captureScene("mobile-message-withdraw-preview");
  });

  sceneTest(layout, `${layout} 撤回确认时消息已离开当前分支`, async () => {
    await mountSessionWorkspace(layout, { history: false });
    const channel = await defaultSession();
    await ready(channel, messageWithdrawConversation());
    await page.getByRole("button", { name: "撤回编辑", exact: true }).last().click();
    const confirm = page.getByRole("dialog").getByRole("button", { name: "撤回编辑", exact: true });
    await expect.element(confirm).toBeVisible();
    channel.emit({ ...base, type: "reset", protocol_version: 2, target_channel_id: channel.channelId, reason: "branch_changed" });
    const next = await defaultSession(2);
    await ready(next, loginConversation());
    await confirm.click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect.element(page.getByText(getMessages().operationFeedback.withdrawNotSent)).toBeVisible();
    expect(next.frames.some(frame => frame.type === "session_message_withdraw")).toBe(false);
    if (layout === "desktop") await captureScene("desktop-message-withdraw-unconfirmed");
    else await captureScene("mobile-message-withdraw-unconfirmed");
  });
}
