import { decodeControlRequest, encodeControlResponse, encodeControlEvent, type ProviderQuotaEvent, type ControlRequest, type ControlResponse, type ProjectModelChoice, type ProjectSummary, type SlotSummary, type WorktreePage, type WorktreeSummary } from "@pi-air/protocol/control";
import type { DeviceState, Endpoint, OwnerRoute, RouteToOwner } from "@pi-air/protocol/outer";
import { publicKeyToRelayId } from "@/lib/pi-air/crypto";
import type { OwnerKeyPair } from "@/lib/pi-air/types";
import { makePwaDeviceId, openPwaDatabase, type PwaDeviceRecord } from "@/lib/pwa/db";
import { DEFAULT_RELAY_META_NAME } from "@/lib/pwa/runtime-config";
import { mergeTimelineEvents, saveTimelineSessionDetails } from "@/lib/pwa/timeline-store";
import { DEMO_BASE_MS } from "./shared/demo-data";
import { DEMO_LAUNCH_MODEL, replyWithLaunchCatalog } from "./shared/launch-catalog-fixture";

const RELAY_URL = "http://127.0.0.1:8787";
const CONTROL_RUNTIME = "dc02f351-d63b-4f07-a4b4-0521c09cee00";
const PROJECT_CURSOR = "dc02f351-d63b-4f07-a4b4-0521c09cee01";
const PROJECT: ProjectSummary = { project_id: "b51fe8bc-1d04-44f8-96cc-2588986d6070", name: "Design System" };
const STUDIO_PROJECT: ProjectSummary = { project_id: "b51fe8bc-1d04-44f8-96cc-2588986d6073", name: "Studio Notes" };
const MORE_PROJECTS: ProjectSummary[] = [
  { project_id: "b51fe8bc-1d04-44f8-96cc-2588986d6071", name: "Sample Docs" },
  { project_id: "b51fe8bc-1d04-44f8-96cc-2588986d6072", name: "Demo API" },
];

function computer(name: string, seed: number): PwaDeviceRecord {
  const deviceId = btoa(String.fromCharCode(...new Uint8Array(32).fill(seed)));
  return { id: makePwaDeviceId(deviceId), deviceId, nickname: name, relayUrl: RELAY_URL, pairedAt: new Date(DEMO_BASE_MS).toISOString() };
}

export const DEMO_MAC = computer("Demo Mac", 1);
export const STUDIO_MAC = computer("Studio Mac", 2);
export const TRAVEL_MAC = computer("Travel Mac", 3);
export const DEMO_PROJECT = PROJECT.name;
export const DEMO_PROJECT_ID = PROJECT.project_id;
export const EXTRA_PROJECT = MORE_PROJECTS[0].name;
export const EXTRA_PROJECT_ID = MORE_PROJECTS[0].project_id;
export const STUDIO_PROJECT_NAME = STUDIO_PROJECT.name;
export const STUDIO_PROJECT_ID = STUDIO_PROJECT.project_id;
export const OFFLINE_TITLE = "整理出差计划";
export const OFFLINE_REPLY = "行程和会议资料已归档，可以在离线时继续查看这段记录。";

export const RUNNING: SlotSummary = {
  slot_id: "44f00ea1-bae0-491c-b4be-45e5df1148f1", project_id: PROJECT.project_id,
  session_id: "dc02f351-d63b-4f07-a4b4-0521c09cee02", runtime_instance_id: "dc02f351-d63b-4f07-a4b4-0521c09cee03", state: "running",
};
export const STUDIO_READY: SlotSummary = {
  slot_id: "44f00ea1-bae0-491c-b4be-45e5df1148f2", project_id: STUDIO_PROJECT.project_id,
  session_id: "dc02f351-d63b-4f07-a4b4-0521c09cee09", runtime_instance_id: "dc02f351-d63b-4f07-a4b4-0521c09cee10", state: "ready",
};
export const STOPPED: SlotSummary = {
  slot_id: "345fc5eb-228a-4671-832d-096e944ca8f0", project_id: PROJECT.project_id,
  session_id: "dc02f351-d63b-4f07-a4b4-0521c09cee04", state: "stopped",
};
export const UNKNOWN: SlotSummary = {
  slot_id: "7e9b58d4-9e36-4512-aa04-f2ceed0380ef", project_id: PROJECT.project_id,
  session_id: "dc02f351-d63b-4f07-a4b4-0521c09cee05", state: "unknown",
};
export const STARTED_ID = "a003c2fe-0c93-4085-a1ed-4cc4001ad008";
export const STARTED_PI = "组件目录检查";
export const RESUMED_PI = "界面回归检查";
export const RUNNING_PI = "控件状态检查";

