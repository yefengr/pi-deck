import { afterEach, beforeEach, expect, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import {
  ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES, ATTACHMENT_MAX_IN_FLIGHT, ATTACHMENT_MAX_MESSAGE_BYTES,
  thinkingLevelSchema, type ClientFrame, type SequencedTimelineEvent, type ServerFrame, type SessionStatus,
} from "@pi-air/protocol/session";
import { CONTROL_VERSION, decodeControlRequest, encodeControlEvent, encodeControlResponse, type ControlRequest, type ControlResponse, type ProjectSummary, type ProviderBinding, type ProviderQuotaEvent, type ProviderResult, type ProviderSnapshot, type SlotSummary } from "@pi-air/protocol/control";
import type { OwnerRoute } from "@pi-air/protocol/outer";
import { PwaApp } from "@/components/pwa/pwa-app";
import { getMessages } from "@/lib/i18n";
import { SessionPositionStore, positionKey } from "@/lib/pwa/session-position-store";
import { generateOwnerKeyPair, publicKeyToRelayId } from "@/lib/pi-air/crypto";
import type { ControlFrame, OwnerKeyPair, ThinkingLevel, WireModel } from "@/lib/pi-air/types";
import { CONNECTION_HINT_TIMING } from "@/lib/pwa/connection-hint";
import { makePwaDeviceId, makePwaEndpointId, openPwaDatabase } from "@/lib/pwa/db";
import { previewTextSize, resetTextSizeStateForTest, type PwaTextSize } from "@/lib/ui/text-size";
import { SIDEBAR_MIN_WIDTH, SIDEBAR_WIDTH_KEY } from "@/lib/ui/sidebar-width";
import { toStoredKey } from "@/lib/pwa/runtime";
import { displayOrder } from '@/lib/pwa/display-snapshot';
import { makeTimelineScopeId, mergeTimelineEvents, saveTimelineSessionDetails } from "@/lib/pwa/timeline-store";
import { prepareScene, renderScene, type SceneLayout } from "./scenes";
import { DEMO_BASE_MS } from "./shared/demo-data";

const RELAY_URL = "http://127.0.0.1:8787";
const DEVICE = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));
const CONTROL = "11111111-1111-4111-8111-111111111111";
export const SHOP = {
  endpoint_id: "22222222-2222-4222-8222-222222222222", runtime_instance_id: "33333333-3333-4333-8333-333333333333",
  metadata: { name: "修复登录超时", working: false },
};
export const API = {
  endpoint_id: "44444444-4444-4444-8444-444444444444", runtime_instance_id: "55555555-5555-4555-8555-555555555555",
  metadata: { name: "重构订单导出", working: true },
};
export const SESSION = "66666666-6666-4666-8666-666666666666";
export const API_SESSION = "77777777-7777-4777-8777-777777777777";
const PROJECTS: ProjectSummary[] = [
  { project_id: "88888888-8888-4888-8888-888888888888", name: "商店服务" },
  { project_id: "99999999-9999-4999-8999-999999999999", name: "订单 API" },
];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const STOPPED_AT = DEMO_BASE_MS - HOUR;
const SLOTS: SlotSummary[] = [
  { slot_id: SHOP.endpoint_id, project_id: PROJECTS[0].project_id, session_id: SESSION, runtime_instance_id: SHOP.runtime_instance_id, state: "ready", created_at: DEMO_BASE_MS - 5 * MINUTE, session_name: SHOP.metadata.name },
  { slot_id: API.endpoint_id, project_id: PROJECTS[1].project_id, session_id: API_SESSION, runtime_instance_id: API.runtime_instance_id, state: "running", created_at: DEMO_BASE_MS - 2 * MINUTE, session_name: API.metadata.name },
];
export const STOPPED_SLOT_ID = "bbbbbbb1-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const STOPPED_SESSION_ID = "bbbbbbb2-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OFFLINE_SLOT: SlotSummary = {
  slot_id: STOPPED_SLOT_ID, project_id: PROJECTS[0].project_id,
  session_id: STOPPED_SESSION_ID, state: "stopped", created_at: STOPPED_AT,
};
export const LONG_WORKTREE = "login-redirect-after-session-timeout-fix";
export const STOPPED_TITLE = "检查会话锁释放路径";
export const STOPPED_REPLY = "已核对所有提前返回分支，锁都在 finally 中释放。";
export const NO_CACHE_TITLE = PROJECTS[0].name;
export const LEAF = "leaf-demo";
const SENDER = "demo-sender";
const defaultConnectionTiming = { ...CONNECTION_HINT_TIMING };
export const HISTORY_TITLE = "给 README 补充自托管说明";
export const HISTORY_REPLY = "已补充自托管步骤，重新部署时可沿用现有数据卷。";
export const LIVE_MARKER = "登录超时已修复。";
const READING_TURN_COUNT = 100;
const READING_PAGE_EVENTS = 30;
export const READING_LATEST_QUESTION = `第 ${READING_TURN_COUNT} 组验证`;
export const READING_LATEST_REPLY = "已核对刷新后的登录状态，全部验证通过。";
export const UNNAMED_QUESTION = "看一下本周的开发进度，再确认下周需要提前准备的事项和两个待讨论的部署问题。";
export const UNNAMED_PROJECT = PROJECTS[0].name;
export const RUN_MARKER = "导出链路已经拆分成分页读取和文件写入两步。";
export const STREAM_MARKER = "正在把订单明细逐批写入 CSV，避免一次性读入内存。";
const MODELS: WireModel[] = [
  { provider: "demo", id: "atlas-pro", name: "Atlas Pro", reasoning: true, context_window: 200_000, vision: true },
  { provider: "demo", id: "atlas-fast", name: "Atlas Fast", reasoning: true, context_window: 128_000, vision: true },
  { provider: "local", id: "cedar-code", name: "Cedar Code", reasoning: false, context_window: 32_000, vision: false },
];
export const THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high", "xhigh"];
const FAST_LEVELS: ThinkingLevel[] = ["off", "medium", "high"];
const levelsFor = (model: WireModel): ThinkingLevel[] => !model.reasoning ? ["off"] : model.id === "atlas-fast" ? FAST_LEVELS : THINKING_LEVELS;
type DemoSettings = { model: WireModel; thinking: ThinkingLevel };
const STATUS: SessionStatus = {
  model: MODELS[0], thinking_level: "medium",
  context: { tokens: 84_000, window: 200_000, auto_compact: true, level: "normal" },
  usage: { input: 121_000, output: 4_800, cache_read: 84_000, cache_write: 12_000, cost: 0.226, cache_hit_rate_session: 68.7, cache_hit_rate_latest: 92.4 },
  branch: "fix/session-timeout", extensions: [{ key: "ci", label: "CI", text: "12 项测试通过" }],
};

