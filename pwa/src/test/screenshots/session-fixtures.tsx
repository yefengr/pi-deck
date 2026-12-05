import { afterEach, beforeEach, expect, vi } from "vitest";
import { page } from "vitest/browser";
import {
  ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES, ATTACHMENT_MAX_IN_FLIGHT, ATTACHMENT_MAX_MESSAGE_BYTES,
  MODEL_THINKING_LEVELS_CAPABILITY, type ClientFrame, type SequencedTimelineEvent, type ServerFrame, type SessionStatus,
} from "@pi-deck/protocol/session";
import { decodeControlRequest, encodeControlResponse, type ControlResponse, type ProjectSummary, type SlotSummary } from "@pi-deck/protocol/control";
import type { OwnerRoute } from "@pi-deck/protocol/outer";
import { PwaApp } from "@/components/pwa/pwa-app";
import { getMessages } from "@/lib/i18n";
import { generateOwnerKeyPair, publicKeyToRelayId } from "@/lib/pi-deck/crypto";
import type { ControlFrame, OwnerKeyPair, ThinkingLevel, WireModel } from "@/lib/pi-deck/types";
import { CONNECTION_HINT_TIMING } from "@/lib/pwa/connection-hint";
import { makePwaDeviceId, openPwaDatabase } from "@/lib/pwa/db";
import { writeStoredDrafts } from "@/lib/pwa/draft-storage";
import { toStoredKey } from "@/lib/pwa/runtime";
import { mergeTimelineEvents, saveTimelineSessionDetails } from "@/lib/pwa/timeline-store";
import { prepareScene, renderScene, type SceneLayout } from "./scenes";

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
const SLOTS: SlotSummary[] = [
  { slot_id: SHOP.endpoint_id, project_id: PROJECTS[0].project_id, session_id: SESSION, runtime_instance_id: SHOP.runtime_instance_id, state: "ready" },
  { slot_id: API.endpoint_id, project_id: PROJECTS[1].project_id, session_id: API_SESSION, runtime_instance_id: API.runtime_instance_id, state: "running" },
];
export const LEAF = "leaf-demo";
const SENDER = "demo-sender";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const defaultConnectionTiming = { ...CONNECTION_HINT_TIMING };
export const HISTORY_TITLE = "给 README 补充自托管说明";
export const HISTORY_REPLY = "已补充自托管步骤，重新部署时可沿用现有数据卷。";
export const LIVE_MARKER = "登录超时已修复。";
export const RUN_MARKER = "导出链路已经拆分成分页读取和文件写入两步。";
export const STREAM_MARKER = "正在把订单明细逐批写入 CSV，避免一次性读入内存。";
const MODELS: WireModel[] = [
  { provider: "demo", id: "atlas-pro", name: "Atlas Pro", reasoning: true, context_window: 200_000, vision: true },
  { provider: "demo", id: "atlas-fast", name: "Atlas Fast", reasoning: true, context_window: 128_000, vision: true },
  { provider: "local", id: "cedar-code", name: "Cedar Code", reasoning: false, context_window: 32_000, vision: false },
];
export const THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high", "xhigh"];
const STATUS: SessionStatus = {
  context: { tokens: 84_000, window: 200_000, auto_compact: true, level: "normal" },
  usage: { input: 121_000, output: 4_800, cache_read: 84_000, cache_write: 12_000, cost: 0.226, cache_hit_rate_session: 68.7, cache_hit_rate_latest: 92.4 },
  branch: "fix/session-timeout", extensions: [{ key: "ci", label: "CI", text: "12 项测试通过" }],
};

// 沿用 README 截图的传输替身：PwaApp、IndexedDB 和各界面状态走正式代码，所有回包都留在浏览器内。
type Listener = (value: unknown) => void;
type DemoRelay = { state: string; subscribed: boolean; emit: (event: string, value: unknown) => void; close: () => void };
type DemoChannel = { channelId: string; endpointId: string; frames: ClientFrame[]; closed: boolean; emit: (value: ServerFrame) => void };
const harness = vi.hoisted(() => ({ relays: [] as DemoRelay[], channels: [] as DemoChannel[], acceptReconnect: true, modelOutcome: "ready" as "ready" | "loading" | "error" }));

