import { RESOURCE_CHUNK_BYTES, type SessionResourceEvent, type SessionResourceFrame, type SessionResourceRequest } from "@pi-air/protocol/control";
import {
  ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES, ATTACHMENT_MAX_IN_FLIGHT, ATTACHMENT_MAX_MESSAGE_BYTES,
  LEGACY_SESSION_SYNC_LIMIT, TOOL_DETAILS_CAPABILITY, toolDetailsContentSchema,
  type ClientFrame, type SequencedTimelineEvent, type ServerFrame, type SessionStatus, type ThinkingLevel, type WireModel,
} from "@pi-air/protocol/session";
import { encodeBase64 } from "@/lib/pi-air/encoding";
import {
  createDemoImage, demoTimeline, DEMO_GROUP, DEMO_HEAD_SEQ, DEMO_IMAGE_PREVIEW, DEMO_LEAF_ID, DEMO_PUBLICATION_ID,
  DEMO_SENDER, DEMO_SESSION_ID, DEMO_TOOL,
} from "./demo-data";

type SessionProfile = { sessionId: string; leafId: string; timeline?: readonly SequencedTimelineEvent[] };
const DEMO_PROFILE: SessionProfile = { sessionId: DEMO_SESSION_ID, leafId: DEMO_LEAF_ID };
const MODEL: WireModel = { provider: "demo", id: "atlas-pro", name: "Atlas Pro", reasoning: true, context_window: 200_000, vision: true };
const AVAILABLE_THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high"];
const STATUS: SessionStatus = {
  model: MODEL, thinking_level: "medium",
  context: { tokens: 24_000, window: 200_000, auto_compact: true, level: "normal" },
  usage: { input: 24_000, output: 1_100, cache_read: 8_000, cache_write: 0, cost: 0.012, cache_hit_rate_session: 33.3, cache_hit_rate_latest: 50 },
  branch: "demo/workspace-layout", extensions: [{ key: "ci", label: "CI", text: "布局验收通过" }],
};

type FileRequest = Extract<SessionResourceRequest, { type: `file_${string}` }>;
type ResourceEventFrame = SessionResourceEvent["frame"];
type ResourceReplyFrame = Exclude<SessionResourceFrame, ResourceEventFrame>;
type Transfer = { channelId: string };
const file_version = "a".repeat(64);
const direct = (frame: ClientFrame) => ({ protocol_version: 3 as const, target_channel_id: frame.channel_id, in_reply_to: frame.id });

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 一个 Relay 连接承载的合成会话；历史走 Session，工具详情和文件分片只走 Control。 */
export class SessionReplies {
  private readonly channels = new Set<string>();
  private readonly transfers = new Map<string, Transfer>();
  private image?: ReturnType<typeof createDemoImage>;

  constructor(private readonly profile: SessionProfile = DEMO_PROFILE) {}

  private get scope() {
    return { protocol_version: 3 as const, session_id: this.profile.sessionId, leaf_id: this.profile.leafId };
  }

  close(): void {
    this.channels.clear();
    this.transfers.clear();
  }

  async reply(frame: ClientFrame): Promise<ServerFrame[]> {
    const scope = this.scope;
    const reply = direct(frame);
    if (frame.type === "session_hello") {
      this.channels.add(frame.channel_id);
      const head_seq = this.profile.timeline ? this.profile.timeline.at(-1)?.event_seq ?? 0 : DEMO_HEAD_SEQ;
      return [
        { ...reply, ...scope, type: "session_ready", head_seq, self_sender_ref: DEMO_SENDER,
          ...(frame.tool_details ? { tool_details: TOOL_DETAILS_CAPABILITY } : {}) },
        { ...scope, type: "queued_message_state", snapshot_id: "1", chunk_index: 0, final: true, items: [] },
      ];
    }
    if (!this.channels.has(frame.channel_id) || frame.session_id !== scope.session_id) return [];
    switch (frame.type) {
      case "session_sync": {
        const timeline = this.profile.timeline ?? demoTimeline((await this.getImage()).descriptor);
        const history = timeline.filter((event) => frame.before === null || event.event_seq < frame.before);
        const limit = frame.limit ?? LEGACY_SESSION_SYNC_LIMIT;
        const events = history.slice(-limit);
        const chunk = { ...reply, ...scope, type: "session_history_chunk" as const, chunk_index: 0, events, fragments: [], final_chunk: true as const };
        return history.length > limit
          ? [{ ...chunk, eos: false, next_before: events[0].event_seq }]
          : [{ ...chunk, eos: true }];
      }
      case "session_status_subscribe": return [{ ...reply, ...scope, type: "session_status", subscription_id: frame.id, status: STATUS }];
      case "retry_subscribe": return [{ protocol_version: 3, target_channel_id: frame.channel_id, type: "retry_state",
        session_id: scope.session_id, subscription_id: frame.id, revision: 0, status: "idle" }];
      case "list_models": return [{ ...reply, type: "models_list", models: [{ ...MODEL, available_thinking_levels: AVAILABLE_THINKING_LEVELS }],
        truncated: false, current: MODEL, thinking_level: "medium", available_thinking_levels: AVAILABLE_THINKING_LEVELS }];
      case "list_commands": return [{ ...reply, type: "commands_list", commands: [], truncated: false }];
      case "extension_info_request": return [{ ...reply, type: "extension_info", version: "1.2.0" }];
      case "attachment_capabilities_request": return [{ ...reply, type: "attachment_capabilities", session_id: scope.session_id,
        upload_scope: "demo-recording-attachments", max_file_bytes: ATTACHMENT_MAX_FILE_BYTES, max_message_bytes: ATTACHMENT_MAX_MESSAGE_BYTES,
        max_attachments: ATTACHMENT_MAX_COUNT, chunk_bytes: ATTACHMENT_CHUNK_BYTES, max_in_flight: ATTACHMENT_MAX_IN_FLIGHT }];
      case "ping": return [{ ...reply, type: "pong" }];
      default: return [];
    }
  }

