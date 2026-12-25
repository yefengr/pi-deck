import type { ClientFrame, SequencedTimelineEvent, ServerFrame } from "@pi-deck/protocol/session";
import { CONVERSATION_REPLY_CHUNKS, CONVERSATION_THINKING_TITLE } from "./conversation-data";
import { DEMO_BASE_MS, DEMO_GROUP, DEMO_LEAF_ID, DEMO_SENDER, DEMO_SESSION_ID, DEMO_TOOL, DEMO_TOOL_PATH } from "./demo-data";
import { SessionReplies } from "./session-replies";

const SCOPE = { protocol_version: 2 as const, session_id: DEMO_SESSION_ID, leaf_id: DEMO_LEAF_ID };
const TURN = { session_id: DEMO_SESSION_ID, leaf_id: DEMO_LEAF_ID, group_id: DEMO_GROUP };
const TOOL = { tool: DEMO_TOOL.tool, tool_call_id: DEMO_TOOL.tool_ref.tool_call_id, tool_ref: DEMO_TOOL.tool_ref,
  representation: "summary" as const, summary: { action: "read" as const, path: DEMO_TOOL_PATH } };
const MORE_MODELS: Extract<ServerFrame, { type: "models_list" }>["models"] = [
  { provider: "demo", id: "atlas-fast", name: "Atlas Fast", reasoning: true, context_window: 128_000, vision: true,
    available_thinking_levels: ["off", "medium", "high"] },
  { provider: "local", id: "cedar-code", name: "Cedar Code", reasoning: false, context_window: 32_000, vision: false,
    available_thinking_levels: ["off"] },
];
const STREAM_CHUNK_DELAY_MS = 1_200;
const FIRST_USER_ID = "recording-conversation-user";
const THINKING_ID = "recording-conversation-think";
const THINKING_TEXT = `**${CONVERSATION_THINKING_TITLE}**\n先看侧栏与移动导航是否共用同一个会话恢复入口。`;
const ASSISTANT_PARTIAL_ID = "recording-conversation-answer:assistant:0";

type Effects = { setWorking(working: boolean): void; publish(frame: ServerFrame): void };
type Message = Extract<ClientFrame, { type: "user_message" }>;
type ClearQueue = Extract<ClientFrame, { type: "queued_message_clear" }>;
type QueueSnapshot = Extract<ServerFrame, { type: "queued_message_state" }>;
type CompactionStatus = Extract<ServerFrame, { type: "compaction_activity" }>["status"];

const direct = (frame: ClientFrame) => ({ protocol_version: 2 as const, target_channel_id: frame.channel_id, in_reply_to: frame.id });

/** 只为录屏补上正在运行的一轮；握手、同步、状态及能力协商沿用基础会话模拟。 */
export class ConversationReplies extends SessionReplies {
  private readonly timeline: SequencedTimelineEvent[];
  private readonly queue = new Map<string, { item: QueueSnapshot["items"][number]; request: Message }>();
  private snapshotVersion = 0;
  private channelId?: string;
  private phase: "idle" | "waiting" | "thinking" | "tool" | "stream" | "final-reply" | "ended" | "compaction-failing" | "compaction-failed" | "compaction-cancelling" | "done" = "idle";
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