// 沿用 README 截图的传输替身：PwaApp、IndexedDB 和各界面状态走正式代码，所有回包都留在浏览器内。
type Listener = (value: unknown) => void;
type DemoRelay = { state: string; subscribed: boolean; requests: ControlRequest[]; completeApiRun: () => void; emit: (event: string, value: unknown) => void; close: () => void };
type DemoFrame = ClientFrame | import("@/lib/pi-air/file-route").UploadHeader;
type DemoChannel = { channelId: string; endpointId: string; frames: DemoFrame[]; closed: boolean; emit: (value: ServerFrame) => void; syncHistory?: SequencedTimelineEvent[] };
const harness = vi.hoisted(() => ({
  relays: [] as DemoRelay[], channels: [] as DemoChannel[], acceptReconnect: true,
  modelOutcome: "ready" as "ready" | "loading" | "error",
  holdModelSwitch: false,
  offlineSlot: undefined as SessionWorkspaceOptions["offlineSlot"],
  worktree: undefined as SessionWorkspaceOptions["worktree"],
  providers: undefined as SessionWorkspaceOptions['providers'],
  context: undefined as SessionWorkspaceOptions["context"],
  resumeResult: undefined as "hold" | "rejected" | "unconfirmed" | "shell_init_failed" | "shell_init_timeout" | "slot_unknown" | undefined,
  shopRuntimeId: undefined as string | undefined,
  failHistoryOnce: false,
  readingHistory: undefined as SequencedTimelineEvent[] | undefined,
  earlierResponse: "normal" as "normal" | "slow" | "failed",
  unnamed: false,
  replacedSessionId: undefined as string | undefined,
}));

function offlineSlot(state: NonNullable<SessionWorkspaceOptions["offlineSlot"]>): SlotSummary {
  const slot = { ...OFFLINE_SLOT, state, ...(state === "stopped" ? { session_name: STOPPED_TITLE } : {}) };
  if (harness.worktree === "linked") return { ...slot, session_name: "商店登录流程优化" };
  if (harness.worktree === "removed") return {
    ...slot, source_session_id: SESSION,
    workspace: { kind: "worktree", name: "lock-check", worktree_id: "a".repeat(64), available: false, removed: true, branch_status: "preserved" },
  };
  if (harness.worktree === "unavailable") return { ...slot, workspace: { kind: "worktree", name: "login-fix", available: false } };
  return slot;
}