vi.mock("@/lib/pi-deck/relay-client", () => ({
  RelayClient: class implements DemoRelay {
    state = "idle";
    readonly ownerId: string;
    relayUrl = RELAY_URL;
    subscribed = false;
    listeners = new Map<string, Set<Listener>>();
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
      const request = decodeControlRequest(route.ct);
      const header = { control_version: 1 as const, in_reply_to: request.request_id, target_channel_id: request.channel_id, status: "ok" as const };
      const response: ControlResponse | null = request.type === "list_projects"
        ? { ...header, type: "list_projects_result", result: { items: PROJECTS } }
        : request.type === "list_slots" ? { ...header, type: "list_slots_result", result: { items: SLOTS } } : null;
      if (!response) return false;
      queueMicrotask(() => this.emit("route", { ...route, target_owner_id: this.ownerId, delivery_id: crypto.randomUUID(), ct: encodeControlResponse(response) }));
      return true;
    }
    close() { this.state = "closed"; this.subscribed = false; this.emit("state", "closed"); }
  },
}));

vi.mock("@/lib/pi-deck/peer-channel", () => ({
  PeerChannel: class implements DemoChannel {
    readonly channelId: string;
    readonly endpointId: string;
    readonly frames: ClientFrame[] = [];
    closed = false;
    private readonly receive: DemoChannel["emit"];
    constructor(options: { channelId: string; endpoint: { endpointId: string }; onFrame: DemoChannel["emit"] }) {
      this.channelId = options.channelId;
      this.endpointId = options.endpoint.endpointId;
      this.receive = options.onFrame;
      harness.channels.push(this);
    }
    send(frame: ClientFrame) {
      if (this.closed) return false;
      this.frames.push(frame);
      queueMicrotask(() => {
        if (this.closed) return;
        const response = demoReply(frame);
        if (response) this.emit(response);
      });
      return true;
    }
    emit(frame: ServerFrame) { if (!this.closed) this.receive(frame); }
    close() { this.closed = true; }
  },
}));