  /** 由录屏节点释放真实协议帧，每个状态都可见，不依赖机器速度猜测首包延迟。 */
  advance(): void {
    if (!this.channelId) throw new Error("录屏会话尚未握手");
    if (this.phase === "waiting") {
      this.phase = "thinking";
      this.effects.publish({ ...SCOPE, group_id: DEMO_GROUP, type: "timeline_partial", partial_id: `${THINKING_ID}:thinking:0`,
        kind: "thinking", status: "delta", delta: THINKING_TEXT });
    } else if (this.phase === "thinking") {
      this.phase = "tool";
      this.effects.publish(this.record({ ...TURN, kind: "assistant", event_id: THINKING_ID, event_seq: 2,
        status: "complete", timestamp: DEMO_BASE_MS + 2_000, blocks: [{ type: "thinking", text: THINKING_TEXT }] }));
      this.effects.publish({ ...SCOPE, ...TOOL, group_id: DEMO_GROUP, type: "timeline_partial", partial_id: "recording-navigation-read:live",
        kind: "tool", status: "running" });
    } else if (this.phase === "tool") {
      this.advanceStream();
    } else if (this.phase === "stream") {
      this.phase = "final-reply";
      this.effects.publish(this.record({ ...TURN, kind: "assistant", event_id: "recording-conversation-answer", event_seq: 4,
        status: "complete", timestamp: DEMO_BASE_MS + 4_000, blocks: [{ type: "text", text: CONVERSATION_REPLY_CHUNKS.join("") }] }));
    } else if (this.phase === "final-reply") {
      this.phase = "ended";
      this.effects.publish(this.record({ ...TURN, kind: "run_end", event_id: "recording-conversation-end", event_seq: 5,
        status: "complete", timestamp: DEMO_BASE_MS + 5_000 }));
      this.effects.publish({ ...SCOPE, type: "execution_state", background_active: false });
      this.effects.setWorking(false);
    } else if (this.phase === "ended" || this.phase === "compaction-failed") {
      this.phase = this.phase === "ended" ? "compaction-failing" : "compaction-cancelling";
      this.publishCompaction("running");
    } else if (this.phase === "compaction-failing" || this.phase === "compaction-cancelling") {
      const failed = this.phase === "compaction-failing";
      this.phase = failed ? "compaction-failed" : "done";
      this.publishCompaction(failed ? "failed" : "cancelled");
    } else {
      throw new Error(`录屏会话无法从 ${this.phase} 继续`);
    }
  }

  private publishCompaction(status: CompactionStatus): void {
    this.effects.publish({ ...SCOPE, type: "compaction_activity", reason: "threshold", status });
  }

  private advanceStream(): void {
    this.phase = "stream";
    this.effects.publish(this.record({ ...TURN, ...TOOL, kind: "tool", event_id: "recording-navigation-read", event_seq: 3,
      status: "complete", timestamp: DEMO_BASE_MS + 3_000 }));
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
      const id = `recording-${this.snapshotVersion}`;
      this.queue.set(id, { request: frame, item: { id, client_request_id: frame.client_request_id, text: frame.text, sender_ref: DEMO_SENDER,
        attachment_count: 0, editable: true, insertable: true, created_at: DEMO_BASE_MS + this.snapshotVersion * 1_000 } });
      return [{ ...receipt, status: "received" }, this.queueSnapshot()];
    }
    this.phase = "waiting";
    this.effects.setWorking(true);
    const user = { group_id: DEMO_GROUP, blocks: [{ type: "text" as const, text: frame.text }], origin: "pwa" as const,
      sender_ref: DEMO_SENDER, delivery: "normal" as const };
    return [
      { ...SCOPE, type: "execution_state", background_active: false, group_id: DEMO_GROUP },
      { ...direct(frame), ...SCOPE, type: "user_message_started", message: { ...user, id: FIRST_USER_ID } },
      { ...receipt, status: "committed", message_id: FIRST_USER_ID, group_id: DEMO_GROUP },
      this.record({ ...TURN, ...user, kind: "user", event_id: FIRST_USER_ID, message_id: FIRST_USER_ID, event_seq: 1,
        status: "committed", timestamp: DEMO_BASE_MS + 1_000 }),
    ];
  }

  private withdraw(frame: ClearQueue): ServerFrame[] {
    const entry = this.queue.get(frame.target_id);
    if (frame.leaf_id !== DEMO_LEAF_ID || !entry || !this.queue.delete(frame.target_id)) {
      return [{ ...direct(frame), type: "protocol_error", code: "invalid_message", message: "Queued message is unavailable" }];
    }
    return [
      { ...direct(entry.request), ...SCOPE, type: "user_message_status", status: "cancelled", client_request_id: entry.request.client_request_id },
      { ...direct(frame), ...SCOPE, type: "queued_message_result", status: "cancelled", target_id: frame.target_id },
      this.queueSnapshot(),
    ];
  }

  private record(event: SequencedTimelineEvent): ServerFrame {
    this.timeline.push(event);
    return { ...SCOPE, type: "timeline_event", event };
  }

  private queueSnapshot(): QueueSnapshot {
    return { ...SCOPE, type: "queued_message_state", snapshot_id: String(++this.snapshotVersion),
      chunk_index: 0, final: true, items: [...this.queue.values()].map(entry => entry.item) };
  }
}