vi.mock("@/lib/pi-air/relay-client", () => ({
  RelayClient: class implements DemoRelay {
    state = "idle";
    readonly ownerId: string;
    relayUrl = RELAY_URL;
    subscribed = false;
    readonly requests: ControlRequest[] = [];
    listeners = new Map<string, Set<Listener>>();
    quotaSequences = new Map<string, number>();
    private controlRoute?: OwnerRoute;
    private apiCompleted = false;
    completeApiRun() {
      if (!this.controlRoute) throw new Error("演示电脑尚未建立控制通道");
      this.apiCompleted = true;
      const ct = encodeControlEvent({ type: "completions_changed", control_version: CONTROL_VERSION, revision: 1 });
      this.emit("route", { ...this.controlRoute, target_owner_id: this.ownerId, delivery_id: crypto.randomUUID(), ct });
    }
    constructor(options: { identity: OwnerKeyPair }) {
      this.ownerId = publicKeyToRelayId(options.identity.publicKey);
      harness.relays.push(this);
    }
    on(event: string, listener: Listener) {
      const listeners = this.listeners.get(event) ?? new Set();
      listeners.add(listener);
      this.listeners.set(event, listeners);
      return () => { listeners.delete(listener); };
    }
    emit(event: string, value: unknown) { for (const listener of this.listeners.get(event) ?? []) listener(value); }
    async connect() {
      if (!harness.acceptReconnect) throw new Error("Demo Relay is disconnected");
      this.state = "open";
    }
    subscribeDevices() { this.subscribed = this.state === "open"; return this.subscribed; }
    sendControl() { return this.state === "open"; }
    sendRoute(route: OwnerRoute) {
      if (this.state !== "open" || route.purpose !== "control") return false;
      this.controlRoute = route;
      const request = decodeControlRequest(route.ct);
      this.requests.push(request);
      if (request.type === "resume_slot" && harness.resumeResult === "hold") return true;
      const slots: SlotSummary[] = SLOTS.slice();
      if (harness.shopRuntimeId) slots[0] = { ...slots[0], runtime_instance_id: harness.shopRuntimeId };
      if (harness.replacedSessionId || harness.unnamed) {
        slots[0] = { ...slots[0], session_id: harness.replacedSessionId ?? SESSION, session_name: undefined };
      }
      if (harness.worktree === "linked") {
        slots[0] = { ...slots[0], source_session_id: OFFLINE_SLOT.session_id, workspace: { kind: "worktree", name: "login-fix", available: true } };
      }
      if (harness.worktree === "long" || (harness.worktree === "switch" && harness.replacedSessionId)) {
        slots[0] = { ...slots[0], workspace: { kind: "worktree", name: harness.worktree === "long" ? LONG_WORKTREE : "login-fix", available: true } };
      }
      if (harness.offlineSlot) slots.push(offlineSlot(harness.offlineSlot));
      const header = { control_version: CONTROL_VERSION, in_reply_to: request.request_id, target_channel_id: request.channel_id, status: "ok" as const };
      const revision = this.apiCompleted ? 1 : 0;
      const failHistory = request.type === "read_session_history" && harness.failHistoryOnce;
      if (failHistory) harness.failHistoryOnce = false;
      const operation = request.type === "provider_manage" ? request.operation : undefined;
      const providers = harness.providers;
      let providerResult: ProviderResult | undefined;
      if (providers && operation?.kind === "read") providerResult = { snapshot: providers.snapshot };
      if (request.type === "provider_manage" && operation?.kind === "quotas" && providers?.quotaUpdates) {
        const { action, subscriptionId, groupId } = operation;
        if (action === "subscribe") this.quotaSequences.set(subscriptionId, 0);
        if (action === "unsubscribe") this.quotaSequences.delete(subscriptionId);
        if (action === "subscribe" || action === "refresh") {
          queueMicrotask(() => providers.quotaUpdates!(groupId, action, (update) => {
            const sequence = this.quotaSequences.get(subscriptionId);
            if (sequence === undefined || this.state !== "open") return;
            this.quotaSequences.set(subscriptionId, sequence + 1);
            const ct = encodeControlEvent({ type: "provider_quota", control_version: CONTROL_VERSION,
              target_channel_id: request.channel_id, project_id: request.project_id, group_id: groupId,
              subscription_id: subscriptionId, sequence: sequence + 1, update });
            this.emit("route", { ...route, target_owner_id: this.ownerId, delivery_id: crypto.randomUUID(), ct });
          }));
        }
        providerResult = { quotaSubscriptionId: subscriptionId };
      }
      const resumeError = harness.resumeResult === "rejected" ? "capacity"
        : harness.resumeResult === "shell_init_failed" || harness.resumeResult === "shell_init_timeout" || harness.resumeResult === "slot_unknown"
          ? harness.resumeResult : undefined;
      const response: ControlResponse | null = request.type === "page_activity"
        ? { ...header, type: "page_activity_result", result: { pairing_id: CONTROL, revision } }
        : request.type === "completion_list" ? { ...header, type: "completion_list_result", result: { revision,
          items: this.apiCompleted && (!request.slot_ids || request.slot_ids.includes(API.endpoint_id)) ? [{
            slot_id: API.endpoint_id, project_id: PROJECTS[1].project_id, session_id: API_SESSION, completed_at: DEMO_BASE_MS,
            revision, unread: true, kind: "run", result_id: "api-done", group_id: "export", status: "complete", empty: false,
          }] : [] } }
        : request.type === "resume_slot" && resumeError
        ? { ...header, type: "resume_slot_result", status: "error", error: { code: resumeError } } : failHistory
        ? { ...header, type: "read_session_history_result", status: "error", error: { code: "stale" } }
        : providerResult ? { ...header, type: "provider_manage_result", result: providerResult } : request.type === "list_projects"
        ? { ...header, type: "list_projects_result", result: { items: PROJECTS } }
        : request.type === "list_slots" ? { ...header, type: "list_slots_result", result: {
          items: slots.filter(({ slot_id }) => !request.slot_ids || request.slot_ids.includes(slot_id))
            .sort((a, b) => (b.created_at ?? -1) - (a.created_at ?? -1)),
        } } : request.type === "read_session_history" && harness.offlineSlot === "stopped" && request.slot_id === OFFLINE_SLOT.slot_id && request.session_id === OFFLINE_SLOT.session_id
          ? { ...header, type: "read_session_history_result", result: { slot_id: request.slot_id, session_id: request.session_id, leaf_id: LEAF, fragments: [],
            snapshot_id: "stopped", start_seq: 1, end_seq: 3, head_seq: 3,
            ...(request.checkpoint && { checkpoint_match: request.checkpoint.event_seq === 3 && request.checkpoint.event_id === "end" }),
            events: turn(request.session_id, harness.worktree === "removed" ? DEMO_BASE_MS - MINUTE : STOPPED_AT, STOPPED_TITLE, STOPPED_REPLY) } } : null;
      if (!response) return false;
      queueMicrotask(() => this.emit("route", { ...route, target_owner_id: this.ownerId, delivery_id: crypto.randomUUID(), ct: encodeControlResponse(response) }));
      return true;
    }
    close() { this.state = "closed"; this.subscribed = false; this.quotaSequences.clear(); this.emit("state", "closed"); }
  },
}));

vi.mock("@/lib/pi-air/peer-channel", () => ({
  PeerChannel: class implements DemoChannel {
    readonly channelId: string;
    readonly endpointId: string;
    readonly frames: DemoFrame[] = [];
    readonly sendUpload: import("@/lib/pi-air/file-route").SendUpload = (header, bytes, callbacks) => {
      if (this.closed || header.length !== bytes.byteLength) return false;
      this.frames.push(header);
      callbacks.sent();
      callbacks.admitted("accepted");
      return true;
    };
    syncHistory?: SequencedTimelineEvent[];
    closed = false;
    private readonly settings: DemoSettings = { model: harness.providers?.model ?? MODELS[0], thinking: "medium" };
    constructor(private readonly options: { channelId: string; endpoint: { endpointId: string }; onFrame: DemoChannel["emit"]; canSend?: (frame: ClientFrame) => boolean }) {
      this.channelId = options.channelId;
      this.endpointId = options.endpoint.endpointId;
      harness.channels.push(this);
    }
    send(frame: ClientFrame) {
      if (this.closed || this.options.canSend?.(frame) === false) return false;
      this.frames.push(frame);
      queueMicrotask(() => {
        if (this.closed) return;
        const response = demoReply(frame, this.settings, this.syncHistory);
        if (response) this.emit(response);
      });
      return true;
    }
    emit(frame: ServerFrame) {
      if (this.closed) return;
      if (frame.type !== "session_status") { this.options.onFrame(frame); return; }
      // 只固定状态确认时间，避免截图随采集时刻变化；动效和其他计时沿用真实时钟。
      const clock = vi.spyOn(Date, "now").mockReturnValue(DEMO_BASE_MS);
      try { this.options.onFrame(frame); } finally { clock.mockRestore(); }
    }
    close() { this.closed = true; }
  },
}));