type Listener = (value: unknown) => void;
export type RelaySceneOptions = {
  projects?: "empty" | "paged" | "loading";
  completion?: "fault" | "empty";
  worktrees?: Record<string, WorktreePage>;
  worktreeUnavailable?: { list?: string; create?: boolean; remove?: boolean };
  slots?: readonly SlotSummary[];
  studioSlots?: readonly SlotSummary[];
  start?: "waiting" | "rejected" | "unconfirmed" | "shell_init_failed" | "shell_init_timeout" | "slot_unknown";
  pin?: "waiting";
  continuation?: "loading" | "failed";
  allOffline?: boolean;
  projectDefault?: ProjectModelChoice;
  launchStatus?: boolean;
};
export type DeviceSceneHistory = "offline" | "session-actions";

export function worktreeSceneOptions(withHook: boolean): RelaySceneOptions {
  const idle: WorktreeSummary = { worktree_id: "a".repeat(64), name: "form-layout", branch: "feat/form-layout",
    head: "723ac915e08edee6778b21ca803fbeda432f108b", status: "idle", session_count: 1, locked: false };
  const busy: WorktreeSummary = { ...idle, worktree_id: "b".repeat(64), name: "ui-controls", branch: "fix/control-states", status: "busy" };
  const workspace = ({ name, worktree_id }: WorktreeSummary) => ({ kind: "worktree" as const, name, worktree_id, available: true });
  return {
    projects: "paged",
    slots: [
      { ...RUNNING, session_name: RUNNING_PI, workspace: workspace(busy) },
      { ...STOPPED, session_name: RESUMED_PI, workspace: workspace(idle) },
    ],
    worktrees: {
      [DEMO_PROJECT_ID]: {
        items: [busy, idle, { ...idle, worktree_id: "c".repeat(64), name: "theme-tokens", branch: "feat/theme", status: "dirty", session_count: 0 }],
        ...(withHook ? { setup_hook_blob_id: "a58fc9b41960fd642b61e0f74beacc9273c51800" } : {}),
      },
      [EXTRA_PROJECT_ID]: { items: [
        { ...idle, worktree_id: "d".repeat(64), name: "preview-docs", branch: undefined, session_count: 0 },
        { ...idle, worktree_id: "e".repeat(64), name: "guide", branch: "docs/guide", status: "unavailable", session_count: 0 },
      ] },
    },
  };
}

/** 沿用 PwaApp 浏览器测试的 Relay 替身：输入输出为正式协议，操作只修改临时数据，不打开 socket。 */
export class DeviceSceneRelay {
  static current: DeviceSceneRelay | null = null;
  static options: RelaySceneOptions = {};

  state = "idle";
  readonly ownerId: string;
  readonly requests: ControlRequest[] = [];
  subscribed = false;
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly options = DeviceSceneRelay.options;
  private slots = [...(this.options.slots ?? [])];
  private projectDefault = this.options.projectDefault;

  constructor(options: { identity: OwnerKeyPair }) {
    this.ownerId = publicKeyToRelayId(options.identity.publicKey);
    DeviceSceneRelay.current = this;
  }

  on(event: string, listener: Listener) {
    const registered = this.listeners.get(event) ?? new Set();
    registered.add(listener);
    this.listeners.set(event, registered);
    return () => { registered.delete(listener); };
  }

