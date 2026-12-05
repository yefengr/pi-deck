import type { ClientFrame, SequencedTimelineEvent, ServerFrame, WireModel } from "@pi-deck/protocol/session";
import { CONVERSATION_REPLY_CHUNKS } from "./conversation-data";
import { DEMO_BASE_MS, DEMO_GROUP, DEMO_LEAF_ID, DEMO_SENDER, DEMO_SESSION_ID, DEMO_TOOL, DEMO_TOOL_PATH } from "./demo-data";
import { SessionReplies } from "./session-replies";

const SCOPE = { protocol_version: 2 as const, session_id: DEMO_SESSION_ID, leaf_id: DEMO_LEAF_ID };
const TURN = { session_id: DEMO_SESSION_ID, leaf_id: DEMO_LEAF_ID, group_id: DEMO_GROUP };
const TOOL = { tool: DEMO_TOOL.tool, tool_call_id: DEMO_TOOL.tool_ref.tool_call_id, tool_ref: DEMO_TOOL.tool_ref,
  representation: "summary" as const, summary: { action: "read" as const, path: DEMO_TOOL_PATH } };
const MORE_MODELS: WireModel[] = [
  { provider: "demo", id: "atlas-fast", name: "Atlas Fast", reasoning: true, context_window: 128_000, vision: true },
  { provider: "local", id: "cedar-code", name: "Cedar Code", reasoning: false, context_window: 32_000, vision: false },
];
const STREAM_CHUNK_DELAY_MS = 1_200;
const FIRST_USER_ID = "recording-conversation-user";
const ASSISTANT_PARTIAL_ID = "recording-conversation-answer:assistant:0";

type Effects = { setWorking(working: boolean): void; publish(frame: ServerFrame): void };
type Message = Extract<ClientFrame, { type: "user_message" }>;
type ClearQueue = Extract<ClientFrame, { type: "queued_message_clear" }>;
type QueueSnapshot = Extract<ServerFrame, { type: "queued_message_state" }>;

const direct = (frame: ClientFrame) => ({ protocol_version: 2 as const, target_channel_id: frame.channel_id, in_reply_to: frame.id });

/** 只为录屏补上正在运行的一轮；握手、同步、状态及能力协商沿用基础会话模拟。 */
export class ConversationReplies extends SessionReplies {
  private readonly timeline: SequencedTimelineEvent[];
  private readonly queue = new Map<string, QueueSnapshot["items"][number]>();
  private snapshotVersion = 0;
  private channelId?: string;
  private phase: "idle" | "tool" | "stream" = "idle";
  private streamTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly effects: Effects) {
    const timeline: SequencedTimelineEvent[] = [];
    super({ sessionId: DEMO_SESSION_ID, leafId: DEMO_LEAF_ID, timeline });
    this.timeline = timeline;
  }

  override async reply(frame: ClientFrame): Promise<ServerFrame[]> {
    if (frame.type === "session_hello") {
      this.channelId = frame.channel_id;
      const responses = await super.reply(frame);
      return responses.map((response) => response.type === "queued_message_state" ? this.queueSnapshot() : response);
    }
    if (frame.channel_id !== this.channelId || frame.session_id !== DEMO_SESSION_ID) return [];
    switch (frame.type) {
      case "user_message": return this.replyMessage(frame);
      case "queued_message_clear": return this.withdraw(frame);
      case "list_commands": return [{ ...direct(frame), type: "commands_list", truncated: false, commands: [
        { name: "skill:review", source: "skill" }, { name: "release-notes", source: "prompt" }, { name: "check-build", source: "extension" },
      ] }];
      case "list_models": return (await super.reply(frame)).map((response) => response.type === "models_list"
        ? { ...response, models: [...response.models, ...MORE_MODELS] } : response);
      default: return super.reply(frame);
    }
  }

  advanceStream(): void {
    if (this.phase !== "tool" || !this.channelId) return;
    this.phase = "stream";
    this.effects.publish(this.record({ ...TURN, ...TOOL, kind: "tool", event_id: "recording-navigation-read", event_seq: 2,
      status: "complete", timestamp: DEMO_BASE_MS + 2_000 }));
    const partial = (delta: string): ServerFrame => ({ ...SCOPE, group_id: DEMO_GROUP, type: "timeline_partial",
      kind: "assistant", partial_id: ASSISTANT_PARTIAL_ID, status: "delta", delta });
    this.effects.publish(partial(CONVERSATION_REPLY_CHUNKS[0]));
    // 留时间让实际过程组收起，随后同一 partial 再生长；本轮不结束，后续消息仍走正式排队。
    this.streamTimer = setTimeout(() => {
      this.streamTimer = undefined;
      this.effects.publish(partial(CONVERSATION_REPLY_CHUNKS[1]));
    }, STREAM_CHUNK_DELAY_MS);
  }

  override close(): void {
    clearTimeout(this.streamTimer);
    this.streamTimer = undefined;
    this.channelId = undefined;
    super.close();
  }

  private replyMessage(frame: Message): ServerFrame[] {
    const receipt = { ...direct(frame), ...SCOPE, type: "user_message_status" as const, client_request_id: frame.client_request_id };
    if (frame.leaf_id !== DEMO_LEAF_ID || frame.images?.length || frame.attachment_ids?.length || frame.streaming_behavior !== undefined) {
      return [{ ...receipt, status: "rejected", code: "invalid_target", retryable: false }];
    }
    if (this.phase !== "idle") {
      this.queue.set(frame.client_request_id, { id: frame.client_request_id, text: frame.text, sender_ref: DEMO_SENDER,
        editable: true, insertable: true, created_at: DEMO_BASE_MS + this.snapshotVersion * 1_000 });
      return [{ ...receipt, status: "accepted" }, this.queueSnapshot()];
    }
    this.phase = "tool";
    this.effects.setWorking(true);
    const user = { group_id: DEMO_GROUP, blocks: [{ type: "text" as const, text: frame.text }], origin: "pwa" as const,
      sender_ref: DEMO_SENDER, delivery: "normal" as const };
    return [
      { ...direct(frame), ...SCOPE, type: "user_message_started", message: { ...user, id: FIRST_USER_ID } },
      { ...receipt, status: "committed", message_id: FIRST_USER_ID, group_id: DEMO_GROUP },
      this.record({ ...TURN, ...user, kind: "user", event_id: FIRST_USER_ID, message_id: FIRST_USER_ID, event_seq: 1,
        status: "committed", timestamp: DEMO_BASE_MS + 1_000 }),
      { ...SCOPE, ...TOOL, group_id: DEMO_GROUP, type: "timeline_partial", partial_id: "recording-navigation-read:live",
        kind: "tool", status: "running" },
    ];
  }

  private withdraw(frame: ClearQueue): ServerFrame[] {
    if (frame.leaf_id !== DEMO_LEAF_ID || !frame.target_id || !this.queue.delete(frame.target_id)) {
      return [{ ...direct(frame), type: "protocol_error", code: "invalid_message", message: "Queued message is unavailable" }];
    }
    return [
      { ...direct(frame), ...SCOPE, type: "user_message_status", status: "cancelled", client_request_id: frame.target_id },
      this.queueSnapshot(),
    ];
  }

  private record(event: SequencedTimelineEvent): ServerFrame {
    this.timeline.push(event);
    return { ...SCOPE, type: "timeline_event", event };
  }

  private queueSnapshot(): QueueSnapshot {
    return { ...SCOPE, type: "queued_message_state", snapshot_id: `recording-conversation-queue-${++this.snapshotVersion}`,
      chunk_index: 0, final: true, items: [...this.queue.values()] };
  }
}