function replyHeader(frame: ClientFrame) {
  return { protocol_version: 3 as const, target_channel_id: frame.channel_id, in_reply_to: frame.id };
}

function demoReply(frame: ClientFrame, settings: DemoSettings, syncHistory?: SequencedTimelineEvent[], modelOutcome = harness.modelOutcome): ServerFrame | undefined {
  const header = replyHeader(frame);
  switch (frame.type) {
    case "session_sync": {
      const history = syncHistory ?? harness.readingHistory;
      if (!history || frame.session_id !== SESSION) return;
      if (!syncHistory && harness.earlierResponse === "slow") return;
      if (!syncHistory && harness.earlierResponse === "failed") return { ...header, type: "protocol_error", code: "internal_error", message: "Demo earlier history unavailable" };
      const before = frame.before ?? history.at(-1)!.event_seq + 1;
      const events = history.filter(event => event.event_seq < before).slice(-(frame.limit ?? READING_PAGE_EVENTS));
      const eos = !events.length || events[0]!.event_seq === history[0]!.event_seq;
      return { ...header, type: "session_history_chunk", session_id: SESSION, leaf_id: LEAF, chunk_index: 0,
        events, fragments: [], final_chunk: true, ...(eos ? { eos: true } : { eos: false, next_before: events[0]!.event_seq }) };
    }
    case "ping": return { ...header, type: "pong" };
    case "list_models": {
      if (modelOutcome === "loading") return;
      if (modelOutcome === "error") return { ...header, type: "protocol_error", code: "internal_error", message: "Demo models unavailable" };
      const models = harness.providers ? [harness.providers.model, ...MODELS] : MODELS;
      return { ...header, type: "models_list", models: models.map(model => ({ ...model, available_thinking_levels: levelsFor(model) })),
        truncated: false, current: settings.model, provider_binding: harness.providers?.binding, thinking_level: settings.thinking,
        available_thinking_levels: levelsFor(settings.model) };
    }
    case "thinking_set": {
      if (settings.model.provider !== frame.provider || settings.model.id !== frame.model_id) {
        return { ...header, type: "protocol_error", code: "invalid_message", message: "Demo model changed" };
      }
      settings.thinking = frame.level;
      return { ...header, type: "action_ok", action: "thinking_set", thinking_level: settings.thinking };
    }
    case "model_set": {
      if (harness.holdModelSwitch) return;
      const models = harness.providers ? [harness.providers.model, ...MODELS] : MODELS;
      const model = models.find(item => item.provider === frame.provider && item.id === frame.model_id);
      if (!model) return;
      const levels = levelsFor(model);
      const ordered = thinkingLevelSchema.options;
      settings.model = model;
      settings.thinking = ordered.slice(ordered.indexOf(settings.thinking)).find(level => levels.includes(level)) ?? levels.at(-1) ?? "off";
      return { ...header, type: "action_ok", action: "model_set", model, provider_binding: harness.providers?.binding,
        thinking_level: settings.thinking, available_thinking_levels: levels };
    }
    case "list_commands": return { ...header, type: "commands_list", truncated: false, commands: [
      { name: "skill:review", source: "skill", description: "审查当前代码变更，检查常见错误、权限边界和测试覆盖情况。\n按风险排序，列出问题位置、触发条件与修复建议。" },
      { name: "release-notes", source: "prompt", description: "整理版本更新说明" },
      { name: "check-build", source: "extension", description: "检查本地构建结果" },
    ] };
    case "extension_info_request": return { ...header, type: "extension_info", version: "1.2.0" };
    case "session_status_subscribe": return {
      ...header, type: "session_status", session_id: frame.session_id, leaf_id: frame.leaf_id, subscription_id: frame.id,
      status: frame.session_id === API_SESSION ? { ...STATUS, branch: "refactor/order-export", extensions: [{ key: "ci", label: "CI", text: "验证进行中" }] }
        : { ...STATUS, model: settings.model, thinking_level: settings.thinking, provider_binding: harness.providers?.binding,
          context: harness.context ?? STATUS.context },
    };
    case "attachment_capabilities_request": return {
      ...header, type: "attachment_capabilities", session_id: frame.session_id, upload_scope: "demo-upload",
      max_file_bytes: ATTACHMENT_MAX_FILE_BYTES, max_message_bytes: ATTACHMENT_MAX_MESSAGE_BYTES, max_attachments: ATTACHMENT_MAX_COUNT,
      chunk_bytes: ATTACHMENT_CHUNK_BYTES, max_in_flight: ATTACHMENT_MAX_IN_FLIGHT,
    };
    default: return;
  }
}

const metadata = document.createElement("meta");
metadata.name = "pi-air-default-relay-url";
metadata.content = RELAY_URL;
beforeEach(() => {
  document.head.append(metadata);
  harness.relays.length = 0;
  harness.channels.length = 0;
  harness.acceptReconnect = true;
  harness.modelOutcome = "ready";
  harness.holdModelSwitch = false;
  harness.offlineSlot = undefined;
  harness.providers = undefined;
  harness.context = undefined;
  harness.resumeResult = undefined;
  harness.shopRuntimeId = undefined;
  harness.failHistoryOnce = false;
  harness.readingHistory = undefined;
  harness.earlierResponse = "normal";
  harness.replacedSessionId = undefined;
});
afterEach(() => {
  metadata.remove();
  Object.assign(CONNECTION_HINT_TIMING, defaultConnectionTiming);
  vi.restoreAllMocks();
});

function turn(session_id: string, timestamp: number, question: string, reply: string, done = true, offset = 0): SequencedTimelineEvent[] {
  const common = { session_id, leaf_id: LEAF, timestamp };
  const id = (name: string) => offset ? `${name}-${offset}` : name;
  const events: SequencedTimelineEvent[] = [
    { ...common, kind: "user", event_id: id("user"), event_seq: offset + 1, group_id: id("user-turn"), message_id: id("user"), origin: "pwa", sender_ref: SENDER, delivery: "normal", status: "committed", blocks: [{ type: "text", text: question }] },
    { ...common, timestamp: timestamp + 10_000, kind: "assistant", event_id: id("reply"), event_seq: offset + 2, group_id: id("reply-turn"), status: "complete", blocks: [{ type: "text", text: reply }] },
  ];
  if (done) events.push({ ...common, timestamp: timestamp + 36_000, kind: "run_end", event_id: id("end"), event_seq: offset + 3, group_id: id("reply-turn"), status: "complete" });
  return events;
}