  private emit(event: string, value: unknown) {
    for (const listener of this.listeners.get(event) ?? []) listener(value);
  }

  async connect() { this.state = "open"; }

  subscribeDevices(ids: string[]) {
    this.subscribed = ids.includes(DEMO_MAC.deviceId);
    return this.state === "open";
  }

  close() {
    this.state = "closed";
    this.emit("state", this.state);
  }

  publishDiscovery() {
    const endpointsFrom = (slots: readonly SlotSummary[]) => slots.flatMap((slot) => {
      if (!slot.runtime_instance_id) return [];
      const endpoint: Endpoint = {
        endpoint_id: slot.slot_id,
        runtime_instance_id: slot.runtime_instance_id,
        metadata: { name: slot.slot_id === STARTED_ID ? STARTED_PI : slot.slot_id === STOPPED.slot_id ? RESUMED_PI : RUNNING_PI, working: slot.state === "running" },
      };
      return [endpoint];
    });
    const offline = ({ deviceId }: PwaDeviceRecord): DeviceState => ({ type: "device_state", device_id: deviceId, online: false });
    const online = ({ deviceId }: PwaDeviceRecord, slots: readonly SlotSummary[]): DeviceState => ({
      type: "device_state", device_id: deviceId, online: true, control_runtime_id: CONTROL_RUNTIME, control_version: 3, session_version: 3, host_build: 0, endpoints: endpointsFrom(slots),
    });
    const discovery = this.options.allOffline ? [DEMO_MAC, STUDIO_MAC, TRAVEL_MAC].map(offline) : [
      online(DEMO_MAC, this.slots), online(STUDIO_MAC, this.options.studioSlots ?? []), offline(TRAVEL_MAC),
    ];
    for (const frame of discovery) this.emit("control", frame);
  }

  sendRoute(route: OwnerRoute) {
    if (route.purpose !== "control" || this.state !== "open") return false;
    const request = decodeControlRequest(route.ct);
    this.requests.push(request);
    if (request.type === "start_slot" && this.options.start === "unconfirmed") return false;
    queueMicrotask(() => {
      if (this.state !== "open") return;
      const response = this.reply(request, route.device_id === DEMO_MAC.deviceId);
      if (!response) return;
      const reply: RouteToOwner = { ...route, target_owner_id: this.ownerId, delivery_id: `delivery_${request.request_id}`, ct: encodeControlResponse(response) };
      this.emit("route", reply);
      if (this.options.launchStatus && request.type === 'provider_manage' && request.operation.kind === 'quotas'
        && request.operation.action === 'subscribe') {
        const { groupId, subscriptionId } = request.operation;
        const wallet = '74d91006-3fc6-45d3-adc4-7b5a7d308be4';
        const account = '74d91006-3fc6-45d3-adc4-7b5a7d308be5';
        const emit = (sequence: number, update: ProviderQuotaEvent['update']) => this.emit('route', { ...reply,
          delivery_id: `item_${sequence}`, ct: encodeControlEvent({ type: 'provider_quota', control_version: 3,
            target_channel_id: request.channel_id, project_id: request.project_id, group_id: groupId,
            subscription_id: subscriptionId, sequence, update }) });
        emit(1, { kind: 'reset', ids: [wallet, account] });
        emit(2, { kind: 'item', refreshing: false, entry: { id: wallet, name: '演示项目共享开发账号',
          value: { kind: 'deepseek', balances: [{ currency: 'CNY', balance: 58.2 }] } } });
        emit(3, { kind: 'item', refreshing: false, entry: { id: account, name: '演示订阅',
          value: { kind: 'codex', plan: 'pro', windows: [{ windowSeconds: 604800, remainingPercent: 12 }] } } });
      }
    });
    return true;
  }

  private updateSlot(slot: SlotSummary) {
    this.slots = [...this.slots.filter((item) => item.slot_id !== slot.slot_id), slot];
    this.publishDiscovery();
    return slot;
  }

