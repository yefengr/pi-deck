import {
  ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES, ATTACHMENT_MAX_IN_FLIGHT, ATTACHMENT_MAX_MESSAGE_BYTES,
  FILE_CHUNK_BYTES, LEGACY_SESSION_SYNC_LIMIT, MODEL_THINKING_LEVELS_CAPABILITY, TOOL_DETAILS_CAPABILITY, toolDetailsContentSchema,
  type ClientFrame, type SequencedTimelineEvent, type ServerFrame, type SessionStatus, type WireModel,
} from "@pi-deck/protocol/session";
import { encodeBase64 } from "@/lib/pi-deck/encoding";
import {
  createDemoImage, demoTimeline, DEMO_GROUP, DEMO_HEAD_SEQ, DEMO_IMAGE_PREVIEW, DEMO_LEAF_ID, DEMO_PUBLICATION_ID,
  DEMO_SENDER, DEMO_SESSION_ID, DEMO_TOOL,
} from "./demo-data";

type SessionProfile = { sessionId: string; leafId: string; timeline?: readonly SequencedTimelineEvent[] };
const DEMO_PROFILE: SessionProfile = { sessionId: DEMO_SESSION_ID, leafId: DEMO_LEAF_ID };
const MODEL: WireModel = { provider: "demo", id: "atlas-pro", name: "Atlas Pro", reasoning: true, context_window: 200_000, vision: true };
const STATUS: SessionStatus = {
  context: { tokens: 24_000, window: 200_000, auto_compact: true, level: "normal" },
  usage: { input: 24_000, output: 1_100, cache_read: 8_000, cache_write: 0, cost: 0.012, cache_hit_rate_session: 33.3, cache_hit_rate_latest: 50 },
  branch: "demo/workspace-layout", extensions: [{ key: "ci", label: "CI", text: "布局验收通过" }],
};

type FileRequest = Extract<ClientFrame, { type: "file_open" | "file_read" | "file_close" }>;
type Transfer = { channelId: string; offset: number };

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 一个 Relay 连接承载的合成会话；客户端仍须通过正式请求获取历史、工具详情及文件分片。 */
export class SessionReplies {
  private readonly channels = new Set<string>();
  private readonly transfers = new Map<string, Transfer>();
  private image?: ReturnType<typeof createDemoImage>;

  constructor(private readonly profile: SessionProfile = DEMO_PROFILE) {}

  private get scope() {
    return { protocol_version: 2 as const, session_id: this.profile.sessionId, leaf_id: this.profile.leafId };
  }

  close(): void {
    this.channels.clear();
    this.transfers.clear();
  }