export function loginConversation() {
  return turn(SESSION, DEMO_BASE_MS - 5 * MINUTE, "登录接口偶尔会超时，帮我查一下原因并修复。", `${LIVE_MARKER}\n\n**原因**：刷新令牌时会等待会话锁，另一个请求长时间持锁就会拖到网关超时。\n\n**改动**：给 \`refreshSession\` 的锁等待加上 2 秒上限。超时后返回 \`409\`，让客户端重试。\n\n**验证**：\`pnpm test session\` 12 项全部通过，包括新增的并发刷新用例。`);
}

export function backgroundConversation() {
  return turn(SESSION, DEMO_BASE_MS - 5 * MINUTE, "帮我排查登录超时，先在后台检查锁的释放路径。",
    "已派出子代理检查会话锁的释放路径。你可以继续发消息，检查结束后我会汇总结果。");
}

export function delegationConversation(): SequencedTimelineEvent[] {
  const timestamp = DEMO_BASE_MS - 5 * MINUTE;
  const [question, answer, end] = turn(SESSION, timestamp, "开一个独立工作树，检查刷新令牌时会话锁的释放路径。",
    "已在 `lock-check` 中启动独立会话。这里可以继续讨论登录超时的重试策略。");
  return [question!, { session_id: SESSION, leaf_id: LEAF, timestamp: timestamp + 1000, kind: "tool", group_id: "reply-turn",
    event_id: "created-tree", event_seq: 2, tool_call_id: "create", tool: "worktree_create", status: "complete", representation: "summary",
    tool_ref: { tool_call_id: "create", call_entry_id: "request-tree" }, summary: { action: "other" }, worktree_session_id: OFFLINE_SLOT.session_id },
  { ...answer!, event_seq: 3 }, { ...end!, event_seq: 4 }];
}

export function unnamedConversation() {
  return turn(SESSION, DEMO_BASE_MS - 5 * MINUTE, UNNAMED_QUESTION, "本周已完成登录超时修复和回归验证。下周先核对预发环境和回滚方案。");
}

export function loginConversationWithFollowups() {
  const followups = [
    ["也看一下网关超时日志的分布。", "超时主要出现在刷新令牌的请求上，同一用户的并发请求更容易碰到锁等待。\n\n已按请求 ID 对齐网关和服务端日志。"],
    ["确认超时返回的错误码。", "锁等待超过 2 秒返回 `409`；网关自己的超时仍保留 `504`。客户端可据此区分重试策略。"],
    ["刷新成功后要不要重试前一条请求？", "只重试幂等请求。带副作用的请求保留原状态，引导用户确认后再提交。"],
    ["补上锁释放的回归测试。", "已覆盖刷新正常结束、刷新抛错、等待超时三个分支，确认不会遗留持有者。"],
    ["并发测试有没有偶发失败？", "重复跑了 20 次，未出现不稳定用例。测试用屏障控制持锁顺序，不依赖固定延迟。"],
    ["超时会不会影响正常登录？", "不会。正常请求不用等锁，登录成功流程和刷新前的校验顺序保持不变。"],
    ["灰度阶段怎么观察？", "先在测试环境看刷新请求的等待分位值，再对比灰度前后的登录成功率。"],
    ["最后检查一下监控和回滚说明。", "已补充锁等待耗时、`409` 比例和刷新失败率三项观测指标。回滚时不需要迁移数据。"],
    ["再核对一下并发刷新后的会话状态。", "已确认刷新后的请求继续使用同一个会话，等待超时不会清除有效身份。\n\n已整理正常刷新、等待超时和异常释放的验收结果；长对话回看时保持当前阅读位置。"],
  ] as const;
  return [...loginConversation(), ...followups.flatMap(([question, reply], index) =>
    turn(SESSION, DEMO_BASE_MS + index * MINUTE, question, reply, true, 3 * (index + 1)))];
}

export const WITHDRAW_QUESTION = "也看一下网关超时日志的分布。";
export function messageWithdrawConversation() {
  return loginConversationWithFollowups().slice(0, 9);
}

export function emitLoginReply(channel: DemoChannel, eventSeq: number, text: string) {
  const scope = { session_id: SESSION, leaf_id: LEAF };
  const eventId = `login-output-${eventSeq}`;
  channel.emit({ protocol_version: 3, type: "timeline_event", ...scope, event: {
    ...scope, kind: "assistant", event_seq: eventSeq, event_id: eventId, group_id: eventId,
    timestamp: DEMO_BASE_MS + 10 * MINUTE, status: "complete", blocks: [{ type: "text", text }],
  } });
}

export async function failNextLocalTimelineWrite() {
  const db = await openPwaDatabase();
  vi.spyOn(db.events, "bulkPut").mockRejectedValueOnce(new DOMException("Demo workspace is out of space", "QuotaExceededError"));
}

export function visualReviewConversation(): SequencedTimelineEvent[] {
  const first = turn(SESSION, DEMO_BASE_MS, "先确认登录超时的原因。", "并发刷新会等待同一把会话锁。");
  const toolScope = { kind: "tool", session_id: SESSION, leaf_id: LEAF, timestamp: DEMO_BASE_MS + 1000,
    status: "complete", group_id: "reply-turn", truncated: false } as const;
  return [first[0]!,
    { ...toolScope, event_id: "review-read", event_seq: 2, tool_call_id: "review-read", tool: "read", args: { path: "src/session/refresh.ts" }, result: "refreshSession" },
    { ...toolScope, event_id: "review-run", event_seq: 3, tool_call_id: "review-run", tool: "bash", args: { command: "pnpm test session" }, result: "12 passed" },
    ...first.slice(1).map(event => ({ ...event, event_seq: event.event_seq + 2 })),
    ...turn(SESSION, DEMO_BASE_MS + MINUTE, "超时后业务要怎么处理？", "返回 409，只重试幂等请求。", true, 5),
    ...turn(SESSION, DEMO_BASE_MS + 2 * MINUTE, "最后确认回归结果。", "12 项用例全部通过。", true, 8),
  ];
}