  private reply(request: ControlRequest, primary: boolean): ControlResponse | undefined {
    const head = { control_version: 3 as const, in_reply_to: request.request_id, target_channel_id: request.channel_id };
    const ok = { ...head, status: "ok" as const };
    switch (request.type) {
      case "page_activity": return { ...ok, type: "page_activity_result", result: { pairing_id: STARTED_ID, revision: 1 } };
      case "completion_list":
      case "completion_read": {
        const mode = primary && this.options.completion;
        const common = { slot_id: UNKNOWN.slot_id, session_id: UNKNOWN.session_id, project_id: UNKNOWN.project_id,
          revision: 1, result_id: STARTED_ID, completed_at: 1, unread: false };
        return { ...ok, type: `${request.type}_result`, result: { revision: 1, items: !mode ? [] : mode === "fault"
          ? [{ ...common, kind: "fault", reason: "blocked" }]
          : [{ ...common, kind: "run", group_id: "empty", status: "complete", empty: true }] } };
      }
      case "list_projects":
        if (primary && this.options.projects === "loading") return;
        return { ...ok, type: "list_projects_result", result: {
          items: !primary ? [STUDIO_PROJECT] : this.options.projects === "empty" ? [] : request.cursor ? MORE_PROJECTS : [PROJECT],
          ...(primary && this.options.projects === "paged" && !request.cursor ? { next_cursor: PROJECT_CURSOR } : {}),
        } };
      case "list_worktrees":
        if (primary && this.options.worktreeUnavailable?.list === request.project_id) {
          return { ...head, type: "list_worktrees_result", status: "error", error: { code: "worktree_unavailable" } };
        }
        return { ...ok, type: "list_worktrees_result", result: this.options.worktrees?.[request.project_id] ?? { items: [] } };
      case "create_worktree":
        if (this.options.worktreeUnavailable?.create) return { ...head, type: "create_worktree_result", status: "error", error: { code: "worktree_unavailable" } };
        throw new Error("创建工作树截图必须显式设置回包策略");
      case "remove_worktree":
        if (this.options.worktreeUnavailable?.remove) return { ...head, type: "remove_worktree_result", status: "error", error: { code: "worktree_unavailable" } };
        throw new Error("删除工作树截图必须显式设置回包策略");
      case "list_slots": {
        if (primary && this.options.projects === "loading") return;
        const slots = primary ? this.slots : this.options.studioSlots ?? [];
        if (primary && this.options.continuation && !request.slot_ids) {
          if (!request.cursor) return { ...ok, type: "list_slots_result", result: { items: [...slots], next_cursor: "older" } };
          if (this.options.continuation === "loading") return;
          return { ...head, type: "list_slots_result", status: "error", error: { code: "capacity" } };
        }
        const items = slots.filter(({ slot_id }) => !request.slot_ids || request.slot_ids.includes(slot_id));
        items.sort((a, b) => (b.pinned_at ?? -1) - (a.pinned_at ?? -1) || (b.created_at ?? -1) - (a.created_at ?? -1));
        return { ...ok, type: "list_slots_result", result: { items } };
      }
      case "start_slot": {
        const outcome = this.options.start;
        if (outcome === "waiting") return;
        if (outcome === "rejected" || outcome === "shell_init_failed" || outcome === "shell_init_timeout" || outcome === "slot_unknown") {
          return { ...head, type: "start_slot_result", status: "error", error: { code: outcome === "rejected" ? "runtime_error" : outcome } };
        }
        const slot = this.updateSlot({ slot_id: STARTED_ID, project_id: request.project_id, session_id: "dc02f351-d63b-4f07-a4b4-0521c09cee06", runtime_instance_id: "dc02f351-d63b-4f07-a4b4-0521c09cee07", state: "ready" });
        return { ...ok, type: "start_slot_result", result: { operation: request.type, slot } };
      }
      case "provider_manage": {
        const operation = request.operation;
        if (this.options.launchStatus && operation.kind === 'quotas') {
          return { ...ok, type: 'provider_manage_result', result: { quotaSubscriptionId: operation.subscriptionId } };
        }
        if (!this.options.projectDefault || !primary || request.project_id !== PROJECT.project_id) return;
        if (operation.kind === "save_default") {
          this.projectDefault = operation.choice;
          return { ...ok, type: "provider_manage_result", result: { projectDefault: operation.choice } };
        }
        if (operation.kind === "read") return { ...ok, type: "provider_manage_result", result: { snapshot: {
          revision: "a".repeat(64), projectDefault: this.projectDefault, groups: [], providers: [], codexAccounts: [], catalog: [],
        } } };
        return;
      }
      case "set_session_pin":
        if (this.options.pin === "waiting") return;
        throw new Error("置顶截图必须显式设置回包策略");
      case "get_operation_result":
        return { ...head, type: "get_operation_result_result", status: "error", error: { code: "not_found" } };
      default: {
        if (this.options.launchStatus && request.type === 'inspect_project_launch' && primary && request.project_id === PROJECT.project_id) {
          return { ...ok, type: 'inspect_project_launch_result', result: {
            provider_selection: { groupId: '147ab83c-9db8-4abd-a6a4-f90cb885929d', revision: 'a'.repeat(64) },
            provider_preview: { groupName: '跨平台客户端日常开发与联调', imageAccount: '设计系统图片生成演示账号' },
            default_model: { ...DEMO_LAUNCH_MODEL, provider: 'pm', name: 'Atlas Pro · Extended Context Preview',
              channel: { kind: 'codex', name: '演示订阅' } },
            thinking_level: 'medium', branch: 'feat/demo-workspace-session-configuration-preview', has_commands: true,
          } };
        }
        const projects = !primary ? [STUDIO_PROJECT] : this.options.projects === "paged" ? [PROJECT, ...MORE_PROJECTS]
          : this.options.projects ? [] : [PROJECT];
        return replyWithLaunchCatalog(request, projects.map(({ project_id }) => project_id),
          request.type === "inspect_project_launch" && primary && request.project_id === PROJECT.project_id ? this.projectDefault : undefined);
      }
    }
  }
}