  async replyResource(frame: SessionResourceRequest): Promise<{ frame?: ResourceReplyFrame; events?: ResourceEventFrame[] }> {
    switch (frame.type) {
      case "tool_details_open": return { events: await this.replyTool(frame) };
      // 演示工具只有终态详情，全部事件送完后无需续租或清理。
      case "tool_details_close": return {};
      case "ping": return { frame: { ...direct(frame), type: "pong" } };
      default: return { frame: await this.replyFile(frame) };
    }
  }

  private getImage() { return this.image ??= createDemoImage(); }

  private async replyTool(frame: Extract<SessionResourceRequest, { type: "tool_details_open" }>): Promise<ResourceEventFrame[]> {
    const response = { ...direct(frame), ...this.scope, group_id: frame.group_id, tool_ref: frame.tool_ref, revision: 1 };
    if (this.profile.timeline || frame.leaf_id !== this.scope.leaf_id || frame.group_id !== DEMO_GROUP
      || frame.tool_ref.call_entry_id !== DEMO_TOOL.tool_ref.call_entry_id || frame.tool_ref.tool_call_id !== DEMO_TOOL.tool_ref.tool_call_id) {
      return [{ ...response, type: "tool_details_error", code: "not_found", terminal: true, retryable: false }];
    }
    const bytes = new TextEncoder().encode(JSON.stringify(toolDetailsContentSchema.parse(DEMO_TOOL)));
    const hash = await sha256(bytes);
    const events: ResourceEventFrame[] = [];
    for (let offset = 0; offset < bytes.length; offset += RESOURCE_CHUNK_BYTES) {
      const chunk = bytes.subarray(offset, offset + RESOURCE_CHUNK_BYTES);
      const event = { ...response, type: "tool_details_chunk" as const, index: events.length, data_base64: encodeBase64(chunk) };
      events.push(offset + chunk.length === bytes.length
        ? { ...event, final: true, total_bytes: bytes.length, sha256: hash }
        : { ...event, final: false });
    }
    return events;
  }

  private async replyFile(frame: FileRequest): Promise<ResourceReplyFrame> {
    const reply = { ...direct(frame), session_id: this.scope.session_id };
    if (frame.type === "file_attachment_open" || frame.type === "file_reference_open") return { ...reply, type: "file_error", code: "not_available" };
    if (frame.type === "file_open") {
      if (this.profile.timeline || frame.publication_id !== DEMO_PUBLICATION_ID) return { ...reply, type: "file_error", code: "not_available" };
      const { descriptor } = await this.getImage();
      const { publication_id, file_name, mime_type, byte_length } = descriptor;
      const transfer_id = crypto.randomUUID();
      this.transfers.set(transfer_id, { channelId: frame.channel_id });
      return { ...reply, type: "file_opened", resume_anchor: crypto.randomUUID(), file_version, publication_id, file_name, mime_type, byte_length, transfer_id, preview: DEMO_IMAGE_PREVIEW };
    }
    const transfer = this.transfers.get(frame.transfer_id);
    const response = { ...reply, transfer_id: frame.transfer_id };
    if (transfer?.channelId !== frame.channel_id) return { ...response, type: "file_error", code: "invalid_transfer" };
    if (frame.type === "file_close") {
      this.transfers.delete(frame.transfer_id);
      return { ...response, type: "file_closed" };
    }
    const { bytes } = await this.getImage();
    return { ...response, type: "file_digest_result", file_version, byte_length: bytes.length, sha256: await sha256(bytes) };
  }

  async readBlock(frame: import("@/lib/pi-air/file-route").ReadHeader) {
    const transfer = this.transfers.get(frame.transfer_id);
    if (frame.session_id !== this.scope.session_id || transfer?.channelId !== frame.channel_id) throw new Error("unknown transfer");
    const { bytes } = await this.getImage();
    const block = bytes.slice(frame.offset, frame.offset + frame.length);
    if (block.length !== frame.length) throw new Error("invalid range");
    return { bytes: block, sha256: await sha256(block) };
  }
}