  async reply(frame: ClientFrame): Promise<ServerFrame[]> {
    const scope = this.scope;
    const direct = { protocol_version: 2 as const, target_channel_id: frame.channel_id, in_reply_to: frame.id };
    if (frame.type === "session_hello") {
      this.channels.add(frame.channel_id);
      const head_seq = this.profile.timeline ? this.profile.timeline.at(-1)?.event_seq ?? 0 : DEMO_HEAD_SEQ;
      return [
        { ...direct, ...scope, type: "session_ready", head_seq, self_sender_ref: DEMO_SENDER,
          ...(frame.tool_details ? { tool_details: TOOL_DETAILS_CAPABILITY } : {}) },
        { ...scope, type: "queued_message_state", snapshot_id: "recording-empty-queue", chunk_index: 0, final: true, items: [] },
      ];
    }
    if (!this.channels.has(frame.channel_id) || frame.session_id !== scope.session_id) return [];
    switch (frame.type) {
      case "session_sync": {
        const timeline = this.profile.timeline ?? demoTimeline((await this.getImage()).descriptor);
        const history = timeline.filter((event) => frame.before === null || event.event_seq < frame.before);
        const limit = frame.limit ?? LEGACY_SESSION_SYNC_LIMIT;
        const events = history.slice(-limit);
        const chunk = { ...direct, ...scope, type: "session_history_chunk" as const, chunk_index: 0, events, fragments: [], final_chunk: true as const };
        return history.length > limit
          ? [{ ...chunk, eos: false, next_before: events[0].event_seq }]
          : [{ ...chunk, eos: true }];
      }
      case "tool_details_open": {
        const response = { ...direct, ...scope, group_id: frame.group_id, tool_ref: frame.tool_ref, revision: 1 };
        if (this.profile.timeline || frame.group_id !== DEMO_GROUP || frame.tool_ref.call_entry_id !== DEMO_TOOL.tool_ref.call_entry_id || frame.tool_ref.tool_call_id !== DEMO_TOOL.tool_ref.tool_call_id) {
          return [{ ...response, type: "tool_details_error", code: "not_found", terminal: true, retryable: false }];
        }
        const bytes = new TextEncoder().encode(JSON.stringify(toolDetailsContentSchema.parse(DEMO_TOOL)));
        return [{ ...response, type: "tool_details_chunk", index: 0, data_base64: encodeBase64(bytes), final: true, total_bytes: bytes.length, sha256: await sha256(bytes) }];
      }
      case "file_open": case "file_read": case "file_close": return this.profile.timeline ? [] : [await this.replyFile(frame)];
      case "session_status_subscribe": return [{ ...direct, ...scope, type: "session_status", subscription_id: frame.id, status: STATUS }];
      case "retry_subscribe": return [{ protocol_version: 2, target_channel_id: frame.channel_id, type: "retry_state",
        session_id: scope.session_id, subscription_id: frame.id, revision: 0, status: "idle" }];
      case "list_models": return [{ ...direct, type: "models_list", models: [MODEL], current: MODEL, thinking_level: "medium",
        ...(frame.model_thinking_levels ? { available_thinking_levels: ["off", "low", "medium", "high"] } : {}) }];
      case "list_commands": return [{ ...direct, type: "commands_list", commands: [], truncated: false }];
      case "extension_info_request": return [{ ...direct, type: "extension_info", version: "1.2.0" }];
      case "attachment_capabilities_request": return [{ ...direct, type: "attachment_capabilities", session_id: scope.session_id,
        upload_scope: "demo-recording-attachments", max_file_bytes: ATTACHMENT_MAX_FILE_BYTES, max_message_bytes: ATTACHMENT_MAX_MESSAGE_BYTES,
        max_attachments: ATTACHMENT_MAX_COUNT, chunk_bytes: ATTACHMENT_CHUNK_BYTES, max_in_flight: ATTACHMENT_MAX_IN_FLIGHT }];
      case "ping": return [{ ...direct, type: "pong", ...(frame.model_thinking_levels ? { model_thinking_levels: MODEL_THINKING_LEVELS_CAPABILITY } : {}) }];
      default: return [];
    }
  }

  private getImage() { return this.image ??= createDemoImage(); }

  private async replyFile(frame: FileRequest): Promise<ServerFrame> {
    const direct = { protocol_version: 2 as const, target_channel_id: frame.channel_id, in_reply_to: frame.id, session_id: DEMO_SESSION_ID };
    if (frame.type === "file_open") {
      if (frame.publication_id !== DEMO_PUBLICATION_ID) return { ...direct, type: "file_error", code: "not_available" };
      const { descriptor } = await this.getImage();
      const { publication_id, file_name, mime_type, byte_length } = descriptor;
      const transfer_id = crypto.randomUUID();
      this.transfers.set(transfer_id, { channelId: frame.channel_id, offset: 0 });
      return { ...direct, type: "file_opened", publication_id, file_name, mime_type, byte_length, transfer_id, preview: DEMO_IMAGE_PREVIEW };
    }
    const transfer = this.transfers.get(frame.transfer_id);
    const response = { ...direct, transfer_id: frame.transfer_id };
    if (transfer?.channelId !== frame.channel_id) return { ...response, type: "file_error", code: "invalid_transfer" };
    if (frame.type === "file_close") {
      this.transfers.delete(frame.transfer_id);
      return { ...response, type: "file_closed" };
    }
    const { bytes } = await this.getImage();
    if (frame.offset !== transfer.offset || frame.offset >= bytes.length) return { ...response, type: "file_error", code: "offset_mismatch" };
    const chunk = bytes.subarray(frame.offset, frame.offset + FILE_CHUNK_BYTES);
    transfer.offset += chunk.length;
    const fields = { ...response, type: "file_chunk" as const, offset: frame.offset, data_base64: encodeBase64(chunk) };
    return transfer.offset === bytes.length
      ? { ...fields, final: true, total_bytes: bytes.length, sha256: await sha256(bytes) }
      : { ...fields, final: false };
  }
}