async function seedHistory(device: PwaDeviceRecord, slot: SlotSummary, name: string, reply?: string) {
  const scope = { deviceId: device.deviceId, endpointId: slot.slot_id, sessionId: slot.session_id, leafId: "scene-offline-leaf" };
  const common = { session_id: scope.sessionId, leaf_id: scope.leafId };
  const timestamp = DEMO_BASE_MS;
  await mergeTimelineEvents(scope, [
    { ...common, kind: "user", event_id: "user", event_seq: 1, group_id: "user-turn", message_id: "user", origin: "pwa", sender_ref: "scene-owner", delivery: "normal", status: "committed", timestamp, blocks: [{ type: "text", text: name }] },
  ]);
  if (reply) await mergeTimelineEvents(scope, [
    { ...common, kind: "assistant", event_id: "reply", event_seq: 2, group_id: "reply-turn", status: "complete", timestamp: timestamp + 1_000, blocks: [{ type: "text", text: reply }] },
    { ...common, kind: "run_end", event_id: "end", event_seq: 3, group_id: "reply-turn", status: "complete", timestamp: timestamp + 2_000 },
  ]);
  await saveTimelineSessionDetails(scope, { name });
}

export async function seedDeviceScene(history?: DeviceSceneHistory) {
  const db = await openPwaDatabase();
  await Promise.all(db.tables.map((table) => table.clear()));
  await db.devices.bulkPut([DEMO_MAC, STUDIO_MAC, TRAVEL_MAC]);
  if (history === "offline") await seedHistory(TRAVEL_MAC, STOPPED, OFFLINE_TITLE, OFFLINE_REPLY);
  else if (history === "session-actions") {
    await seedHistory(DEMO_MAC, RUNNING, RUNNING_PI);
    await seedHistory(DEMO_MAC, STOPPED, RESUMED_PI);
  }
  const metadata = document.createElement("meta");
  metadata.name = DEFAULT_RELAY_META_NAME;
  metadata.content = RELAY_URL;
  document.head.append(metadata);
  return () => { metadata.remove(); };
}