export function compactProcessConversation(): SequencedTimelineEvent[] {
  const [question, reply, completion] = turn(SESSION, DEMO_BASE_MS, "先查一下登录超时，再跑回归测试。",
    "已定位到会话锁：两个请求同时刷新令牌时，后到的请求会一直等锁。\n\n我给锁等待加了超时上限，接下来验证并发刷新的用例。");
  const toolScope = { kind: "tool", session_id: SESSION, leaf_id: LEAF, status: "complete", group_id: "reply-turn", truncated: false } as const;
  return [question!,
    { ...toolScope, timestamp: DEMO_BASE_MS + 1_000, event_id: "compact-read", event_seq: 2, tool_call_id: "compact-read", tool: "read", args: { path: "src/session/refresh.ts" }, result: "refreshSession" },
    { ...reply!, event_seq: 3 },
    { ...toolScope, timestamp: DEMO_BASE_MS + 11_000, event_id: "compact-run", event_seq: 4, tool_call_id: "compact-run", tool: "bash", args: { command: "pnpm test session" }, result: "12 passed" },
    { kind: "assistant", session_id: SESSION, leaf_id: LEAF, group_id: "reply-turn", status: "complete", event_id: "compact-final", event_seq: 5,
      timestamp: DEMO_BASE_MS + 12_000, blocks: [{ type: "text", text: "并发刷新与等待超时的回归均已通过。" }] },
    { ...completion!, event_seq: 6 },
  ];
}

export function orderConversation() {
  return turn(API_SESSION, DEMO_BASE_MS - 2 * MINUTE, "把订单导出改成分批写入，先验证内存占用。", RUN_MARKER, false);
}

async function seedWorkspace({ history = true, offlineSlot, worktree, failHistoryOnce, evicted, statusOnly }: SessionWorkspaceOptions) {
  const db = await openPwaDatabase();
  await Promise.all(db.tables.map((table) => table.clear()));
  const identity = await generateOwnerKeyPair();
  await db.identities.put({ id: "owner", publicKey: toStoredKey(identity.publicKey), secretKey: toStoredKey(identity.privateKey), createdAt: DEMO_BASE_MS });
  await db.devices.put({ id: makePwaDeviceId(DEVICE), deviceId: DEVICE, nickname: "工作电脑", relayUrl: RELAY_URL, pairedAt: new Date(DEMO_BASE_MS).toISOString() });
  // 最近打开的是较早创建的会话；恢复选择不应改变组内顺序。
  await db.settings.put({ key: "workspace_session", value: [DEVICE, SHOP.endpoint_id, SESSION].join("\u0000") });
  if (evicted) await db.slots.put({ ...OFFLINE_SLOT, id: makePwaEndpointId(DEVICE, OFFLINE_SLOT.slot_id), deviceId: DEVICE,
    state: "stopped", session_name: STOPPED_TITLE, updatedAt: STOPPED_AT });
  // 移除场景从空缓存点击来源链接，经真实控制客户端只读回查。
  if (offlineSlot === "stopped" && worktree !== "removed" && worktree !== "linked" && !failHistoryOnce) {
    if (statusOnly) {
      const scope = { deviceId: DEVICE, endpointId: OFFLINE_SLOT.slot_id, sessionId: OFFLINE_SLOT.session_id, leafId: null };
      await saveTimelineSessionDetails(scope, { name: STOPPED_TITLE, model: MODELS[0].name, thinking: "medium" });
      const projectId = OFFLINE_SLOT.project_id;
      const groupId = '45454545-4545-4545-8545-454545454545';
      const id = '67676767-6767-4767-8767-676767676767';
      const batch = displayOrder(DEMO_BASE_MS);
      await db.sessions.update(makeTimelineScopeId(scope), {
        lastStatus: { context: STATUS.context, usage: STATUS.usage, branch: STATUS.branch, updatedAt: DEMO_BASE_MS,
          extensions: [{ label: '检查进度', text: '3 / 5' }] },
        modelDisplay: { projectId, modelId: MODELS[0].id, provider: 'pm', channelKind: 'api_key',
          binding: { groupId, groupName: '日常开发', channel: '演示线路', imageAccount: '插画工作室', stale: false } },
        quotaSnapshot: { projectId, groupId, batch, rows: [{ id, order: displayOrder(DEMO_BASE_MS), successBatch: batch,
          entry: { id, name: '演示线路', value: { kind: 'deepseek', balances: [{ currency: 'CNY', balance: 68.5 }] } } }] },
      });
    } else await saveHistory(OFFLINE_SLOT.session_id, STOPPED_AT, STOPPED_TITLE, STOPPED_REPLY, OFFLINE_SLOT.slot_id);
  }
  if (!history) return;
  await Promise.all([
    saveHistory("aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaaa", DEMO_BASE_MS - 2 * HOUR, HISTORY_TITLE, HISTORY_REPLY),
    saveHistory("aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaaa", DEMO_BASE_MS - 26 * HOUR, "补充会话锁的并发测试", "新增了等待超时和锁释放两条用例。"),
    saveHistory("aaaaaaa3-aaaa-4aaa-8aaa-aaaaaaaaaaaa", DEMO_BASE_MS - 50 * HOUR, "整理网关错误日志", "按请求 ID 关联了网关与服务日志。"),
  ]);
}

async function saveHistory(sessionId: string, timestamp: number, question: string, reply: string, endpointId = SHOP.endpoint_id) {
  const scope = { deviceId: DEVICE, endpointId, sessionId, leafId: LEAF };
  await mergeTimelineEvents(scope, turn(sessionId, timestamp, question, reply));
  await saveTimelineSessionDetails(scope, { name: question, model: MODELS[0].name, thinking: "medium",
    lastStatus: { context: STATUS.context, usage: STATUS.usage, branch: STATUS.branch, updatedAt: timestamp + MINUTE } });
}

