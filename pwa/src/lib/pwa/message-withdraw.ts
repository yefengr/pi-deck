import type { AttachmentDescriptor } from "@pi-deck/protocol/session";
import type { ServerFrame } from "@/lib/pi-deck/protocol-v2/frames";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";

type UserBlocks = Extract<TimelineEvent, { kind: "user" }>["blocks"];
export type MessageWithdrawTarget = {
  sessionId: string;
  messageId: string;
  text: string;
  skillName?: string;
  attachments?: readonly AttachmentDescriptor[];
};
export type MessageWithdrawRequest = MessageWithdrawTarget & {
  channelId: string;
  connectionGeneration: number;
  draftKey: string;
  completed?: boolean;
};

/** 和气泡正文使用相同来源；存在附件元信息时，空正文也是实际展示内容。 */
export function captureWithdrawText(blocks: Readonly<UserBlocks>, metadataText?: string): string {
  return metadataText ?? blocks.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
}

/** 只为 Host 确认可复用的原件补上气泡已有的缩略图，不能按位置或文件名配对。 */
export function withWithdrawPreviews(reusable: readonly AttachmentDescriptor[], displayed?: readonly AttachmentDescriptor[]): AttachmentDescriptor[] {
  return reusable.map(item => {
    const preview = displayed?.find(source => source.attachment_id === item.attachment_id && source.sha256 === item.sha256)?.preview;
    return preview ? { ...item, preview } : item;
  });
}

type ActionReply = Extract<ServerFrame, { type: "action_ok" | "action_error" }>;
type WithdrawReply = Extract<ActionReply, { action: "session_message_withdraw" }> | Extract<ActionReply, { type: "action_error" }>;

/** 错误回执不带会话或消息身份，由已绑定到旧连接的请求 ID 关联。 */
export function matchesMessageWithdrawReply(
  request: MessageWithdrawRequest,
  id: string,
  frame: ActionReply,
  scope: { connectionGeneration: number; channelId: string; sessionId: string },
): frame is WithdrawReply {
  return !request.completed && frame.action === "session_message_withdraw" && frame.in_reply_to === id
    && frame.target_channel_id === request.channelId && scope.channelId === request.channelId
    && scope.connectionGeneration === request.connectionGeneration && scope.sessionId === request.sessionId
    && (frame.type === "action_error" || (frame.session_id === request.sessionId && frame.message_id === request.messageId));
}

/** 文字和附件是一份草稿；不能用其中一半去覆盖或拼接用户的新输入。 */
export function canRestoreWithdrawDraft(text: string, snapshot: { items: readonly unknown[]; active: boolean; committing: boolean }): boolean {
  return !text.trim() && snapshot.items.length === 0 && !snapshot.active && !snapshot.committing;
}