function demoReply(frame: ClientFrame): ServerFrame | undefined {
  const header = { protocol_version: 2 as const, target_channel_id: frame.channel_id, in_reply_to: frame.id };
  switch (frame.type) {
    case "ping": return { ...header, type: "pong", ...(frame.model_thinking_levels ? { model_thinking_levels: MODEL_THINKING_LEVELS_CAPABILITY } : {}) };
    case "list_models": {
      if (harness.modelOutcome === "loading") return;
      if (harness.modelOutcome === "error") return { ...header, type: "protocol_error", code: "internal_error", message: "Demo models unavailable" };
      return { ...header, type: "models_list", models: MODELS, current: MODELS[0], thinking_level: "medium",
        ...(frame.model_thinking_levels ? { available_thinking_levels: THINKING_LEVELS } : {}) };
    }
    case "list_commands": return { ...header, type: "commands_list", truncated: false, commands: [
      { name: "skill:review", source: "skill" }, { name: "release-notes", source: "prompt" }, { name: "check-build", source: "extension" },
    ] };
    case "extension_info_request": return { ...header, type: "extension_info", version: "1.2.0" };
    case "session_status_subscribe": return {
      ...header, type: "session_status", session_id: frame.session_id, leaf_id: frame.leaf_id, subscription_id: frame.id,
      status: frame.session_id === API_SESSION ? { ...STATUS, branch: "refactor/order-export", extensions: [{ key: "ci", label: "CI", text: "验证进行中" }] } : STATUS,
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
metadata.name = "pi-deck-default-relay-url";
metadata.content = RELAY_URL;
beforeEach(() => {
  document.head.append(metadata);
  harness.relays.length = 0;
  harness.channels.length = 0;
  harness.acceptReconnect = true;
  harness.modelOutcome = "ready";
});
afterEach(() => {
  metadata.remove();
  Object.assign(CONNECTION_HINT_TIMING, defaultConnectionTiming);
  vi.restoreAllMocks();
});

function turn(session_id: string, timestamp: number, question: string, reply: string, done = true): SequencedTimelineEvent[] {
  const common = { session_id, leaf_id: LEAF, timestamp };
  const events: SequencedTimelineEvent[] = [
    { ...common, kind: "user", event_id: "user", event_seq: 1, group_id: "user-turn", message_id: "user", origin: "pwa", sender_ref: SENDER, delivery: "normal", status: "committed", blocks: [{ type: "text", text: question }] },
    { ...common, timestamp: timestamp + 10_000, kind: "assistant", event_id: "reply", event_seq: 2, group_id: "reply-turn", status: "complete", blocks: [{ type: "text", text: reply }] },
  ];
  if (done) events.push({ ...common, timestamp: timestamp + 36_000, kind: "run_end", event_id: "end", event_seq: 3, group_id: "reply-turn", status: "complete" });
  return events;
}

export function loginConversation() {
  return turn(SESSION, Date.now() - 5 * MINUTE, "登录接口偶尔会超时，帮我查一下原因并修复。", `${LIVE_MARKER}\n\n**原因**：刷新令牌时会等待会话锁，另一个请求长时间持锁就会拖到网关超时。\n\n**改动**：给 \`refreshSession\` 的锁等待加上 2 秒上限。超时后返回 \`409\`，让客户端重试。\n\n**验证**：\`pnpm test session\` 12 项全部通过，包括新增的并发刷新用例。`);
}

export function orderConversation() {
  return turn(API_SESSION, Date.now() - 2 * MINUTE, "把订单导出改成分批写入，先验证内存占用。", RUN_MARKER, false);
}

async function seedWorkspace(withHistory: boolean) {
  const db = await openPwaDatabase();
  await Promise.all(db.tables.map((table) => table.clear()));
  const identity = await generateOwnerKeyPair();
  await db.identities.put({ id: "owner", publicKey: toStoredKey(identity.publicKey), secretKey: toStoredKey(identity.privateKey), createdAt: Date.now() });
  await db.devices.put({ id: makePwaDeviceId(DEVICE), deviceId: DEVICE, nickname: "工作电脑", relayUrl: RELAY_URL, pairedAt: "2026-09-20T08:00:00.000Z" });
  if (!withHistory) return;
  const now = Date.now();
  await Promise.all([
    saveHistory("aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaaa", now - 2 * HOUR, HISTORY_TITLE, HISTORY_REPLY),
    saveHistory("aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaaa", now - 26 * HOUR, "补充会话锁的并发测试", "新增了等待超时和锁释放两条用例。"),
    saveHistory("aaaaaaa3-aaaa-4aaa-8aaa-aaaaaaaaaaaa", now - 50 * HOUR, "整理网关错误日志", "按请求 ID 关联了网关与服务日志。"),
  ]);
}

async function saveHistory(sessionId: string, timestamp: number, question: string, reply: string) {
  const scope = { deviceId: DEVICE, endpointId: SHOP.endpoint_id, sessionId, leafId: LEAF };
  await mergeTimelineEvents(scope, turn(sessionId, timestamp, question, reply));
  await saveTimelineSessionDetails(scope, { name: question, model: MODELS[0].name, thinking: "medium" });
}

type SessionWorkspaceOptions = {
  dark?: boolean;
  offline?: boolean;
  history?: boolean;
  modelOutcome?: typeof harness.modelOutcome;
  resumeDraft?: string;
};

export async function mountSessionWorkspace(layout: SceneLayout, options: SessionWorkspaceOptions = {}) {
  await prepareScene(layout, { appearance: options.dark ? "dark" : "light" });
  if (options.offline) vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
  harness.modelOutcome = options.modelOutcome ?? "ready";
  await seedWorkspace(options.history ?? true);
  if (options.resumeDraft !== undefined) {
    writeStoredDrafts({ [JSON.stringify([DEVICE, "resume", SHOP.endpoint_id, SESSION])]: options.resumeDraft });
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
  const frame: ControlFrame = { type: "device_state", device_id: DEVICE, control_runtime_id: CONTROL, online: true, endpoints: [SHOP, API] };
  relay.emit("control", frame);
}

async function waitForChannel(endpoint: typeof SHOP, count: number): Promise<DemoChannel> {
  await vi.waitFor(() => expect(harness.channels).toHaveLength(count));
  const channel = harness.channels.at(-1)!;
  expect(channel.endpointId).toBe(endpoint.endpoint_id);
  await request(channel, "session_hello");
  return channel;
}

export function defaultSession() {
  return waitForChannel(SHOP, 1);
}

export function onlineSession(endpoint: typeof SHOP, container: Pick<typeof page, "getByRole"> = page) {
  const slot = SLOTS.find(({ slot_id }) => slot_id === endpoint.endpoint_id)!;
  const project = PROJECTS.find(({ project_id }) => project_id === slot.project_id)!;
  const online = container.getByRole("region", { name: getMessages().chat.onlineSessions, exact: true });
  return online.getByRole("button", { name: `${project.name} ${slot.session_id.slice(0, 8)}`, exact: true });
}

export async function pickSession(endpoint: typeof SHOP) {
  const count = harness.channels.length;
  await onlineSession(endpoint).click();
  return waitForChannel(endpoint, count + 1);
}

export async function request<T extends ClientFrame["type"]>(channel: DemoChannel, type: T) {
  const latest = () => channel.frames.findLast((frame): frame is Extract<ClientFrame, { type: T }> => frame.type === type);
  await vi.waitFor(() => expect(latest()).toBeDefined());
  return latest()!;
}

export async function ready(channel: DemoChannel, events: SequencedTimelineEvent[] = [], sessionId = SESSION) {
  const hello = await request(channel, "session_hello");
  const leaf_id = events.length ? LEAF : null;
  const envelope = { protocol_version: 2 as const, target_channel_id: channel.channelId, session_id: sessionId, leaf_id };
  channel.emit({ ...envelope, type: "session_ready", in_reply_to: hello.id, head_seq: events.at(-1)?.event_seq ?? 0, self_sender_ref: SENDER, tool_details: 1 });
  if (events.length) {
    const sync = await request(channel, "session_sync");
    channel.emit({ ...envelope, type: "session_history_chunk", in_reply_to: sync.id, chunk_index: 0, events, fragments: [], final_chunk: true, eos: true });
  }
  await expect.element(page.getByRole("button", { name: "Pi 命令", exact: true })).toBeEnabled();
}

export function emitStreaming(channel: DemoChannel) {
  channel.emit({ protocol_version: 2, type: "timeline_partial", session_id: API_SESSION, leaf_id: LEAF,
    group_id: "reply-turn", partial_id: "orders-stream:assistant:0", kind: "assistant", status: "delta", delta: `${STREAM_MARKER}\n\n下一步比对重构前后的导出结果。` });
}

export function emitQueue(channel: DemoChannel) {
  channel.emit({ protocol_version: 2, type: "queued_message_state", session_id: API_SESSION, leaf_id: LEAF, snapshot_id: "demo-queue", chunk_index: 0, final: true,
    items: [
      { id: "queue-one", text: "顺便验证 10 万行数据的导出耗时。", sender_ref: SENDER, insertable: true, editable: true, created_at: Date.now() },
      { id: "queue-two", text: "检查 CSV 单元格中的逗号与换行。", sender_ref: SENDER, insertable: true, editable: true, created_at: Date.now() + 1000 },
    ],
  });
}

export async function emitAutoRetry(channel: DemoChannel) {
  const subscription = await request(channel, "retry_subscribe");
  channel.emit({ protocol_version: 2, type: "retry_state", target_channel_id: channel.channelId, session_id: subscription.session_id, subscription_id: subscription.id,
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