type SessionWorkspaceOptions = {
  providers?: { snapshot: ProviderSnapshot; binding: ProviderBinding; model: WireModel;
    quotaUpdates?: (groupId: string, action: "subscribe" | "refresh", emit: (event: ProviderQuotaEvent["update"]) => void) => void };
  context?: SessionStatus["context"];
  dark?: boolean;
  largeText?: boolean;
  textSize?: PwaTextSize;
  offline?: boolean;
  evicted?: boolean;
  offlineSlot?: "stopped" | "unknown";
  worktree?: "switch" | "unavailable" | "removed" | "long" | "linked";
  history?: boolean;
  statusOnly?: boolean;
  reading?: boolean;
  modelOutcome?: typeof harness.modelOutcome;
  holdModelSwitch?: boolean;
  resumeResult?: typeof harness.resumeResult;
  failHistoryOnce?: boolean;
  unnamed?: boolean;
};

export async function mountSessionWorkspace(layout: SceneLayout, options: SessionWorkspaceOptions = {}) {
  await prepareScene(layout, { appearance: options.dark ? "dark" : "light" });
  if (options.textSize || options.largeText) {
    previewTextSize(options.textSize ?? "large");
    onTestFinished(resetTextSizeStateForTest);
  }
  if (options.offline) vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
  harness.modelOutcome = options.modelOutcome ?? "ready";
  harness.holdModelSwitch = options.holdModelSwitch ?? false;
  harness.offlineSlot = options.offlineSlot;
  harness.worktree = options.worktree;
  if (options.worktree === "long" && layout === "desktop") localStorage.setItem(SIDEBAR_WIDTH_KEY, String(SIDEBAR_MIN_WIDTH));
  harness.providers = options.providers;
  harness.context = options.context;
  harness.resumeResult = options.resumeResult;
  harness.failHistoryOnce = options.failHistoryOnce ?? false;
  harness.unnamed = options.unnamed ?? false;
  await seedWorkspace(options);
  if (options.reading) {
    const target = { deviceId: DEVICE, endpointId: SHOP.endpoint_id, sessionId: SESSION, leafId: LEAF };
    await mergeTimelineEvents(target, loginConversation());
    new SessionPositionStore().set(positionKey(target), { following: false,
      row: "user", block: null, rowOffsetTop: 24, offsetTop: 24, anchorEvent: { eventSeq: 1, eventId: "user" }, boundary: { eventSeq: 3, eventId: "end" } });
  }
  await renderScene(<PwaApp />);
  await vi.waitFor(() => expect(harness.relays[0]).toBeDefined());
  const relay = harness.relays[0]!;
  if (!options.offline) {
    await vi.waitFor(() => expect(relay.subscribed).toBe(true));
    emitDiscovery(relay);
  }
  return { relay };
}

export function emitDiscovery(relay: DemoRelay) {
  const shop = harness.shopRuntimeId ? { ...SHOP, runtime_instance_id: harness.shopRuntimeId } : SHOP;
  const frame: ControlFrame = { type: "device_state", device_id: DEVICE, control_runtime_id: CONTROL, online: true, control_version: CONTROL_VERSION, session_version: 3, host_build: 0, endpoints: [shop, API] };
  relay.emit("control", frame);
}

export function disconnectComputer(relay: DemoRelay) {
  const frame: ControlFrame = { type: "device_offline", device_id: DEVICE, control_runtime_id: CONTROL };
  relay.emit("control", frame);
}

export function publishWorking(relay: DemoRelay, endpoint: typeof SHOP, working: boolean) {
  const frame: ControlFrame = { type: "endpoint_upserted", device_id: DEVICE, control_runtime_id: CONTROL,
    endpoint: { ...endpoint, metadata: { ...endpoint.metadata, working } } };
  relay.emit("control", frame);
}

async function waitForChannel(endpoint: typeof SHOP, count: number): Promise<DemoChannel> {
  await vi.waitFor(() => expect(harness.channels).toHaveLength(count));
  const channel = harness.channels.at(-1)!;
  expect(channel.endpointId).toBe(endpoint.endpoint_id);
  await request(channel, "session_hello");
  return channel;
}

export function defaultSession(count = 1) {
  return waitForChannel(SHOP, count);
}

export async function replaceDefaultRuntime(relay: DemoRelay) {
  const count = harness.channels.length;
  harness.shopRuntimeId = crypto.randomUUID();
  const frame: ControlFrame = { type: "endpoint_upserted", device_id: DEVICE, control_runtime_id: CONTROL,
    endpoint: { ...SHOP, runtime_instance_id: harness.shopRuntimeId } };
  relay.emit("control", frame);
  const next = await defaultSession(count + 1);
  // 同一会话换代时，正式客户端可能先只核对一条已缓存的分支检查点。
  next.syncHistory = loginConversation();
  return next;
}

export function replaceDefaultSession(channel: DemoChannel, nextSessionId?: string) {
  const count = harness.channels.length;
  harness.replacedSessionId = nextSessionId;
  channel.emit({ protocol_version: 3, type: "bye", session_id: SESSION, leaf_id: LEAF, reason: "session_replaced" });
  return waitForChannel(SHOP, count + 1);
}

export function onlineSession(endpoint: typeof SHOP, container: Pick<typeof page, "getByRole"> = page) {
  const slot = SLOTS.find(({ slot_id }) => slot_id === endpoint.endpoint_id)!;
  const project = PROJECTS.find(({ project_id }) => project_id === slot.project_id)!;
  const sessions = container.getByRole("region", { name: getMessages().chat.sessions, exact: true });
  return sessions.getByRole("button", { name: project.name, exact: true }).or(sessions.getByRole("button", { name: endpoint.metadata.name, exact: true }));
}

export async function pickSession(endpoint: typeof SHOP) {
  const count = harness.channels.length;
  await onlineSession(endpoint).click();
  return waitForChannel(endpoint, count + 1);
}

export async function request<T extends DemoFrame["type"]>(channel: DemoChannel, type: T) {
  const latest = () => channel.frames.findLast((frame): frame is Extract<DemoFrame, { type: T }> => frame.type === type);
  await vi.waitFor(() => expect(latest()).toBeDefined());
  return latest()!;
}

export async function rejectHeldModelSwitch(channel: DemoChannel, change: Extract<ClientFrame, { type: "model_set" }>) {
  const queries = () => channel.frames.filter(frame => frame.type === "list_models");
  expect(queries()).toHaveLength(1);
  // 先扣住失败后的新查询，场景可在回读前继续操作输入框。
  harness.modelOutcome = "loading";
  channel.emit({ ...replyHeader(change), type: "action_error", action: "model_set", error: "Demo model switch rejected" });
  await vi.waitFor(() => expect(queries()).toHaveLength(2));
  const [initial, readback] = queries();
  expect(readback.id).not.toBe(initial.id);
  expect(readback).toMatchObject({ channel_id: channel.channelId, session_id: change.session_id, leaf_id: change.leaf_id });
  return (outcome: "ready" | "error") => {
    // 被拒绝的模型写入未修改替身状态；成功读回仍是初次握手的模型。
    channel.emit(demoReply(readback, { model: MODELS[0], thinking: "medium" }, undefined, outcome)!);
  };
}

export async function ready(channel: DemoChannel, events: SequencedTimelineEvent[] = channel.syncHistory ?? [], sessionId = SESSION) {
  const hello = await request(channel, "session_hello");
  const leaf_id = events.length ? LEAF : null;
  const envelope = { protocol_version: 3 as const, target_channel_id: channel.channelId, session_id: sessionId, leaf_id };
  const name = harness.unnamed && sessionId === SESSION ? undefined : SLOTS.find((slot) => slot.session_id === sessionId)?.session_name;
  channel.emit({ ...envelope, type: "session_ready", in_reply_to: hello.id, head_seq: events.at(-1)?.event_seq ?? 0, self_sender_ref: SENDER, tool_details: 1,
    background_active: false, ...(sessionId === API_SESSION && { group_id: "reply-turn" }),
    ...(name === undefined ? {} : { session_name: name }) });
  if (events.length && !channel.syncHistory) {
    const sync = await request(channel, "session_sync");
    channel.emit({ ...envelope, type: "session_history_chunk", in_reply_to: sync.id, chunk_index: 0, events, fragments: [], final_chunk: true, eos: true });
  }
  await expect.element(page.getByRole("button", { name: "Pi 命令", exact: true })).toBeEnabled();
}

export async function readyReadingWindow(channel: DemoChannel) {
  harness.readingHistory = [...loginConversation(), ...Array.from({ length: READING_TURN_COUNT - 1 }, (_, index) => turn(SESSION,
    DEMO_BASE_MS + index * MINUTE, index === READING_TURN_COUNT - 2 ? READING_LATEST_QUESTION : `第 ${index + 2} 组验证`,
    index === READING_TURN_COUNT - 2 ? READING_LATEST_REPLY : "已核对刷新后的登录状态。", true, (index + 1) * 3)).flat()];
  const hello = await request(channel, "session_hello");
  channel.emit({ protocol_version: 3, type: "session_ready", target_channel_id: channel.channelId, session_id: SESSION,
    leaf_id: LEAF, in_reply_to: hello.id, head_seq: harness.readingHistory.at(-1)!.event_seq,
    self_sender_ref: SENDER, tool_details: 1, background_active: false });
  await expect.element(page.getByRole("button", { name: "Pi 命令", exact: true })).toBeEnabled();
  await expect.element(page.getByText(READING_LATEST_REPLY, { exact: true })).toBeVisible();
}

export function simulateEarlierHistory(channel: DemoChannel, response: "failed" | "slow") {
  const start = channel.frames.length;
  harness.earlierResponse = response;
  return () => channel.frames.slice(start).filter(frame => frame.type === "session_sync");
}

export function emitStreaming(channel: DemoChannel) {
  channel.emit({ protocol_version: 3, type: "timeline_partial", session_id: API_SESSION, leaf_id: LEAF,
    group_id: "reply-turn", partial_id: "orders-stream:assistant:0", kind: "assistant", status: "delta", delta: `${STREAM_MARKER}\n\n下一步比对重构前后的导出结果。` });
}

export function emitQueue(channel: DemoChannel) {
  channel.emit({ protocol_version: 3, type: "queued_message_state", session_id: API_SESSION, leaf_id: LEAF, snapshot_id: "2", chunk_index: 0, final: true,
    items: [
      { id: "queue-one", attachment_count: 0, text: "顺便验证 10 万行数据的导出耗时。", sender_ref: SENDER, insertable: true, editable: true, created_at: DEMO_BASE_MS },
      { id: "queue-two", attachment_count: 2, text: "检查 CSV 单元格中的逗号与换行。", sender_ref: "other-terminal", insertable: false, editable: true, created_at: DEMO_BASE_MS + 1000 },
    ],
  });
}

export async function requestAttachmentBegin(channel: DemoChannel) {
  const status = await request(channel, "attachment_status_request");
  const upload = { protocol_version: 3 as const, target_channel_id: channel.channelId, session_id: status.session_id, upload_scope: status.upload_scope, upload_id: status.upload_id };
  channel.emit({ ...upload, type: "attachment_error", in_reply_to: status.id, code: "not_found", retryable: false });
  return { upload, begin: await request(channel, "attachment_begin") };
}

export async function emitAutoRetry(channel: DemoChannel) {
  const subscription = await request(channel, "retry_subscribe");
  channel.emit({ protocol_version: 3, type: "retry_state", target_channel_id: channel.channelId, session_id: subscription.session_id, subscription_id: subscription.id,
    revision: 0, status: "waiting", retry_id: "demo-retry", attempt: 2, max_attempts: 3, remaining_ms: 30_000, can_cancel: true });
}

export function fastConnectionHints(retry: boolean) {
  CONNECTION_HINT_TIMING.reconnectingMs = 0;
  if (retry) CONNECTION_HINT_TIMING.retryMs = 0;
}

export function dropRelay(relay: DemoRelay) {
  harness.acceptReconnect = false;
  relay.close();
}

export function dropNetwork() {
  vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
  window.dispatchEvent(new Event("offline"));
}
