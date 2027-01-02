import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Dexie from "dexie";
import { act, Profiler } from "react";
import { flushSync } from "react-dom";
import { page, userEvent } from "vitest/browser";
import { CONTROL_VERSION, decodeControlRequest, decodePairRequest, encodeControlEvent, encodeControlResponse, encodePairOk, type ControlResponse, type LaunchWireModel, type ProjectModelChoice, type ProviderBinding, type ProviderQuotaEvent, type ProviderSnapshot, type SlotSummary } from "@pi-air/protocol/control";
import type { OwnerRoute, RouteToOwner } from "@pi-air/protocol/outer";
import { SESSION_RELOAD_BUSY, SESSION_RELOAD_FAILED, SESSION_WITHDRAW_QUEUE_NOT_EMPTY, type ClientFrame, type ServerFrame } from "@/lib/pi-air/protocol-v2/frames";
import type { ThinkingLevel, WireModel } from "@/lib/pi-air/types";
import { generateOwnerKeyPair, publicKeyToRelayId } from "@/lib/pi-air/crypto";
import type { OwnerKeyPair } from "@/lib/pi-air/types";
import { setLanguagePreference } from "@/lib/i18n";
import { toStoredKey } from "@/lib/pwa/runtime";
import { displayOrder } from '@/lib/pwa/display-snapshot';
import { previewKey, storePreview } from '@/lib/pwa/use-project-launch-catalog';
import { projectQuotaPrefix } from '@/lib/pwa/project-quota-key';
import { getPwaDatabase, makePwaDeviceId, openPwaDatabase, RELAY_SETTING } from "@/lib/pwa/db";
import { activeEndpointSettingKey } from "@/lib/pwa/active-selection-keys";
import { DRAFT_STORAGE_KEY, draftEditTime, readStoredDrafts, readStoredDraftSnapshot, writeDraftChanges } from "@/lib/pwa/draft-storage";
import { ENTER_SENDS_STORAGE_KEY } from "@/lib/pwa/keyboard-shortcuts";
import { SESSION_STATUS_CARD_STORAGE_KEY } from "@/lib/pwa/session-status-card-preference";
import { APPEARANCE_STORAGE_KEY } from "@/lib/ui/appearance";
import { resetTextSizeStateForTest, TEXT_SIZE_STORAGE_KEY } from "@/lib/ui/text-size";
import { makeTimelineScopeId, mergeTimelineEvents, saveTimelineSessionDetails } from "@/lib/pwa/timeline-store";
import { NEW_SESSION_DRAFT_KEY } from "@/lib/pwa/new-session-draft";
import { PUBLISHED_FILE_TYPE, ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES, ATTACHMENT_MAX_IN_FLIGHT, ATTACHMENT_MAX_MESSAGE_BYTES, ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE, type AttachmentDescriptor } from "@pi-air/protocol/session";
import { DEFAULT_CONTROL_TIMEOUT_MS, SLOT_LAUNCH_TIMEOUT_MS } from "@/lib/control/control-client";
import { OPERATION_CONFIRMATION_TIMEOUT_MS } from "@/lib/pwa/operation-feedback";
import { HistoryReadBudget } from "@/lib/pwa/history-read-budget";
import { ManagedHistorySource } from "@/lib/pwa/read-worktree-history";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch, touch } from "@/test/browser/swipe";
import { timelineActionHeight } from "@/test/browser/button-height";
import { readPwaMotionDuration } from "@/lib/ui/motion-duration";
import { CONTENT_ENTER_OPACITY } from "./use-timeline-enter-fade";
import { PwaApp } from "./pwa-app";

const DEVICE = btoa(String.fromCharCode(...new Uint8Array(32).fill(1)));
const SECOND_DEVICE = btoa(String.fromCharCode(...new Uint8Array(32).fill(2)));
const CONTROL = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const CURSOR = "44444444-4444-4444-8444-444444444444";
const SLOT = "55555555-5555-4555-8555-555555555555";
const SESSION = "66666666-6666-4666-8666-666666666666";
const RUNTIME = "77777777-7777-4777-8777-777777777777";
const ALPHA: WireModel = { provider: "local", id: "alpha", name: "Alpha", reasoning: true, context_window: 1000, vision: false };
const BETA: WireModel = { ...ALPHA, id: "beta", name: "Beta", reasoning: false };
const ALPHA_LAUNCH: LaunchWireModel = { ...ALPHA, thinking_level: "medium", available_thinking_levels: ["off", "medium", "high"] };
const BETA_LAUNCH: LaunchWireModel = { ...BETA, thinking_level: "off", available_thinking_levels: ["off"] };
const GAMMA: WireModel = { ...ALPHA, id: "gamma", name: "Gamma" };
const GAMMA_LAUNCH: LaunchWireModel = { ...GAMMA, thinking_level: "medium", available_thinking_levels: ["off", "medium", "high"] };
const OTHER_PROJECT = "99999999-9999-4999-8999-999999999999";
const DELTA_LAUNCH: LaunchWireModel = { ...ALPHA_LAUNCH, id: "delta", name: "Delta", available_thinking_levels: ["off", "medium", "xhigh"] };
const MANAGED_ALPHA_WIRE: WireModel = { ...ALPHA, provider: "pm" };
const MANAGED_ALPHA: LaunchWireModel = { ...ALPHA_LAUNCH, ...MANAGED_ALPHA_WIRE };
const MANAGED_GAMMA: LaunchWireModel = { ...GAMMA_LAUNCH, provider: "pm" };
const MODEL_GROUP = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MODEL_SOURCE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MODEL_REVISION = "0".repeat(64);
const MODEL_SELECTION = { groupId: MODEL_GROUP, revision: MODEL_REVISION };
const MANAGED_SNAPSHOT: ProviderSnapshot = {
  revision: MODEL_REVISION, activeGroupId: MODEL_GROUP, catalog: [], codexAccounts: [],
  groups: [{ id: MODEL_GROUP, name: "Daily development", routes: [MANAGED_ALPHA, MANAGED_GAMMA].map(model => ({ modelId: model.id, provider: "openai", providerId: MODEL_SOURCE })) }],
  providers: [{ id: MODEL_SOURCE, name: "Local test API", provider: "openai", configured: true, baseUrl: "http://127.0.0.1:8787/v1" }],
};
const slot: SlotSummary = { slot_id: SLOT, project_id: PROJECT, session_id: SESSION, state: "ready", runtime_instance_id: RUNTIME };
const tree = { name: "feature-ui", worktree_id: "b".repeat(64), head: "a".repeat(40), status: "idle", locked: false, session_count: 0 } as const;
const treeWorkspace = { kind: "worktree", name: tree.name, worktree_id: tree.worktree_id, available: true } as const;
type Listener = (value: unknown) => void;
type TestRelay = {
  state: string; ownerId: string; relayUrl: string;
  subscriptions: string[][]; routes: OwnerRoute[]; controls: Array<{ type: string; request_id?: string }>;
  emit: (event: string, value: unknown) => void;
  close: () => void;
};
type TestFrame = ClientFrame | import("@/lib/pi-air/file-route").UploadHeader;
type TestChannel = { endpointId: string; channelId: string; frames: TestFrame[]; closed: boolean; send: (frame: ClientFrame) => boolean; emit: (frame: ServerFrame) => void };
type LaunchPreview = Extract<ControlResponse, { type: "inspect_project_launch_result"; status: "ok" }>["result"];
type ModelPage = Extract<ControlResponse, { type: "list_project_models_result"; status: "ok" }>["result"];
const push = vi.hoisted(() => ({ receive: undefined as ((click: ReturnType<typeof startupNotification>) => void) | undefined }));
vi.mock("@/lib/pwa/push-click", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/pwa/push-click")>(),
  listenPushClicks: (receive: typeof push.receive) => {
    push.receive = receive;
    return () => { push.receive = undefined; };
  },
}));

const harness = vi.hoisted(() => ({
  clickOwner: "", pairedAt: "", notificationFault: false, failedReply: false, readReply: false,
  relays: [] as TestRelay[], channels: [] as TestChannel[], slots: [] as SlotSummary[], paginate: false, deferStart: false, deferSlots: false,
  secondProjects: "empty" as "empty" | "loading" | "error" | "ready", extraProject: false, deferModelPages: false, deferLaunchCommands: false,
  launchCatalogFailure: false, deferOperationQuery: false, deferResume: false,
  deferLaunchInspect: false, launchPreview: null as LaunchPreview | null, modelPage: null as ModelPage | null, providerSnapshot: null as ProviderSnapshot | null,
}));

function replyControl(relay: TestRelay, route: OwnerRoute, response: ControlResponse) {
  const reply: RouteToOwner = { ...route, target_owner_id: relay.ownerId, delivery_id: `delivery_${crypto.randomUUID()}`, ct: encodeControlResponse(response) };
  relay.emit("route", reply);
}

vi.mock("@/lib/pi-air/relay-client", () => ({
  RelayClient: class implements TestRelay {
    state = "idle";
    ownerId: string;
    relayUrl: string;
    subscriptions: string[][] = [];
    routes: OwnerRoute[] = [];
    controls: Array<{ type: string; request_id?: string }> = [];
    listeners = new Map<string, Set<Listener>>();
    constructor(options: { relayUrl: string; identity: OwnerKeyPair }) {
      this.relayUrl = options.relayUrl;
      this.ownerId = publicKeyToRelayId(options.identity.publicKey);
      harness.relays.push(this);
    }
    on(event: string, listener: Listener) {
      const listeners = this.listeners.get(event) ?? new Set();
      listeners.add(listener); this.listeners.set(event, listeners);
      return () => { listeners.delete(listener); };
    }
    emit(event: string, value: unknown) { for (const listener of this.listeners.get(event) ?? []) listener(value); }
    async connect() { this.state = "open"; }
    subscribeDevices(ids: string[]) { this.subscriptions.push(ids); return this.state === "open"; }
    sendControl(frame: { type: string; request_id?: string }) {
      this.controls.push(frame);
      if (frame.type === "resolve_pairing_code") queueMicrotask(() => this.emit("control", {
        type: "pairing_target", in_reply_to: frame.request_id, device_id: DEVICE, control_runtime_id: CONTROL, pair_attempt_id: "attempt_1",
        control_version: CONTROL_VERSION, session_version: 3,
      }));
      return true;
    }
    sendRoute(route: OwnerRoute) {
      this.routes.push(route);
      queueMicrotask(() => {
        if (route.purpose === "pairing") {
          const request = decodePairRequest(route.ct);
          this.emit("route", { ...route, target_owner_id: this.ownerId, delivery_id: "pair_delivery", ct: encodePairOk({ type: "pair_ok", control_version: CONTROL_VERSION, in_reply_to: request.request_id, device_id: DEVICE, hostname: "test-host" }) });
          return;
        }
        if (route.purpose !== "control") return;
        const request = decodeControlRequest(route.ct);
        const head = { control_version: CONTROL_VERSION, in_reply_to: request.request_id, target_channel_id: request.channel_id, status: "ok" as const };
        let response: ControlResponse;
        if (request.type === "page_activity") {
          response = { ...head, type: "page_activity_result", result: { pairing_id: CONTROL, revision: harness.notificationFault ? 1 : 0 } };
        } else if (request.type === "completion_list" || request.type === "completion_read") {
          if (request.type === "completion_read") harness.readReply = true;
          const revision = harness.readReply ? 2 : harness.notificationFault || harness.failedReply ? 1 : 0;
          const identity = { slot_id: SLOT, project_id: PROJECT, session_id: SESSION, completed_at: 1, revision, unread: !harness.readReply };
          response = { ...head, type: `${request.type}_result`, result: { revision,
            items: harness.notificationFault ? [{ ...identity, kind: "fault", result_id: CURSOR, reason: "blocked" }]
              : harness.failedReply ? [{ ...identity, kind: "run", result_id: "failure-end", group_id: "failure", status: "error", empty: false }] : [] } };
        } else if (request.type === "notification_binding") {
          response = { ...head, type: "notification_binding_result", result: { pairing_id: CONTROL, binding_id: CURSOR,
            key_id: PROJECT, version: 1, public_key: "A".repeat(87), configured: true } };
        } else if (request.type === "list_projects" && route.device_id === SECOND_DEVICE) {
          if (harness.secondProjects === "loading") return;
          response = harness.secondProjects === "error"
            ? { ...head, status: "error", type: "list_projects_result", error: { code: "project_unavailable" } }
            : { ...head, type: "list_projects_result", result: { items: harness.secondProjects === "ready" ? [{ project_id: OTHER_PROJECT, name: "Studio" }] : [] } };
        } else if (request.type === "list_projects") {
          const items = [{ project_id: PROJECT, name: "Demo" }];
          if (harness.extraProject) items.push({ project_id: OTHER_PROJECT, name: "Other project" });
          response = { ...head, type: "list_projects_result", result: { items, ...(harness.paginate && !request.cursor ? { next_cursor: CURSOR } : {}) } };
        } else if (request.type === "provider_manage" && request.operation.kind === "read") {
          response = { ...head, type: "provider_manage_result", result: { snapshot: harness.providerSnapshot ?? {
            revision: MODEL_REVISION, groups: [], providers: [], codexAccounts: [], catalog: [],
          } } };
        } else if (request.type === "provider_manage" && request.operation.kind === "quotas") {
          response = { ...head, type: "provider_manage_result", result: { quotaSubscriptionId: request.operation.subscriptionId } };
        } else if (request.type === "provider_manage" && request.operation.kind === "save_default") {
          return;
        } else if (request.type === "list_worktrees") {
          response = { ...head, type: "list_worktrees_result", result: { items: [tree] } };
        } else if (request.type === "read_session_history" || request.type === "session_resource") {
          return;
        } else if (request.type === "inspect_project_launch") {
          if (harness.deferLaunchInspect) return;
          const model = request.project_id === OTHER_PROJECT ? GAMMA_LAUNCH : ALPHA_LAUNCH;
          response = harness.launchCatalogFailure
            ? { ...head, type: "inspect_project_launch_result", status: "error", error: { code: "runtime_error" } }
            : { ...head, type: "inspect_project_launch_result", result: harness.launchPreview ?? { default_model: model, thinking_level: model.thinking_level, has_commands: true } };
        } else if (request.type === "list_project_models") {
          if (harness.deferModelPages) return;
          response = { ...head, type: "list_project_models_result", result: harness.modelPage ?? { items: [ALPHA_LAUNCH, BETA_LAUNCH, GAMMA_LAUNCH] } };
        } else if (request.type === "list_project_commands") {
          if (harness.deferLaunchCommands) return;
          response = { ...head, type: "list_project_commands_result", result: { commands: [], truncated: false } };
        } else if (request.type === "list_slots") {
          if (harness.deferSlots) return;
          const items = request.slot_ids ? harness.slots.filter(item => request.slot_ids?.includes(item.slot_id)) : harness.slots;
          response = { ...head, type: "list_slots_result", result: { items: request.cursor ? items.slice(32) : items.slice(0, 32),
            ...(!request.cursor && items.length > 32 && { next_cursor: "older" }) } };
        }
        else if (request.type === "set_session_pin") return;
        else if (request.type === "start_slot" && harness.deferStart || request.type === "resume_slot" && harness.deferResume) return;
        else if (request.type === "get_operation_result" && harness.deferOperationQuery) return;
        else response = { ...head, type: `${request.type}_result`, result: { operation: request.type === "resume_slot" ? "resume_slot" : "start_slot", slot } } as ControlResponse;
        replyControl(this, route, response);
      });
      return true;
    }
    close() { this.state = "closed"; this.emit("state", "closed"); }
  },
}));

vi.mock("@/lib/pi-air/peer-channel", () => ({
  PeerChannel: class implements TestChannel {
    channelId: string;
    frames: TestFrame[] = [];
    readonly sendUpload: import("@/lib/pi-air/file-route").SendUpload = (header, bytes, callbacks) => {
      if (this.closed || bytes.byteLength !== header.length) return false;
      this.frames.push(header);
      callbacks.sent();
      callbacks.admitted("accepted");
      return true;
    };
    closed = false;
    private receive: (frame: ServerFrame) => void;
    get endpointId() { return this.options.endpoint.endpointId; }
    constructor(private readonly options: { endpoint: { endpointId: string }; channelId: string; onFrame: (frame: ServerFrame) => void; canSend?: (frame: ClientFrame) => boolean }) {
      this.channelId = options.channelId; this.receive = options.onFrame; harness.channels.push(this);
    }
    send(frame: ClientFrame) { if (this.closed || this.options.canSend?.(frame) === false) return false; this.frames.push(frame); return true; }
    emit(frame: ServerFrame) { this.receive(frame); }
    close() { this.closed = true; }
  },
}));

const metadata = document.createElement("meta");
metadata.name = "pi-air-default-relay-url";
beforeEach(async () => {
  metadata.content = "http://127.0.0.1:8787"; document.head.append(metadata);
  setLanguagePreference("en");
  window.localStorage.removeItem("pi-air-sidebar-collapsed");
  window.localStorage.removeItem(DRAFT_STORAGE_KEY);
  window.localStorage.removeItem("pi-air-workspace-project");
  window.localStorage.removeItem("pi-air-workspace-computer-filter");
  window.sessionStorage.clear();
  harness.relays.length = 0; harness.channels.length = 0; harness.slots = [slot]; harness.paginate = false; harness.deferStart = false; harness.secondProjects = "empty";
  harness.extraProject = false; harness.deferSlots = false; harness.deferModelPages = false; harness.deferLaunchCommands = false; harness.launchCatalogFailure = false;
  harness.deferOperationQuery = false; harness.deferResume = false;
  harness.deferLaunchInspect = false; harness.launchPreview = null; harness.modelPage = null; harness.providerSnapshot = null;
  await page.viewport(1280, 900);
  const db = await openPwaDatabase();
  await Promise.all(db.tables.map((table) => table.clear()));
  const identity = await generateOwnerKeyPair();
  await db.identities.put({ id: "owner", publicKey: toStoredKey(identity.publicKey), secretKey: toStoredKey(identity.privateKey), createdAt: Date.now() });
  harness.notificationFault = harness.failedReply = harness.readReply = false;
  harness.clickOwner = publicKeyToRelayId(identity.publicKey);
  harness.pairedAt = new Date().toISOString();
  await db.devices.put({ id: makePwaDeviceId(DEVICE), deviceId: DEVICE, hostname: "test-host", relayUrl: metadata.content, pairedAt: harness.pairedAt });
});
afterEach(() => { metadata.remove(); });

function discovery(endpoints = false, control = CONTROL) {
  return { type: "device_state", device_id: DEVICE, online: true, control_runtime_id: control, control_version: CONTROL_VERSION, session_version: 3, host_build: 0,
    endpoints: endpoints ? [{ endpoint_id: SLOT, runtime_instance_id: RUNTIME, metadata: { name: "Test session" } }] : [] };
}
async function discoverDevice(endpoints: boolean) {
  await vi.waitFor(() => expect(harness.relays[0]?.subscriptions).toContainEqual([DEVICE]));
  harness.relays[0].emit("control", discovery(endpoints));
}
function startupNotification() {
  return { ownerId: harness.clickOwner, pairedAt: harness.pairedAt, clickedAt: Date.now(), payload: { v: 1 as const,
    device_id: DEVICE, project_id: PROJECT, slot_id: SLOT, session_id: SESSION, result_id: CURSOR,
    pairing_id: CONTROL, binding_id: CURSOR, title: "Pi Air", body: "Pi Air" } };
}

test("notification validates the exact slot and shows a blocked result without history or a Worker", async () => {
  harness.notificationFault = true;
  harness.slots = [{ slot_id: SLOT, project_id: PROJECT, session_id: SESSION, state: "unknown" }];
  const screen = await renderPwa(<PwaApp startupClick={startupNotification()} />);
  try {
    await discoverDevice(false);
    await expect.poll(() => document.querySelector("[data-completion-id]")?.getAttribute("data-completion-id")).toBe(CURSOR);
    const requests = controlTraffic().map(({ request }) => request);
    expect(requests).toContainEqual(expect.objectContaining({ type: "list_slots", slot_ids: [SLOT] }));
    expect(requests.some(r => ["start_slot", "resume_slot", "read_session_history"].includes(r.type))).toBe(false);
    expect(harness.channels).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test.each([true, false])("notification with Relay online and Host offline requires matching cached project: %s", async matches => {
  const scope = { deviceId: DEVICE, endpointId: SLOT, sessionId: SESSION, leafId: null };
  await mergeTimelineEvents(scope, [{ session_id: SESSION, leaf_id: null, event_id: "reply", event_seq: 1, group_id: "turn", timestamp: 1,
    kind: "assistant", status: "complete", blocks: [{ type: "text", text: "Cached notification result" }] }]);
  await saveTimelineSessionDetails(scope, { name: "Cached target" });
  await getPwaDatabase().slots.put({ ...slot, id: SLOT, deviceId: DEVICE, updatedAt: Date.now(), project_id: matches ? PROJECT : OTHER_PROJECT });
  const screen = await renderPwa(<PwaApp startupClick={startupNotification()} />);
  try {
    await vi.waitFor(() => expect(harness.relays[0]?.subscriptions).toContainEqual([DEVICE]));
    harness.relays[0].emit("control", { type: "device_state", device_id: DEVICE, online: false });
    const text = matches ? "Cached notification result" : "The session linked to this notification is unavailable.";
    await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    expect(harness.channels).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test("a rejected cold notification resumes a different saved session, never the replacement in the clicked slot", async () => {
  const db = await openPwaDatabase();
  await db.settings.put({ key: "workspace_session", value: [DEVICE, CURSOR, NEW_SESSION].join("\0") });
  const screen = await renderPwa(<PwaApp startupClick={startupNotification()} />);
  try {
    await vi.waitFor(() => expect(harness.relays[0]?.subscriptions).toContainEqual([DEVICE]));
    announceSendSessions(true, { ...slot, session_id: OTHER_PROJECT });
    await waitForControl(({ request }) => request.type === "list_slots" && request.slot_ids?.[0] === SLOT);
    await waitForSendPeer(CURSOR);
    expect(harness.channels.map(ch => ch.endpointId)).toEqual([CURSOR]);
  } finally { await screen.unmount(); }
});

test("notification cannot select the replacement session in a reused slot", async () => {
  harness.slots = [{ ...slot, session_id: OTHER_PROJECT }];
  const screen = await renderPwa(<PwaApp startupClick={startupNotification()} />);
  try {
    await discoverDevice(true);
    await waitForControl(({ request }) => request.type === "list_slots" && request.slot_ids?.[0] === SLOT);
    await waitForNewTarget(screen);
    expect(harness.channels).toHaveLength(0);
  } finally { await screen.unmount(); }
});

async function waitForNewTarget(screen: Awaited<ReturnType<typeof renderPwa>>) {
  await expect.element(screen.getByTestId("chat-target-computer")).toHaveTextContent("test-host");
  await expect.element(screen.getByTestId("chat-target-project")).toHaveTextContent("Demo");
  await expect.element(screen.getByTestId("chat-first-input")).not.toHaveAttribute("readonly");
}
async function mountNewWorkspace() {
  harness.slots = [];
  const screen = await renderPwa(<PwaApp />);
  await discoverDevice(false);
  await waitForNewTarget(screen);
  return screen;
}
function controlTraffic(relay = harness.relays[0]) {
  return relay.routes.filter((route) => route.purpose === "control").map((route) => ({ route, request: decodeControlRequest(route.ct) }));
}
type ControlTicket = ReturnType<typeof controlTraffic>[number];
async function waitForControl(match: (ticket: ControlTicket) => boolean) {
  let ticket: ControlTicket | undefined;
  await vi.waitFor(() => { ticket = controlTraffic().find(match); expect(ticket).toBeDefined(); });
  return ticket!;
}
function replyModelPage({ route, request }: ControlTicket, items: LaunchWireModel[] | null, next_cursor?: string) {
  const head = { control_version: CONTROL_VERSION, type: "list_project_models_result" as const, target_channel_id: request.channel_id, in_reply_to: request.request_id };
  replyControl(harness.relays[0], route, items
    ? { ...head, status: "ok", result: { items, ...(next_cursor ? { next_cursor } : {}) } }
    : { ...head, status: "error", error: { code: "invalid_cursor" } });
}
function addColdFiles(files: readonly File[]) {
  const input = document.querySelector<HTMLInputElement>(".pwa-image-input[multiple]")!;
  const transfer = new DataTransfer();
  files.forEach((file) => transfer.items.add(file));
  input.files = transfer.files;
  expect(input.files).toHaveLength(files.length);
  input.dispatchEvent(new Event("change", { bubbles: true }));
}
function replyAttachmentCapabilities(channel: TestChannel, sessionId = SESSION) {
  const request = channel.frames.findLast((frame) => frame.type === "attachment_capabilities_request")!;
  channel.emit({ protocol_version: 3, type: "attachment_capabilities", target_channel_id: channel.channelId, session_id: sessionId,
    in_reply_to: request.id, upload_scope: "launch-lease", max_file_bytes: ATTACHMENT_MAX_FILE_BYTES,
    max_message_bytes: ATTACHMENT_MAX_MESSAGE_BYTES, max_attachments: ATTACHMENT_MAX_COUNT,
    chunk_bytes: ATTACHMENT_CHUNK_BYTES, max_in_flight: ATTACHMENT_MAX_IN_FLIGHT });
}
async function beginColdLaunch(screen: Awaited<ReturnType<typeof renderPwa>>, text = "  Whole batch\n ") {
  await screen.getByTestId("chat-first-input").fill(text);
  addColdFiles([new File(["one"], "one.txt", { type: "text/plain" }), new File(["two"], "two.txt", { type: "text/plain" })]);
  await expect.element(screen.getByRole("button", { name: "Remove one.txt", exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Remove two.txt", exact: true })).toBeVisible();
  return submitColdAttachmentDraft(screen);
}
async function submitColdAttachmentDraft(screen: Awaited<ReturnType<typeof renderPwa>>) {
  await screen.getByTestId("chat-first-send").click();
  harness.slots = [slot]; harness.relays[0].emit("control", discovery(true));
  return waitForHello();
}
const LAUNCH_UPLOAD_REAL_TIMEOUT_MS = 5_000;
function uploadReplies(channel: TestChannel, { firstChunkAcknowledged = false, failOnce }: { firstChunkAcknowledged?: boolean; failOnce?: string } = {}) {
  const answered = new Set<string>();
  const descriptors = new Map<string, AttachmentDescriptor>();
  const completed = new Map<string, AttachmentDescriptor>();
  const received = new Map<string, number>();
  // Blob 分片读取要等真实时间；vi.waitFor 每轮会按 interval 推进假时钟，不能消耗业务超时预算。
  const until = (verify: () => void, hold?: "attachment_finish") => vi.waitFor(() => {
    for (const request of channel.frames) {
      if (!("upload_id" in request) || answered.has(request.id) || request.type === hold) continue;
      answered.add(request.id);
      const base = { protocol_version: 3 as const, target_channel_id: channel.channelId, session_id: SESSION, in_reply_to: request.id,
        upload_id: request.upload_id, upload_scope: "launch-lease" };
      if (firstChunkAcknowledged && (request.type === "attachment_status_request" || (request.type === "upload" && request.offset === 0))) continue;
      if (request.type === "attachment_status_request") { channel.emit({ ...base, type: "attachment_error", code: "not_found", retryable: false }); continue; }
      if (request.type === "attachment_cancel") {
        channel.emit({ ...base, type: "attachment_state", status: "cancelled", received_bytes: 0 });
        continue;
      }
      if (request.type === "attachment_begin") {
        if (request.file_name === failOnce) {
          failOnce = undefined;
          channel.emit({ ...base, type: "attachment_error", code: "no_space", retryable: false });
          continue;
        }
        descriptors.set(request.upload_id, { attachment_id: crypto.randomUUID(), file_name: request.file_name, byte_length: request.byte_length,
          mime_type: request.mime_type, sha256: request.sha256 });
        received.set(request.upload_id, 0);
        if (firstChunkAcknowledged) continue;
      }
      if (request.type === "upload") received.set(request.upload_id, request.offset + request.length);
      const bytes = received.get(request.upload_id) ?? 0;
      if (request.type === "attachment_finish") {
        const attachment = descriptors.get(request.upload_id)!;
        completed.set(attachment.file_name, attachment);
        channel.emit({ ...base, type: "attachment_state", status: "complete", received_bytes: bytes, attachment });
      } else channel.emit({ ...base, type: "attachment_state", status: "receiving", received_bytes: bytes });
    }
    verify();
  }, { timeout: LAUNCH_UPLOAD_REAL_TIMEOUT_MS, ...(vi.isFakeTimers() ? { interval: 0 } : {}) });
  return { until, completed, descriptors };
}
async function completeLaunchUploads(channel: TestChannel, firstChunkAcknowledged = false) {
  const { until, descriptors } = uploadReplies(channel, { firstChunkAcknowledged });
  await until(() => {
    const messages = channel.frames.filter((frame) => frame.type === "user_message");
    expect(messages, `Frames during upload: ${channel.frames.map(({ type }) => type).join(', ')}`).toHaveLength(1);
  });
  return [...descriptors.values()];
}
async function waitForHello(index = 0) {
  await vi.waitFor(() => {
    expect(harness.channels).toHaveLength(index + 1);
    expect(harness.channels[index].frames.some((frame) => frame.type === "session_hello")).toBe(true);
  });
  return harness.channels[index];
}
function readySession(channel: TestChannel, advanced: boolean, sessionId = SESSION, replyTo?: string, headSeq = 0, group?: string, background = false) {
  const hello = channel.frames.find((frame) => frame.type === "session_hello")!;
  channel.emit({ protocol_version: 3, type: "session_ready", target_channel_id: channel.channelId, in_reply_to: replyTo ?? hello.id, session_id: sessionId, leaf_id: null, head_seq: headSeq, self_sender_ref: "self", ...(group && { group_id: group }), ...(advanced ? { tool_details: 1 as const, background_active: background } : {}) });
}
function minimalControls(screen: Awaited<ReturnType<typeof renderPwa>>) {
  return screen.getByRole("region", { name: "Basic session controls", exact: true });
}
async function enterSession(advanced = false) {
  const screen = await renderPwa(<PwaApp />);
  await discoverDevice(true);
  const channel = await waitForHello();
  readySession(channel, advanced);
  await expect.element(screen.getByPlaceholder("Message your agent…")).toBeVisible();
  return { screen, channel };
}
const NEW_SESSION = "88888888-8888-4888-8888-888888888888";
const REMOTE_SWITCH = "Pi switched to a new session";

function replaceSession(channel: TestChannel, session_id = SESSION) {
  channel.emit({ protocol_version: 3, type: "bye", session_id, leaf_id: null, reason: "session_replaced" });
}

function singleRecordSyncs(channel: TestChannel, event: Extract<ServerFrame, { type: "timeline_event" }>["event"]) {
  const answered = new Set<string>();
  return { answered, until: (verify: () => void) => vi.waitFor(() => {
    for (const frame of channel.frames) {
      if (frame.type !== "session_sync" || answered.has(frame.id)) continue;
      answered.add(frame.id);
      channel.emit({ protocol_version: 3, type: "session_history_chunk", session_id: event.session_id, leaf_id: event.leaf_id,
        target_channel_id: channel.channelId, in_reply_to: frame.id, chunk_index: 0, final_chunk: true, eos: true, fragments: [], events: [event] });
    }
    verify();
  }) };
}

function sendAssistantRecord(channel: TestChannel, session_id: string, text: string) {
  channel.emit({ protocol_version: 3, type: "timeline_event", session_id, leaf_id: null, event: {
    event_id: "old-answer", event_seq: 1, session_id, leaf_id: null, timestamp: 1, group_id: "old-run",
    kind: "assistant", status: "complete", blocks: [{ type: "text", text }],
  } });
}

test.each(["empty", "text", "attachment", "failed", "wrong target", "upload"] as const)("workspace handoff: %s", async (mode) => {
  const { screen, channel } = await enterSession(true);
  const input = screen.getByPlaceholder("Message your agent…");
  const send = screen.getByRole("button", { name: "Send message", exact: true });
  const original = screen.getByRole("button", { name: "Remove source.txt", exact: true });
  const other = screen.getByRole("button", { name: "Remove destination.txt", exact: true });
  const progress = screen.getByText("Switching workspace…", { exact: true });
  const frame = { type: "workspace_switch", protocol_version: 3, operation_id: "switch-a", session_id: SESSION,
    leaf_id: null, workspace_name: "review", created: true } as const;
  const completed = { ...frame, status: "completed", target_session_id: NEW_SESSION } as const;
  const conflict = mode === "text" || mode === "attachment";
  let active = channel;
  let count = 0;
  try {
    if (conflict) {
      replaceSession(active);
      const destination = await waitForHello(++count);
      readySession(destination, true, NEW_SESSION);
      replyAttachmentCapabilities(destination, NEW_SESSION);
      await expect.element(screen.getByRole("button", { name: "Add attachments", exact: true })).toBeEnabled();
      if (mode === "text") await input.fill("Only at destination");
      else {
        addColdFiles([new File(["destination"], "destination.txt", { type: "text/plain" })]);
        await expect.element(other).toBeVisible();
      }
      replaceSession(destination, NEW_SESSION);
      active = await waitForHello(++count);
      readySession(active, true);
    }
    replyAttachmentCapabilities(active);
    await expect.element(screen.getByRole("button", { name: "Add attachments", exact: true })).toBeEnabled();
    await input.fill("Draft before switching");
    addColdFiles([new File(["source"], "source.txt", { type: "text/plain" })]);
    await expect.element(original).toBeVisible();
    if (mode === "upload") {
      await send.click();
      await expect.poll(() => active.frames.some(f => f.type === "attachment_status_request")).toBe(true);
    }
    if (!conflict) {
      active.emit({ ...frame, status: "started" });
      await expect.element(progress).toBeVisible();
      await expect.element(send).toBeDisabled();
      active.emit({ ...frame, operation_id: "unrelated", status: "failed", code: "busy" });
      await expect.element(progress).toBeVisible();
    }
    if (mode === "failed") {
      active.emit({ ...frame, status: "failed", code: "source_unsaved" });
      await expect.element(screen.getByText(/Worktree created, but.*not been saved/)).toBeVisible();
      await expect.element(send).toBeEnabled();
      await expect.element(original).toBeVisible();
      await expect.element(input).toHaveValue("Draft before switching");
      return;
    }
    active.emit(completed);
    replaceSession(active);
    const destination = await waitForHello(++count);
    const actual = mode === "wrong target" ? crypto.randomUUID() : NEW_SESSION;
    if (mode === "empty") destination.emit({ ...completed, continuation: "started" });
    readySession(destination, true, actual);
    replyAttachmentCapabilities(destination, actual);
    await expect.element(progress).not.toBeInTheDocument();
    if (mode === "empty") {
      await expect.element(input).toHaveValue("Draft before switching");
      await expect.element(original).toBeVisible();
      await expect.element(screen.getByText(/Switched to review.*Task resumed/)).toBeVisible();
      destination.emit({ ...completed, continuation: "failed" });
      await expect.element(screen.getByText(/Switched to review.*could not resume automatically/)).toBeVisible();
    } else {
      await expect.element(input).toHaveValue(mode === "text" ? "Only at destination" : "");
      await expect.element(original).not.toBeInTheDocument();
      if (mode === "attachment") await expect.element(other).toBeVisible();
      if (conflict) await expect.element(screen.getByText(/Drafts kept in their original sessions/)).toBeVisible();
      if (mode === "wrong target") await expect.element(screen.getByText(REMOTE_SWITCH, { exact: true })).toBeVisible();
    }
    expect(destination.frames.some(f => f.type === "user_message" || f.type === "attachment_begin")).toBe(false);
    if (mode === "upload") return;
    replaceSession(destination, actual);
    readySession(await waitForHello(++count), true);
    await expect.element(input).toHaveValue(mode === "empty" ? "" : "Draft before switching");
    if (mode !== "empty") await expect.element(original).toBeVisible();
  } finally { await screen.unmount(); }
});

test.each([1440, 320])("workspace identity follows the confirmed slot, including a same-name tree and return at %ipx", async width => {
  await page.viewport(width, 844);
  harness.slots = [{ ...slot, workspace: { kind: "worktree", name: "Demo", available: true } }];
  const { screen, channel } = await enterSession(true);
  const heading = width < 768 ? ".pwa-session-trigger" : ".pwa-title-bar-heading";
  const location = () => document.querySelector<HTMLElement>(`${heading} .pwa-title-bar-project`);
  try {
    await expect.poll(() => location()?.title).toBe("test-host · Demo · Worktree Demo");
    const icon = location()!.querySelector(".pwa-worktree-name svg")!;
    expect(icon.getBoundingClientRect().width).toBeGreaterThan(0);
    if (width < 768) {
      const status = screen.getByRole("button", { name: "Session status", exact: true });
      await expect.element(status).not.toBeInTheDocument();
      const subscription = channel.frames.find(frame => frame.type === 'session_status_subscribe')!;
      channel.emit({ protocol_version: 3, type: 'session_status', target_channel_id: channel.channelId, session_id: SESSION, leaf_id: null,
        subscription_id: subscription.id, in_reply_to: subscription.id, status: { context: null, branch: 'worktree', extensions: [],
          usage: { input: 1, output: 0, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null } } });
      await status.click();
      const drawer = screen.getByRole("dialog", { name: "Session status" });
      await expect.element(drawer).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect.element(drawer).not.toBeInTheDocument();
      await expect.element(status).toHaveFocus();
    }
    harness.slots = [{ ...slot, session_id: NEW_SESSION, workspace: { kind: "main", name: "app", available: true } }];
    replaceSession(channel);
    readySession(await waitForHello(1), true, NEW_SESSION);
    await expect.poll(() => location()?.title).toBe("test-host · Demo");
    await expect.poll(() => document.querySelector(".pwa-worktree-location")).toBeNull();
  } finally { await screen.unmount(); }
});

test.each([390, 1440])("background-only stop unlocks on receipt, preserves send, and follows actual exit at %ipx", async width => {
  await page.viewport(width, 844);
  const { screen, channel } = await enterSession(true);
  const input = screen.getByPlaceholder("Message your agent…");
  const stop = screen.getByRole("button", { name: "Stop current task", exact: true });
  const stopping = screen.getByRole("button", { name: "Stopping current task", exact: true });
  const send = screen.getByRole("button", { name: "Send message", exact: true });
  const background = { protocol_version: 3, type: "execution_state", session_id: SESSION, leaf_id: "native-record", background_active: true } as const;
  try {
    channel.emit({ ...background, session_id: NEW_SESSION });
    await expect.element(send).toBeDisabled();
    channel.emit(background);
    await expect.element(stop).toBeEnabled();
    await input.fill("my draft");
    await expect.element(send).toBeEnabled();
    await input.fill("");
    await stop.click();
    await expect.element(stopping).toBeDisabled();
    const cancel = channel.frames.find(f => f.type === "cancel")!;
    expect(cancel).not.toHaveProperty("group_id");
    expect(cancel).toMatchObject({ session_id: SESSION, leaf_id: null });
    const receipt = { protocol_version: 3, type: "cancelled", target_channel_id: channel.channelId, in_reply_to: cancel.id } as const;
    channel.emit({ ...receipt, in_reply_to: "old" });
    await expect.element(stopping).toBeDisabled();
    channel.emit(receipt);
    await expect.element(stop).toBeEnabled();
    channel.emit({ ...background, background_active: false });
    await expect.element(send).toBeDisabled();
    expect(channel.frames.filter(f => f.type === "cancel")).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("reconnect and immediate new turns replace old stop targets without resending", async () => {
  const { screen, channel } = await enterSession(true);
  const stop = screen.getByRole("button", { name: "Stop current task", exact: true });
  const stopping = screen.getByRole("button", { name: "Stopping current task", exact: true });
  const background = { protocol_version: 3, type: "execution_state", session_id: SESSION, leaf_id: null, background_active: true } as const;
  try {
    channel.emit(background);
    await stop.click();
    resetSession(channel);
    const next = await waitForHello(1);
    readySession(next, true, SESSION, undefined, 0, undefined, true);
    await expect.element(stop).toBeEnabled();
    const cancels = () => next.frames.filter(f => f.type === "cancel");
    expect(cancels()).toHaveLength(0);
    await stop.click();
    next.emit({ ...background, group_id: "first" });
    await stop.click();
    expect(cancels()[1].group_id).toBe("first");
    const ack = (index: number) => next.emit({ protocol_version: 3, type: "cancelled", target_channel_id: next.channelId, in_reply_to: cancels()[index].id });
    ack(1);
    await expect.element(stopping).toBeDisabled();
    next.emit({ ...background, group_id: "second" });
    await stop.click();
    expect(cancels()[2].group_id).toBe("second");
    ack(0);
    next.emit({ ...background, group_id: "second", background_active: false });
    await expect.element(stopping).toBeDisabled();
    next.emit({ ...background, background_active: false });
    await expect.element(stop).not.toBeInTheDocument();
    await expect.element(stopping).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test("workspace continuation can be stopped before any model output on a fresh browser connection", async () => {
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(true);
    const channel = await waitForHello();
    readySession(channel, true, SESSION, undefined, 0, "running-switch");
    harness.relays[0].emit("control", { type: "endpoint_upserted", device_id: DEVICE, control_runtime_id: CONTROL,
      endpoint: { endpoint_id: SLOT, runtime_instance_id: RUNTIME, metadata: { name: "Test session", working: true } } });
    await screen.getByRole("button", { name: "Stop current task", exact: true }).click();
    expect(channel.frames.find(f => f.type === "cancel")).toMatchObject({ session_id: SESSION, group_id: "running-switch" });
  } finally { await screen.unmount(); }
});

const SEND_SOURCE = { ...slot, session_id: SESSION, session_name: "First" };
const SEND_DESTINATION = { ...slot, slot_id: CURSOR, runtime_instance_id: OTHER_PROJECT, session_id: NEW_SESSION, session_name: "Second" };

function announceSendSessions(sourceOnline: boolean, source: SlotSummary = SEND_SOURCE) {
  harness.slots = [source, SEND_DESTINATION];
  const state = discovery(sourceOnline);
  state.endpoints.push({ endpoint_id: CURSOR, runtime_instance_id: OTHER_PROJECT, metadata: { name: "Second" } });
  harness.relays[0].emit("control", state);
}

async function waitForSendPeer(endpointId: string) {
  return vi.waitFor(() => {
    const peer = harness.channels.findLast(channel => channel.endpointId === endpointId && !channel.closed
      && channel.frames.some(frame => frame.type === "session_hello"));
    expect(peer).toBeDefined();
    return peer!;
  });
}

function readySendSession(channel: TestChannel, session: { session_id: string; session_name: string }, headSeq = 0) {
  const hello = channel.frames.find(frame => frame.type === "session_hello")!;
  channel.emit({ protocol_version: 3, type: "session_ready", target_channel_id: channel.channelId, in_reply_to: hello.id,
    session_id: session.session_id, session_name: session.session_name, leaf_id: null, head_seq: headSeq, self_sender_ref: "self",
    tool_details: 1, background_active: false });
}

function acknowledgeSend(channel: TestChannel, sent: ReturnType<typeof sentUserMessages>[number], eventSeq = 1) {
  const scope = { session_id: sent.session_id, leaf_id: null, group_id: "send-source-turn", timestamp: 1 };
  channel.emit({ protocol_version: 3, type: "user_message_status", target_channel_id: channel.channelId, in_reply_to: sent.id,
    ...scope, client_request_id: sent.client_request_id, message_id: "committed-send", status: "committed" });
  channel.emit({ protocol_version: 3, type: "timeline_event", session_id: sent.session_id, leaf_id: null, event: { ...scope,
    event_id: "committed-send", message_id: "committed-send", event_seq: eventSeq, kind: "user", origin: "pwa", sender_ref: "self",
    delivery: "normal", status: "committed", blocks: [{ type: "text", text: sent.text }] } });
}

test.each(["online", "first send", "resumed"] as const)("%s shows a confirmed command only on its local pending bubble", async mode => {
  const name = "skill:review";
  const text = `/${name}`;
  harness.deferLaunchCommands = mode !== "online";
  harness.deferStart = mode === "first send";
  if (mode === "resumed") harness.slots = [{ ...SEND_SOURCE, state: "stopped", runtime_instance_id: undefined }];
  const screen = mode === "first send" ? await mountNewWorkspace() : await renderPwa(<PwaApp />);
  const reference = () => document.querySelector(`.pwa-user-row .pwa-message-command[title="${text}"]`);
  try {
    let channel: TestChannel | undefined;
    if (mode === "online") {
      await discoverDevice(true);
      channel = await waitForHello();
      readySession(channel, true);
    } else if (mode === "resumed") {
      await discoverDevice(false);
      const target = screen.getByRole("button", { name: "First", exact: true });
      await target.click();
      await expect.element(target).toHaveAttribute("aria-current", "true");
      await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toBeVisible();
    }
    await screen.getByRole("button", { name: "Pi commands", exact: true }).click();
    if (channel) {
      const current = channel;
      const request = await vi.waitFor(() => {
        const query = current.frames.find(frame => frame.type === "list_commands");
        expect(query).toBeDefined();
        return query!;
      });
      replyCommands(channel, request.id, name);
    } else {
      const { route, request } = await waitForControl(({ request }) => request.type === "list_project_commands");
      replyControl(harness.relays[0], route, { control_version: CONTROL_VERSION, type: "list_project_commands_result", target_channel_id: request.channel_id,
        in_reply_to: request.request_id, status: "ok", result: { commands: [{ name, source: "skill" }], truncated: false } });
    }
    await screen.getByRole("button", { name: text, exact: true }).click();
    await (mode === "first send" ? screen.getByTestId("chat-first-send") : screen.getByRole("button", { name: "Send message", exact: true })).click();
    await vi.waitFor(() => expect(reference()).toHaveTextContent("review"));
    const optimisticKey = reference()?.closest(".pwa-user-row")?.getAttribute("data-viewport-row");
    if (mode === "first send") {
      const { route, request } = await waitForControl(({ request }) => request.type === "start_slot");
      expect(harness.channels).toHaveLength(0);
      harness.slots = [slot];
      replyControl(harness.relays[0], route, { control_version: CONTROL_VERSION, type: "start_slot_result", target_channel_id: request.channel_id,
        in_reply_to: request.request_id, status: "ok", result: { operation: "start_slot", slot } });
      harness.relays[0].emit("control", discovery(true));
      channel = await waitForHello();
      readySession(channel, true);
    } else if (mode === "resumed") {
      await waitForControl(({ request }) => request.type === "resume_slot");
      announceSendSessions(true);
      channel = await waitForSendPeer(SLOT);
      readySendSession(channel, SEND_SOURCE);
    }
    if (!channel) throw new Error("Expected the session channel");
    const live = channel;
    await vi.waitFor(() => expect(sentUserMessages(live)).toEqual([expect.objectContaining({ text })]));
    const [sent] = sentUserMessages(live);
    expect(sent).not.toHaveProperty("localCommand");
    expect(optimisticKey).toBe(`pending:pending:${sent.client_request_id}`);
    await vi.waitFor(() => expect(reference()?.closest(".pwa-user-row")?.getAttribute("data-viewport-row")).toBe(optimisticKey));
    acknowledgeSend(live, sent);
    await vi.waitFor(() => expect(document.querySelector('.pwa-user-row .pwa-message.user p')?.textContent).toBe(text));
    expect(reference()).toBeNull();
    expect(sentUserMessages(live)).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test.each([
  { mode: "online", returnDuringUpload: false }, { mode: "online", returnDuringUpload: true },
  { mode: "resumed", returnDuringUpload: false }, { mode: "resumed", returnDuringUpload: true },
] as const)("$mode attachment sending continues on A while B sends independently (return during upload: $returnDuringUpload)", async ({ mode, returnDuringUpload }) => {
  harness.slots = mode === "online" ? [SEND_SOURCE] : [{ ...SEND_SOURCE, state: "stopped", runtime_instance_id: undefined }];
  const screen = await renderPwa(<PwaApp />);
  const input = screen.getByPlaceholder(LIVE_INPUT);
  const send = screen.getByRole("button", { name: "Send message", exact: true });
  const firstRow = screen.getByRole("button", { name: "First", exact: true });
  const secondRow = screen.getByRole("button", { name: "Second", exact: true });
  const text = "Send these files only to A";
  const secondText = "B can send before A finishes";
  const secondDraft = "Keep this next draft in B";
  let workingGaps = 0;
  const watchWorking = new MutationObserver(() => { if (!workingActivity()) workingGaps++; });
  try {
    await discoverDevice(mode === "online");
    if (mode === "resumed") await firstRow.click();
    else {
      const first = await waitForHello();
      readySendSession(first, SEND_SOURCE);
      replyAttachmentCapabilities(first);
    }
    const add = screen.getByRole("button", { name: "Add attachments", exact: true });
    await expect.element(add).toBeEnabled();
    await input.fill(text);
    addColdFiles([new File(["original"], "source.txt", { type: "text/plain" })]);
    await expect.element(attachmentAction(screen, "Remove", "source.txt")).toBeVisible();
    await send.click();
    if (mode === "resumed") {
      await waitForControl(({ request }) => request.type === "resume_slot");
      await expect.element(add).toBeDisabled();
      await expect.element(input).toHaveValue("");
      expect(workingActivity()).toHaveTextContent("Working…");
      watchWorking.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-working"] });
      announceSendSessions(true);
      const first = await waitForSendPeer(SLOT);
      readySendSession(first, SEND_SOURCE);
      await expect.poll(() => first.frames.some(frame => frame.type === "attachment_capabilities_request")).toBe(true);
      replyAttachmentCapabilities(first);
    }
    const first = await waitForSendPeer(SLOT);
    const { until, completed } = uploadReplies(first);
    await until(() => expect(first.frames.some(frame => frame.type === "attachment_finish")).toBe(true), "attachment_finish");
    if (mode === "resumed") {
      watchWorking.disconnect();
      expect(workingActivity()).toHaveTextContent("Working…");
      expect(workingGaps, "Working must not disappear during recovery or attachment handoff").toBe(0);
    } else announceSendSessions(true);
    await secondRow.click();
    await expect.element(screen.getByRole("dialog", { name: "Stop sending attachments?", exact: true })).not.toBeInTheDocument();
    const second = await waitForSendPeer(CURSOR);
    readySendSession(second, SEND_DESTINATION);
    await expect.element(secondRow).toHaveAttribute("aria-current", "true");
    await expect.element(input).toHaveValue("");
    await expect.element(attachmentAction(screen, "Remove", "source.txt")).not.toBeInTheDocument();
    expect(workingActivity()).toBeNull();
    await input.fill(secondText);
    await send.click();
    expect(sentUserMessages(second)).toEqual([expect.objectContaining({ session_id: NEW_SESSION, text: secondText })]);
    await input.fill(secondDraft);
    expect(first.closed).toBe(false);
    expect(sentUserMessages(first)).toHaveLength(0);
    if (returnDuringUpload) {
      await firstRow.click();
      await expect.element(firstRow).toHaveAttribute("aria-current", "true");
      await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
      if (mode === "resumed") expect(workingActivity()).toHaveTextContent("Working…");
      expect(completed.size).toBe(0);
      expect(sentUserMessages(first)).toHaveLength(0);
    }

    await until(() => {
      expect(completed.has("source.txt")).toBe(true);
      expect(sentUserMessages(first)).toEqual([expect.objectContaining({ session_id: SESSION, text,
        attachment_ids: [completed.get("source.txt")!.attachment_id] })]);
    });
    const [sent] = sentUserMessages(first);
    const sourcePeers = () => harness.channels.filter(channel => channel.endpointId === SLOT);
    const observed = () => sourcePeers().flatMap(channel => channel.frames.filter(frame => frame.type === "user_message_observed"));
    acknowledgeSend(first, sent);
    await expect.poll(observed).toMatchObject([{ client_request_id: sent.client_request_id, message_id: "committed-send" }]);
    if (!returnDuringUpload) {
      await expect.element(secondRow).toHaveAttribute("aria-current", "true");
      await expect.element(input).toHaveValue(secondDraft);
      await expect.element(input).toHaveFocus();
      await expect.element(screen.getByText(text, { exact: true })).not.toBeInTheDocument();
      await firstRow.click();
    }
    await expect.element(firstRow).toHaveAttribute("aria-current", "true");
    await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    await expect.element(input).toHaveValue("");
    expect(first.frames.filter(frame => frame.type === "attachment_begin")).toHaveLength(1);
    expect(first.frames.filter(frame => frame.type === "attachment_finish")).toHaveLength(1);
    expect(first.frames.some(frame => frame.type === "attachment_cancel")).toBe(false);
    expect(second.frames.some(frame => frame.type === "attachment_begin")).toBe(false);
    await secondRow.click();
    await expect.element(input).toHaveValue(secondDraft);
    expect(sourcePeers().flatMap(sentUserMessages)).toEqual([sent]);
    expect(observed()).toHaveLength(1);
    expect(harness.channels.filter(channel => channel.endpointId === CURSOR).flatMap(sentUserMessages)).toEqual([
      expect.objectContaining({ session_id: NEW_SESSION, text: secondText }),
    ]);
  } finally { watchWorking.disconnect(); await screen.unmount(); }
});

test.each(["auto", "download"])("notifications for the same session do not reject an active media %s transfer", async intent => {
  const { screen, channel } = await enterSession(true);
  try {
    const base = { leaf_id: null, session_id: SESSION, group_id: "art", timestamp: 1 };
    const emit = (event: Extract<ServerFrame, { type: "timeline_event" }>["event"]) =>
      channel.emit({ protocol_version: 3, type: "timeline_event", session_id: SESSION, leaf_id: null, event });
    for (const seq of [1, 2]) {
      const image = intent === "auto" && seq === 1;
      emit({ ...base, event_id: `media-${seq}`, event_seq: seq, kind: "custom", truncated: false, payload: {
        custom_type: PUBLISHED_FILE_TYPE, data: { byte_length: 200, tool_call_id: `publish-${seq}`,
          mime_type: image ? "image/png" : "video/mp4", file_name: image ? "scene.png" : `scene-${seq}.mp4` },
      } });
    }
    emit({ ...base, event_id: "ended", event_seq: 3, kind: "run_end", status: "complete" });
    await screen.getByRole("button", { name: "File list", exact: true }).click();
    const list = screen.getByRole("dialog", { name: "File list" });
    await expect.element(list).toBeVisible();
    if (intent === "download") await list.getByRole("button", { name: "Download scene-1.mp4" }).click();
    await waitForControl(({ request }) => request.type === "session_resource" && request.frame.type === "file_open" && request.frame.publication_id === "media-1");
    await expect.poll(() => history.state?.piAirMediaList).toBe(true);
    push.receive!(startupNotification());
    await waitForControl(({ request }) => request.type === "list_slots" && request.slot_ids?.[0] === SLOT);
    await expect.element(screen.getByText("The session linked to this notification is unavailable.", { exact: true })).not.toBeInTheDocument();
    await expect.element(list).not.toBeInTheDocument();
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toBeVisible();
    expect(controlTraffic().filter(({ request }) => request.type === 'session_resource' && request.frame.type === 'file_open'
      && request.frame.publication_id === 'media-1')).toHaveLength(1);
    expect(controlTraffic().some(({ request }) => request.type === "session_resource" && request.frame.type === "file_close")).toBe(false);
    expect(harness.channels).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test.each([false, true])("reader preview does not block navigation and is never assigned to a replacement session (replaced=%s)", async replaced => {
  const { screen, channel } = await enterSession(true);
  const dialog = screen.getByRole("dialog", { name: "Cancel file fetching?", exact: true });
  const newChat = screen.getByTestId("chat-new");
  try {
    sendAssistantRecord(channel, SESSION, "Look at [script](./script.py)");
    await screen.getByRole("button", { name: "script", exact: true }).click();
    const { request, route } = await waitForControl(({ request }) => request.type === "session_resource" && request.frame.type === "file_reference_open");
    if (request.type !== "session_resource" || request.frame.type !== "file_reference_open") throw new Error("Expected a file reference open");
    const transferId = "script-transfer";
    replyControl(harness.relays[0], route, { type: "session_resource_result", control_version: CONTROL_VERSION, status: "ok",
      target_channel_id: request.channel_id, in_reply_to: request.request_id, result: { slot_id: SLOT, session_id: SESSION, frame: {
        protocol_version: 3, type: "file_opened", target_channel_id: request.frame.channel_id, in_reply_to: request.frame.id,
        session_id: SESSION, reference: request.frame.reference, file_version: "a".repeat(64), resume_anchor: crypto.randomUUID(), transfer_id: transferId,
        file_name: "script.py", mime_type: "text/plain", byte_length: 20, preview: { kind: "text" },
      } } });
    const { request: digest, route: digestRoute } = await waitForControl(({ request }) => request.type === "session_resource" && request.frame.type === "file_digest" && request.frame.transfer_id === transferId);
    if (digest.type !== 'session_resource' || digest.frame.type !== 'file_digest') throw new Error('Expected a file digest');
    await expect.poll(() => document.querySelector(".pwa-file-reader")?.isConnected).toBe(true);
    const reader = document.querySelector(".pwa-file-reader")!;
    const fileCloses = () => controlTraffic().flatMap(({ request }) =>
      request.type === "session_resource" && request.frame.type === "file_close" ? [request] : []);
    if (replaced) {
      replaceSession(channel);
      const replacement = await waitForHello(1);
      readySession(replacement, true, NEW_SESSION);
      await expect.element(screen.getByText(REMOTE_SWITCH, { exact: true })).toBeVisible();
    }
    await newChat.click();
    await waitForNewTarget(screen);
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.poll(() => reader.isConnected).toBe(false);
    expect(fileCloses().some(request => request.session_id === NEW_SESSION)).toBe(false);
    if (!replaced) {
      // 切会话只卸载阅读器；原会话中已开始的全文读取仍须等回执，终态只关闭原句柄。
      expect(fileCloses()).toHaveLength(0);
      replyControl(harness.relays[0], digestRoute, { type: 'session_resource_result', control_version: CONTROL_VERSION, status: 'ok',
        target_channel_id: digest.channel_id, in_reply_to: digest.request_id, result: { slot_id: SLOT, session_id: SESSION, frame: {
          protocol_version: 3, type: 'file_error', code: 'file_changed', transfer_id: transferId,
          target_channel_id: digest.frame.channel_id, in_reply_to: digest.frame.id, session_id: SESSION,
        } } });
      await expect.poll(fileCloses).toMatchObject([{ slot_id: SLOT, session_id: SESSION, frame: { transfer_id: transferId } }]);
      expect(document.querySelector('.pwa-file-reader')).toBeNull();
    }
  } finally { await screen.unmount(); }
});

test.each(["bye", "reset"] as const)("remote replacement keeps source drafts separate and confirms the new scope: %s", async (mode) => {
  const { screen, channel } = await enterSession(true);
  const input = screen.getByPlaceholder("Message your agent…");
  const menu = screen.getByTestId("chat-session-menu");
  try {
    replyModels(channel, modelLists(channel)[0].id, ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels);
    await input.fill("Keep this draft in its original session");
    if (mode === "reset") channel.emit({ protocol_version: 3, type: "reset", target_channel_id: channel.channelId,
      session_id: SESSION, leaf_id: null, reason: "session_replaced" });
    else replaceSession(channel);
    const replacement = await waitForHello(1);
    readySession(replacement, true, NEW_SESSION);
    await expect.element(input).toHaveValue("");
    await expect.element(screen.getByRole("button", { name: "Pi commands", exact: true })).toBeEnabled();
    await expect.element(screen.getByText(REMOTE_SWITCH, { exact: true })).toBeVisible();
    await expect.element(menu).not.toBeInTheDocument();
    await expectModelChip(screen, "Alpha", "medium");
    await showThinking(screen);
    await expect.element(modelPanel(screen).getByRole("button", { name: "Change model · Current model unavailable", exact: true })).toBeVisible();
    await expect.element(thinkingSlider(screen)).not.toBeInTheDocument();
    replyModels(replacement, modelLists(replacement).at(-1)!.id, BETA, "off", ["off"]);
    await expectModelChip(screen, "Beta", "off");
    await userEvent.keyboard("{Escape}");
    harness.slots = [{ ...slot, session_id: NEW_SESSION }];
    await screen.getByRole("button", { name: "Refresh sessions", exact: true }).click();
    await expect.element(menu).toBeEnabled();
    await expect.poll(() => readStoredDrafts()[JSON.stringify([DEVICE, "resume", SLOT, SESSION])]).toBe("Keep this draft in its original session");
  } finally { await screen.unmount(); }
});

test("an immediate pin stays bound to the original session if Pi replaces it during menu exit", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const trigger = screen.getByTestId("chat-session-menu");
    await trigger.click();
    const menu = screen.getByRole("menu");
    const pin = menu.getByRole("menuitem", { name: "Pin session", exact: true });
    await expect.element(pin).toBeVisible();
    const panel = menu.element();
    await expect.poll(() => getComputedStyle(panel).opacity).toBe("1");
    flushSync(() => (pin.element() as HTMLButtonElement).click());
    expect(panel.isConnected).toBe(true);
    expect(panel.hasAttribute("inert")).toBe(true);
    const request = controlTraffic().find(({ request }) => request.type === "set_session_pin")?.request;
    expect(request).toMatchObject({ slot_id: SLOT, session_id: SESSION, pinned: true });
    replaceSession(channel);
    const replacement = await waitForHello(1);
    readySession(replacement, true, NEW_SESSION);
    await expect.element(screen.getByText(REMOTE_SWITCH, { exact: true })).toBeVisible();
    await expect.element(trigger).not.toBeInTheDocument();
    expect(panel.isConnected).toBe(false);
    expect(controlTraffic().filter(({ request }) => request.type === "set_session_pin").map(({ request }) => request)).toEqual([request]);
  } finally { await screen.unmount(); }
});

test("pin admission follows the managed session during a Worker replacement", async () => {
  const { screen } = await enterSession(true);
  try {
    const state = discovery(true);
    state.endpoints[0].runtime_instance_id = OTHER_PROJECT;
    harness.slots = [{ ...slot, runtime_instance_id: OTHER_PROJECT }];
    harness.relays[0].emit("control", state);
    await waitForHello(1); // 新 Worker 还未握手，不是置顶权限的前置条件。
    await screen.getByTestId("chat-session-menu").click();
    await screen.getByRole("menuitem", { name: "Pin session", exact: true }).click();
    const { request } = await waitForControl(({ request }) => request.type === "set_session_pin");
    expect(request).toMatchObject({ slot_id: SLOT, session_id: SESSION, pinned: true });
  } finally { await screen.unmount(); }
});

test("fast unpin confirmation keeps the row locked until its replacement at the window boundary is known", async () => {
  await page.viewport(1440, 900);
  const oldest: SlotSummary = { slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped",
    session_name: "Oldest", created_at: 0, pinned_at: 10 };
  const recent: SlotSummary[] = Array.from({ length: 32 }, (_, index) => ({ slot_id: crypto.randomUUID(), session_id: crypto.randomUUID(),
    project_id: PROJECT, state: "stopped", session_name: `Recent ${index}`, created_at: 100 - index }));
  harness.slots = [oldest, ...recent];
  const screen = await renderPwa(<PwaApp />);
  const rows = screen.getByTestId("chat-session-row");
  const target = rows.filter({ has: page.getByRole("button", { name: "Oldest", exact: true }) });
  const actions = target.getByTestId("chat-session-menu");
  const pinned = screen.getByRole("region", { name: "Pinned", exact: true });
  try {
    await vi.waitFor(() => expect(harness.relays[0]?.subscriptions.length).toBeGreaterThan(0));
    const relay = harness.relays[0];
    relay.emit("control", discovery());
    await expect.element(pinned).toBeVisible();
    await actions.click();
    harness.deferSlots = true;
    await screen.getByRole("menuitem", { name: "Unpin session", exact: true }).click();
    const ticket = await waitForControl(({ request }) => request.type === "set_session_pin");
    expect(ticket.request).toMatchObject({ pinned: false, slot_id: SLOT });
    const before = controlTraffic().length;
    replyControl(relay, ticket.route, { control_version: CONTROL_VERSION, type: "set_session_pin_result", status: "ok",
      target_channel_id: ticket.request.channel_id, in_reply_to: ticket.request.request_id, result: { slot_id: SLOT, session_id: SESSION } });
    const refresh = () => controlTraffic().slice(before).find(({ request }) => request.type === "list_slots");
    await vi.waitFor(() => expect(refresh()).toBeDefined());
    await expect.element(pinned).not.toBeInTheDocument();
    await expect.element(target).toBeInTheDocument();
    await actions.click();
    await expect.element(screen.getByRole("menuitem", { name: "Pin session", exact: true })).toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Escape}");
    const { route, request } = refresh()!;
    replyControl(relay, route, { control_version: CONTROL_VERSION, type: "list_slots_result", status: "ok", target_channel_id: request.channel_id,
      in_reply_to: request.request_id, result: { items: recent, next_cursor: "older" } });
    await expect.element(target).not.toBeInTheDocument();
    await expect.element(rows.last()).toHaveTextContent("Recent 31");
    expect(rows.elements()).toHaveLength(32);
    expect(controlTraffic().filter(({ request }) => request.type === "set_session_pin")).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("two rows have independent pending pin operations", async () => {
  const sourceTitle = "Demo", savedTitle = "Stopped session";
  const saved: SlotSummary = { slot_id: OTHER_PROJECT, project_id: PROJECT, session_id: NEW_SESSION, state: "stopped", session_name: savedTitle };
  harness.slots = [slot, saved];
  const { screen } = await enterSession(true);
  const row = (title: string) => screen.getByTestId("chat-session-row").filter({ has: page.getByRole("button", { name: title, exact: true }) });
  const draft = screen.getByPlaceholder("Message your agent…");
  const menu = screen.getByRole("menu");
  const pinItem = () => menu.getByRole("menuitem", { name: "Pin session", exact: true });
  const openActions = async (title: string) => { await row(title).getByTestId("chat-session-menu").click(); };
  const requestPin = async (target: SlotSummary, title: string) => {
    await openActions(title);
    await expect.element(pinItem()).toBeEnabled();
    await pinItem().click();
    const ticket = await waitForControl(({ request }) => request.type === "set_session_pin" && request.slot_id === target.slot_id);
    expect(ticket.request).toMatchObject({ slot_id: target.slot_id, session_id: target.session_id, pinned: true });
    return ticket;
  };
  const confirmPin = ({ route, request }: ControlTicket, target: SlotSummary, pinnedAt: number) => {
    harness.slots = harness.slots.map(item => item.slot_id === target.slot_id ? { ...item, pinned_at: pinnedAt } : item);
    replyControl(harness.relays[0], route, { control_version: CONTROL_VERSION, type: "set_session_pin_result", status: "ok",
      target_channel_id: request.channel_id, in_reply_to: request.request_id,
      result: { slot_id: target.slot_id, session_id: target.session_id, pinned_at: pinnedAt } });
  };
  try {
    await draft.fill("Keep the live draft");
    const pinned = screen.getByRole("region", { name: "Pinned", exact: true });
    const first = await requestPin(slot, sourceTitle);
    await expect.element(pinned.getByRole("button", { name: sourceTitle, exact: true })).toBeVisible();
    await openActions(sourceTitle);
    await expect.element(menu.getByRole("menuitem", { name: "Unpin session", exact: true })).toHaveAttribute("aria-disabled", "true");
    await expect.element(menu.getByRole("menuitem", { name: "Rename session", exact: true })).toBeEnabled();
    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
    const second = await requestPin(saved, savedTitle);
    await expect.element(pinned.getByRole("button", { name: savedTitle, exact: true })).toBeVisible();
    confirmPin(first, slot, 10);
    await expect.element(pinned.getByRole("button", { name: sourceTitle, exact: true })).toHaveAttribute("aria-current", "true");
    await openActions(savedTitle);
    await expect.element(menu.getByRole("menuitem", { name: "Unpin session", exact: true })).toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
    confirmPin(second, saved, 11);
    await expect.element(pinned.getByRole("button", { name: savedTitle, exact: true })).toBeVisible();
    await expect.element(draft).toHaveValue("Keep the live draft");
    expect(controlTraffic().filter(({ request }) => request.type === "set_session_pin")).toHaveLength(2);
  } finally { await screen.unmount(); }
});

test.each(["unused", "sent", "cleared", "attachment removed"] as const)("remote replacement preserves each session's draft and attachment ownership: %s", async mode => {
  const { screen, channel } = await enterSession(true);
  const sourceKey = JSON.stringify([DEVICE, "resume", SLOT, SESSION]);
  const input = screen.getByPlaceholder("Message your agent…");
  const originalFile = screen.getByRole("button", { name: "Remove source.txt", exact: true });
  const oldAnswer = screen.getByText("Content only belonging to A", { exact: true });
  const sourceDraft = "Do not lose the source draft";
  try {
    sendAssistantRecord(channel, SESSION, "Content only belonging to A");
    await expect.element(oldAnswer).toBeVisible();
    replyAttachmentCapabilities(channel);
    await input.fill(sourceDraft);
    addColdFiles([new File(["original"], "source.txt", { type: "text/plain" })]);
    await expect.element(originalFile).toBeVisible();
    replaceSession(channel);
    let replacement = await waitForHello(1);
    readySession(replacement, true, NEW_SESSION);
    await expect.element(screen.getByText(REMOTE_SWITCH, { exact: true })).toBeVisible();
    await expect.element(oldAnswer).not.toBeInTheDocument();
    await expect.element(input).not.toHaveAttribute("readonly");
    await expect.element(input).toHaveValue("");
    await expect.element(screen.getByRole("button", { name: "Pi commands", exact: true })).toBeEnabled();
    await expect.element(modelSettings(screen)).toBeEnabled();
    replyAttachmentCapabilities(replacement, NEW_SESSION);
    await expect.element(screen.getByRole("button", { name: "Add attachments", exact: true })).toBeEnabled();
    if (mode === "sent" || mode === "cleared") {
      await input.fill("Only for B");
      if (mode === "sent") {
        await screen.getByRole("button", { name: "Send message", exact: true }).click();
        expect(replacement.frames.find(frame => frame.type === "user_message")).toMatchObject({ session_id: NEW_SESSION, text: "Only for B" });
      } else {
        await input.fill("");
        replaceSession(replacement, NEW_SESSION);
        replacement = await waitForHello(2);
        readySession(replacement, true, NEW_SESSION);
        await expect.element(screen.getByText(REMOTE_SWITCH, { exact: true })).toBeVisible();
      }
    } else if (mode === "attachment removed") {
      const targetFile = screen.getByRole("button", { name: "Remove target.txt", exact: true });
      addColdFiles([new File(["target"], "target.txt", { type: "text/plain" })]);
      await targetFile.click();
      await expect.element(targetFile).not.toBeInTheDocument();
    }
    await expect.element(input).toHaveValue("");
    await expect.element(originalFile).not.toBeInTheDocument();
    await expect.poll(() => readStoredDrafts()[sourceKey]).toBe(sourceDraft);
    replaceSession(replacement, NEW_SESSION);
    const sourceAgain = await waitForHello(mode === "cleared" ? 3 : 2);
    readySession(sourceAgain, true);
    await expect.element(input).toHaveValue(sourceDraft);
    await expect.element(originalFile).toBeVisible();
  } finally { await screen.unmount(); }
});

test("a real workspace migration hands off its draft without bypassing target data readiness", async () => {
  const { screen, channel } = await enterSession(true);
  const input = screen.getByPlaceholder("Message your agent…");
  const send = screen.getByRole("button", { name: "Send message", exact: true });
  try {
    replyAttachmentCapabilities(channel);
    await input.fill("Handoff waits for B data");
    channel.emit({ protocol_version: 3, type: "workspace_switch", operation_id: "switch-data", session_id: SESSION, leaf_id: null,
      workspace_name: "review", status: "completed", target_session_id: NEW_SESSION, created: true });
    replaceSession(channel);
    const replacement = await waitForHello(1);
    readySession(replacement, true, NEW_SESSION, undefined, 1);
    const findSync = () => replacement.frames.find(frame => frame.type === "session_sync");
    await vi.waitFor(() => expect(findSync()).toBeDefined());
    await expect.element(input).toHaveValue("Handoff waits for B data");
    await expect.element(send).toBeDisabled();
    expect(replacement.frames.some(frame => frame.type === "user_message")).toBe(false);
    replacement.emit({ protocol_version: 3, target_channel_id: replacement.channelId, in_reply_to: findSync()!.id,
      type: "session_history_chunk", session_id: NEW_SESSION, leaf_id: null, chunk_index: 0, fragments: [], final_chunk: true, eos: true,
      events: [{ event_id: "new-record", group_id: "new-turn", event_seq: 1, session_id: NEW_SESSION, leaf_id: null,
        timestamp: 1, kind: "assistant", status: "complete", blocks: [{ type: "text", text: "Verified data in B" }] }] });
    await expect.element(send).toBeEnabled();
    await expect.element(input).toHaveValue("Handoff waits for B data");
    await expect.element(screen.getByText("Verified data in B", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(REMOTE_SWITCH, { exact: true })).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test("a ready extension replacement enters once without waiting for an old view fade or replaying on repeated readiness", async () => {
  const { screen, channel } = await enterSession(true);
  const animate = vi.spyOn(HTMLElement.prototype, "animate");
  const getFades = () => animate.mock.calls.filter((_, index) => (animate.mock.contexts[index] as Element).matches(".pwa-message-list"));
  const old = screen.getByText("Old session before ready replacement", { exact: true });
  const empty = screen.getByRole("heading", { name: "Start a new session", exact: true });
  const notice = screen.getByText(REMOTE_SWITCH, { exact: true });
  try {
    sendAssistantRecord(channel, SESSION, "Old session before ready replacement");
    await expect.element(old).toBeVisible();
    replaceSession(channel);
    const replacement = await waitForHello(1);
    animate.mockClear();
    flushSync(() => readySession(replacement, true, NEW_SESSION));
    expect(old.query()).toBeNull();
    expect(document.querySelector(".pwa-skeleton-rows")).toBeNull();
    expect(empty.query()).not.toBeNull();
    await expect.element(empty).toHaveClass("pwa-sr-only");
    expect(document.querySelector(".pwa-chat-new-mark")).toBeVisible();
    expect(getFades().map(([frames]) => frames)).toEqual([[{ opacity: CONTENT_ENTER_OPACITY }, { opacity: 1 }]]);
    await expect.element(notice).toBeVisible();
    readySession(replacement, true, NEW_SESSION);
    await expect.element(notice).toBeVisible();
    expect(getFades()).toHaveLength(1);
  } finally { animate.mockRestore(); await screen.unmount(); }
});

test("hot first send shows Working with a late association, then drops it on verified displayed output", async () => {
  const { screen, channel } = await enterSession();
  try {
    await expect.element(screen.getByRole("heading", { name: "Start a new session", exact: true })).toHaveClass("pwa-sr-only");
    expect(document.querySelector(".pwa-chat-new-mark")).toBeVisible();
    await screen.getByPlaceholder("Message your agent…").fill("First hot message");
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    const sent = channel.frames.find((frame) => frame.type === "user_message")!;
    const emit = (event: Extract<ServerFrame, { type: "timeline_event" }>["event"]) => channel.emit({ protocol_version: 3, type: "timeline_event", session_id: SESSION, leaf_id: event.leaf_id, event });
    const scope = { session_id: SESSION, leaf_id: null, group_id: "our-run", timestamp: 1 };
    emit({ ...scope, event_id: "committed-user", message_id: "committed-user", event_seq: 1, kind: "user", origin: "pwa", sender_ref: "self", delivery: "normal", status: "committed", blocks: [{ type: "text", text: "First hot message" }] });
    emit({ ...scope, event_id: "committed-reply", event_seq: 2, kind: "assistant", status: "complete", blocks: [{ type: "text", text: "Early answer, late association" }] });
    const working = () => document.querySelector(".pwa-turn-activity[data-working]");
    await expect.element(screen.getByText("Early answer, late association", { exact: true })).toBeVisible();
    await expect.poll(() => document.querySelector(".pwa-chat-new-mark")).toBeNull();
    expect(working()).not.toBeNull();
    expect(document.querySelector(".pwa-composer-stop")).toBeNull();
    channel.emit({ protocol_version: 3, type: "user_message_status", target_channel_id: channel.channelId, in_reply_to: sent.id,
      session_id: SESSION, leaf_id: null, client_request_id: sent.client_request_id, message_id: "committed-user", group_id: "our-run", status: "committed" });
    await expect.poll(working).toBeNull();
    await expect.element(screen.getByRole("heading", { name: "Demo", exact: true })).toBeVisible();
    await expect.element(screen.getByTestId("chat-session-row").getByRole("button", { name: "First hot message", exact: true })).toBeVisible();
    const messages = document.querySelectorAll(".pwa-message.user");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toHaveTextContent("First hot message");
  } finally { await screen.unmount(); }
});

test("reclaim preserves the draft, attachments and conversation without offering instance controls", async () => {
  const { screen, channel } = await enterSession(true);
  const input = screen.getByPlaceholder(LIVE_INPUT);
  try {
    replyAttachmentCapabilities(channel);
    await input.fill("Keep this online draft");
    addColdFiles([new File(["abc"], "keep.txt")]);
    await expect.element(screen.getByRole("button", { name: "Remove keep.txt" })).toBeVisible();
    const list = document.querySelector(".pwa-message-list");
    harness.slots = [{ slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped" }];
    harness.relays[0].emit("control", discovery(false));
    await expect.element(screen.getByTestId("chat-session-row")).toHaveAttribute("data-liveness", "stopped");
    await expect.element(input).toHaveValue("Keep this online draft");
    await expect.element(input).not.toHaveAttribute("readonly");
    await expect.element(screen.getByRole("button", { name: "Remove keep.txt" })).toBeVisible();
    expect(document.querySelector(".pwa-message-list")).toBe(list);
    expect(channel.closed).toBe(true);
    expect(controlTraffic().some(({ request }) => request.type === "stop_slot" || request.type === "resume_slot")).toBe(false);
    await expect.element(screen.getByTestId("chat-resume")).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test.each(["live", "stopped"] as const)("a new Worker keeps the existing %s reader and Control transfer open through handshake and sync", async mode => {
  const event = { session_id: SESSION, leaf_id: null, event_id: "old-answer", event_seq: 1, group_id: "old-run", timestamp: 1,
    kind: "assistant" as const, status: "complete" as const, blocks: [{ type: "text" as const, text: "Look at [script](./script.py)" }] };
  if (mode === "stopped") harness.slots = [{ slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped" }];
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(mode === "live");
    if (mode === "live") {
      const channel = await waitForHello();
      readySession(channel, true);
      await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toBeVisible();
      sendAssistantRecord(channel, SESSION, event.blocks[0].text);
    } else {
      await screen.getByTestId("chat-session-row").getByRole("button").first().click();
      const { route, request } = await waitForControl(({ request }) => request.type === "read_session_history");
      replyControl(harness.relays[0], route, { type: "read_session_history_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
        in_reply_to: request.request_id, status: "ok", result: { slot_id: SLOT, session_id: SESSION, leaf_id: null, snapshot_id: "file-snapshot",
          head_seq: 1, start_seq: 1, end_seq: 1, fragments: [], events: [event] } });
    }
    await screen.getByRole("button", { name: "script", exact: true }).click();
    await waitForControl(({ request }) => request.type === "session_resource" && request.frame.type === "file_reference_open");
    await expect.poll(() => document.querySelector(".pwa-file-reader")?.isConnected).toBe(true);
    const reader = document.querySelector(".pwa-file-reader")!;
    const state = discovery(true);
    state.endpoints[0].runtime_instance_id = OTHER_PROJECT;
    harness.slots = [{ ...slot, runtime_instance_id: OTHER_PROJECT }];
    harness.relays[0].emit("control", state);
    const next = await waitForHello(mode === "live" ? 1 : 0);
    expect(reader.isConnected, "while connecting").toBe(true);
    readySession(next, true, SESSION, undefined, 1);
    await vi.waitFor(() => expect(next.frames.some(frame => frame.type === "session_sync")).toBe(true));
    const sync = next.frames.find(frame => frame.type === "session_sync")!;
    expect(reader.isConnected, "while checking the branch").toBe(true);
    next.emit({ protocol_version: 3, type: "session_history_chunk", session_id: SESSION, leaf_id: null, target_channel_id: next.channelId,
      in_reply_to: sync.id, chunk_index: 0, final_chunk: true, eos: true, fragments: [], events: [event] });
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).not.toHaveAttribute("readonly");
    expect(reader.isConnected, "after handoff").toBe(true);
    expect(controlTraffic().filter(({ request }) => request.type === "session_resource")).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test.each(["online", "reconnect"] as const)("previously opened sessions keep their own delivery, queue and split replies (%s)", async mode => {
  harness.slots = [{ ...slot, session_name: "First", created_at: 2 }];
  const { screen, channel } = await enterSession(true);
  try {
    const input = screen.getByPlaceholder(LIVE_INPUT);
    if (mode === "online") {
      await input.fill("Submitted on A");
      await screen.getByRole("button", { name: "Send message", exact: true }).click();
    }
    harness.slots.push({ ...slot, slot_id: CURSOR, runtime_instance_id: OTHER_PROJECT, session_id: NEW_SESSION, session_name: "Second", created_at: 1 });
    const state = discovery(true);
    state.endpoints.push({ endpoint_id: CURSOR, runtime_instance_id: OTHER_PROJECT, metadata: { name: "Second" } });
    const relay = harness.relays[0];
    relay.emit("control", state);
    await screen.getByRole("button", { name: "Second", exact: true }).click();
    const second = await waitForHello(1);
    readySession(second, true, NEW_SESSION);
    await input.fill("Only on B");
    let first = channel;
    const scope = { session_id: SESSION, leaf_id: null, group_id: "turn-a", timestamp: 1 };
    if (mode === "reconnect") {
      const before = relay.subscriptions.length;
      window.dispatchEvent(new Event("offline"));
      expect([channel.closed, second.closed]).toEqual([true, true]);
      window.dispatchEvent(new Event("online"));
      await vi.waitFor(() => expect(relay.subscriptions.length).toBeGreaterThan(before));
      relay.emit("control", state);
      await vi.waitFor(() => expect(harness.channels.slice(2).map(peer => peer.endpointId)).toEqual([CURSOR, SLOT]));
      readySession(harness.channels[2], true, NEW_SESSION);
      first = harness.channels[3];
      readySession(first, true, SESSION);
      await vi.waitFor(() => expect(first.frames.some(frame => frame.type === "session_status_subscribe")).toBe(true));
      expect(controlTraffic().some(({ request }) => request.type === "resume_slot" || request.type === "start_slot")).toBe(false);
    } else {
      const [sent] = sentUserMessages(first);
      first.emit({ protocol_version: 3, type: "user_message_status", target_channel_id: first.channelId, in_reply_to: sent.id,
        ...scope, client_request_id: sent.client_request_id, message_id: "user-a", status: "committed" });
      first.emit({ protocol_version: 3, type: "timeline_event", session_id: SESSION, leaf_id: null, event: { ...scope,
        event_id: "user-a", message_id: "user-a", event_seq: 1, kind: "user", origin: "pwa", sender_ref: "self", delivery: "normal",
        status: "committed", blocks: [{ type: "text", text: "Submitted on A" }] } });
      expect(first.frames.filter(frame => frame.type === "user_message_observed")).toMatchObject([{ client_request_id: sent.client_request_id, message_id: "user-a" }]);
    }
    showSharedQueue(first);
    const body = JSON.stringify({ ...scope, event_id: "answer-a", event_seq: mode === "online" ? 2 : 1,
      kind: "assistant", status: "complete", blocks: [{ type: "text", text: "Split reply for A" }] });
    const fragment = { protocol_version: 3, type: "timeline_event_fragment", session_id: SESSION, leaf_id: null, event_id: "answer-a" } as const;
    first.emit({ ...fragment, index: 0, data_base64: btoa(body.slice(0, 48)), final: false });
    await expect.element(input).toHaveValue("Only on B");
    expect(document.querySelector(".pwa-message-list")?.textContent).not.toContain("Queued by another device");
    const source = screen.getByTestId("chat-session-row").nth(0).getByRole("button").first();
    await expect.element(source).not.toHaveAttribute("aria-current", "true");
    await source.click();
    await expect.element(input).toHaveValue("");
    await expect.element(screen.getByText(/Queued by another device/)).toBeVisible();
    first.emit({ ...fragment, index: 1, data_base64: btoa(body.slice(48)), final: true });
    await expect.element(screen.getByText("Split reply for A", { exact: true })).toBeVisible();
    expect(harness.channels).toHaveLength(mode === "online" ? 2 : 4);
    expect(harness.channels.flatMap(sentUserMessages)).toHaveLength(mode === "online" ? 1 : 0);
  } finally { await screen.unmount(); }
});

test("mobile navigation retains the failure badge until the error is uncovered on exit", async () => {
  await page.viewport(390, 844);
  const { screen, channel } = await enterSession(true);
  const trigger = document.querySelector<HTMLButtonElement>(".pwa-session-trigger")!;
  const list = document.querySelector<HTMLDivElement>(".pwa-message-list")!;
  const sheet = () => document.querySelector<HTMLElement>(".pwa-session-sheet");
  const rowDot = () => sheet()?.querySelector(".pwa-chat-session-status .pwa-notice-dot") ?? null;
  const triggerDot = () => trigger.querySelector(".pwa-notice-dot");
  const error = { session_id: SESSION, leaf_id: null, timestamp: 1, group_id: "failure" };
  try {
    await userEvent.click(trigger);
    await expect.poll(() => Boolean(sheet())).toBe(true);
    await expect.poll(() => sheet()?.hasAttribute("data-pwa-moving")).toBe(false);
    channel.emit({ protocol_version: 3, type: "timeline_event", session_id: SESSION, leaf_id: null, event: {
      ...error, kind: "provider_error", event_id: "only-error", event_seq: 1,
    } });
    channel.emit({ protocol_version: 3, type: "timeline_event", session_id: SESSION, leaf_id: null, event: {
      ...error, kind: "run_end", status: "error", event_id: "failure-end", event_seq: 2,
    } });
    harness.failedReply = true;
    const relay = harness.relays[0];
    relay.emit("route", { ...controlTraffic(relay)[0].route, target_owner_id: relay.ownerId, delivery_id: crypto.randomUUID(),
      ct: encodeControlEvent({ type: "completions_changed", control_version: CONTROL_VERSION, revision: 1 }) });
    await expect.poll(() => Boolean(rowDot())).toBe(true);
    expect(harness.readReply).toBe(false);
    expect(triggerDot()).not.toBeNull();
    const scroll = vi.fn();
    list.addEventListener("scroll", scroll);
    await userEvent.keyboard("{Escape}");
    expect(sheet()).not.toBeNull();
    expect(rowDot()).not.toBeNull();
    await expect.poll(sheet).toBeNull();
    await expect.poll(() => ({ focused: document.hasFocus(), activity: controlTraffic().some(({ request }) => request.type === "page_activity" && request.active), error: !!list.querySelector('.provider_error[data-viewport-row="only-error"]'), read: harness.readReply, dot: !!triggerDot() }), { timeout: 3000 }).toEqual({ focused: true, activity: true, error: true, read: true, dot: false });
    expect(harness.readReply).toBe(true);
    expect(scroll).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  } finally { await screen.unmount(); }
});

test.each([1440, 390])("switching A → B → A retains the channel and shows background output without replay at %ipx", async width => {
  await page.viewport(width, 844);
  harness.slots = [{ ...slot, session_name: "First", created_at: 2 }];
  const screen = await renderPwa(<PwaApp />);
  const select = async (title: string) => {
    if (width === 390) (document.querySelector(".pwa-session-trigger") as HTMLButtonElement).click();
    await screen.getByRole("button", { name: title, exact: true }).click();
  };
  try {
    await discoverDevice(true);
    const first = await waitForHello();
    readySession(first, true);
    await screen.getByPlaceholder(LIVE_INPUT).fill("First draft");
    harness.slots.push({ ...slot, slot_id: CURSOR, runtime_instance_id: OTHER_PROJECT, session_id: NEW_SESSION, session_name: "Second", created_at: 1 });
    const state = discovery(true);
    state.endpoints.push({ endpoint_id: CURSOR, runtime_instance_id: OTHER_PROJECT, metadata: { name: "Second" } });
    harness.relays[0].emit("control", state);
    expect(harness.channels).toHaveLength(1);
    await select("Second");
    const second = await waitForHello(1);
    readySession(second, true, NEW_SESSION);
    await screen.getByPlaceholder(LIVE_INPUT).fill("Second draft");
    expect(first.closed).toBe(false);
    for (const hidden of [true, false]) {
      Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
      Object.defineProperty(document, "visibilityState", { configurable: true, value: hidden ? "hidden" : "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    }
    harness.relays[0].emit("control", state);
    for (const channel of [first, second]) expect(channel.frames.filter(frame => frame.type === "session_status_subscribe")).toHaveLength(2);
    for (const [channel, endpointId, sessionId, branch] of [[first, SLOT, SESSION, "parked"], [second, CURSOR, NEW_SESSION, "visible"]] as const) {
      const id = channel.frames.findLast(frame => frame.type === "session_status_subscribe")!.id;
      channel.emit({ protocol_version: 3, type: "session_status", target_channel_id: channel.channelId, session_id: sessionId, leaf_id: null,
        subscription_id: id, in_reply_to: id, status: { model: ALPHA, thinking_level: "high", context: null,
          usage: { input: 13, output: 2, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null }, branch, extensions: [] } });
      const key = makeTimelineScopeId({ deviceId: DEVICE, endpointId, sessionId });
      await expect.poll(() => getPwaDatabase().sessions.get(key)).toMatchObject({ model: ALPHA.name, thinking: "high", lastStatus: { branch, usage: { input: 13 } } });
    }
    sendAssistantRecord(first, SESSION, "Arrived in the background");
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveValue("Second draft");
    await expect.element(screen.getByText("Arrived in the background")).not.toBeInTheDocument();
    if (width === 390) (document.querySelector(".pwa-session-trigger") as HTMLButtonElement).click();
    const source = screen.getByTestId("chat-session-row").nth(0).getByRole("button").first();
    await expect.element(source).not.toHaveAttribute("aria-current", "true");
    await source.click();
    await expect.element(screen.getByText("Arrived in the background")).toBeVisible();
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveValue("First draft");
    expect(harness.channels).toHaveLength(2);
    expect(first.frames.filter(frame => frame.type === "session_hello" || frame.type === "session_sync")).toHaveLength(1);
    expect(second.closed).toBe(false);
    // 只有后台 B 的订阅已过期：原地握手补缺，不影响 A 的通道和草稿。
    const lease = second.frames.findLast(frame => frame.type === "session_status_subscribe")!;
    second.emit({ protocol_version: 3, type: "protocol_error", target_channel_id: second.channelId, in_reply_to: lease.id,
      code: "invalid_channel", message: "Session expired" });
    const hellos = second.frames.filter(frame => frame.type === "session_hello");
    expect(hellos).toHaveLength(2);
    readySession(second, true, NEW_SESSION, hellos[1].id);
    const renewed = second.frames.findLast(frame => frame.type === "session_status_subscribe")!;
    expect(renewed.id).not.toBe(lease.id);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const reject = (id: string) => second.emit({ protocol_version: 3, type: "protocol_error", target_channel_id: second.channelId,
        in_reply_to: id, code: "invalid_channel", message: "Session expired" });
      reject(renewed.id);
      const last = second.frames.findLast(frame => frame.type === "session_hello")!;
      expect(last.id).not.toBe(hellos[1].id);
      reject(hellos[1].id);
      readySession(second, true, NEW_SESSION, hellos[1].id);
      expect(second.closed).toBe(false);
      if (width === 390) reject(last.id);
      else vi.advanceTimersByTime(OPERATION_CONFIRMATION_TIMEOUT_MS);
      expect(second.closed).toBe(true);
    } finally { vi.useRealTimers(); }
    expect(first.closed).toBe(false);
    expect(first.frames.filter(frame => frame.type === "session_hello")).toHaveLength(1);
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveValue("First draft");
  } finally {
    Reflect.deleteProperty(document, "hidden");
    Reflect.deleteProperty(document, "visibilityState");
    await screen.unmount();
  }
});

test("only the verified online row offers rename and its first prompt stays out of the top bar and name field", async () => {
  const { screen, channel } = await enterSession();
  try {
    const firstPrompt = "Review the example. Keep the entire user message in the sidebar label.";
    channel.emit({ protocol_version: 3, type: "timeline_event", session_id: SESSION, leaf_id: null,
      event: { session_id: SESSION, leaf_id: null, event_id: "initial-prompt", event_seq: 1, group_id: "initial-group",
        timestamp: Date.now(), kind: "user", message_id: "initial-prompt", origin: "extension", delivery: "normal", status: "committed",
        blocks: [{ type: "text", text: firstPrompt }] } });
    const unmanaged = "Unmanaged runtime";
    harness.relays[0].emit("control", { type: "endpoint_upserted", device_id: DEVICE, control_runtime_id: CONTROL,
      endpoint: { endpoint_id: crypto.randomUUID(), runtime_instance_id: crypto.randomUUID(), metadata: { name: unmanaged } } });
    const row = (title: string) => screen.getByTestId("chat-session-row").filter({ has: page.getByRole("button", { name: title, exact: true }) });
    await expect.element(row(unmanaged)).toHaveAttribute("data-liveness", "unverified");
    await expect.element(row(unmanaged).getByTestId("chat-session-menu")).not.toBeInTheDocument();
    await expect.element(row(firstPrompt)).toBeVisible();
    const top = document.querySelector(".pwa-title-bar-heading")!;
    expect(top.textContent).toContain("Demo");
    expect(top.textContent).not.toContain(firstPrompt);
    expect(document.querySelector('.pwa-chat-top-menu[aria-label="Stop instance"]')).toBeNull();
    const trigger = row(firstPrompt).getByRole("button", { name: "Session actions", exact: true });
    await trigger.click();
    await expect.element(screen.getByRole("menuitem", { name: "Stop instance", exact: true })).not.toBeInTheDocument();
    await screen.getByRole("menuitem", { name: "Rename session", exact: true }).click();
    const dialog = screen.getByRole("dialog", { name: "Rename session", exact: true });
    await expect.element(dialog.getByRole("textbox", { name: "Session name", exact: true })).toHaveValue("");
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
    expect(harness.channels).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("/name reports usage or the confirmed name without sending a user message", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const input = screen.getByPlaceholder("Message your agent…");
    const send = screen.getByRole("button", { name: "Send message", exact: true });
    const submit = async (draft: string) => { await input.fill(draft); await send.click(); };
    await submit("/name");
    await expect.element(screen.getByText("Use /name <name> to rename this session.", { exact: true })).toBeVisible();
    await expect.element(input).toHaveValue("");
    expect(harness.channels).toHaveLength(1);
    await submit("/name   Project review  ");
    const naming = await waitForHello(1);
    expect(naming.channelId).not.toBe(channel.channelId);
    readySession(naming, true);
    const request = naming.frames.find((frame) => frame.type === "session_name_set")!;
    expect(request).toMatchObject({ session_id: SESSION, session_name: "Project review" });
    await expect.element(input).toHaveValue("/name   Project review  ");
    naming.emit({ protocol_version: 3, type: "action_ok", target_channel_id: naming.channelId, in_reply_to: request.id,
      action: "session_name_set", session_id: SESSION, session_name: "Project review" });
    await expect.element(screen.getByRole("heading", { name: "Project review", exact: true })).toBeVisible();
    await expect.element(screen.getByTestId("chat-session-row").getByRole("button", { name: "Project review", exact: true })).toBeVisible();
    await expect.element(input).toHaveValue("");
    await submit("/name");
    await expect.element(screen.getByText("Session name: Project review", { exact: true })).toBeVisible();
    await expect.element(input).toHaveValue("");
    expect(harness.channels).toHaveLength(2);
    expect(harness.channels.flatMap((peer) => peer.frames).filter((frame) => frame.type === "user_message")).toEqual([]);
    expect(channel.closed).toBe(false);
  } finally { await screen.unmount(); }
});

function resetSession(channel: TestChannel) {
  channel.emit({ protocol_version: 3, type: "reset", target_channel_id: channel.channelId, session_id: SESSION, leaf_id: null, reason: "branch_changed" });
}
const WITHDRAW_MIDDLE = "The middle original question";
const WITHDRAW_METADATA_TEXT = "  The displayed attachment message\n";
const WITHDRAW_LARGE_PARTS = [`  ${"alpha beta note ".repeat(400 * 64)} `, " Second paragraph \n"];
const WITHDRAW_LABEL = "Withdraw and edit";
const WITHDRAWN_ATTACHMENT: AttachmentDescriptor = {
  attachment_id: "existing-withdraw-file", file_name: "original.txt", mime_type: "text/plain", byte_length: 4, sha256: "a".repeat(64),
};

function withdrawRecords(channel: TestChannel, { large = false, metadata = false, invocation = '', skill = false } = {}) {
  const anchor = { session_id: SESSION, leaf_id: null };
  for (const [index, text] of ["First question", invocation || WITHDRAW_MIDDLE, "Latest question"].entries()) {
    const message_id = `withdraw-${index}`;
    const middle = index === 1;
    channel.emit({ ...anchor, protocol_version: 3, type: "timeline_event", event: {
      ...anchor, kind: "user", status: "committed", delivery: "normal",
      ...(middle && (metadata || invocation) ? { origin: "pwa", sender_ref: "self" } : { origin: "extension" }),
      ...(middle && skill ? { skill_ref: true } : {}),
      event_id: message_id, message_id, group_id: `group-${index}`, event_seq: index + 1, timestamp: index,
      blocks: (middle && large ? WITHDRAW_LARGE_PARTS : [text]).map((part) => ({ type: "text", text: part })),
    } });
  }
  if (!metadata) return;
  const identity = { version: 1, client_request_id: "attachment-request", sender_ref: "self" };
  for (const [index, payload] of [
    { custom_type: ATTACHMENT_METADATA_TYPE, data: { ...identity, text: WITHDRAW_METADATA_TEXT, attachments: [WITHDRAWN_ATTACHMENT] } },
    { custom_type: ATTACHMENT_MESSAGE_TYPE, data: { ...identity, message_id: "withdraw-1" } },
  ].entries()) {
    channel.emit({ ...anchor, protocol_version: 3, type: "timeline_event", event: {
      ...anchor, event_id: `withdraw-custom-${index}`, event_seq: 4 + index, timestamp: 3 + index, kind: "custom", payload, truncated: false,
    } });
  }
}

async function withdrawTrigger() {
  const row = () => document.querySelector<HTMLElement>('.pwa-user-row[data-viewport-row="withdraw-1"]');
  const trigger = page.getByRole("button", { name: WITHDRAW_LABEL, exact: true }).nth(1);
  await expect.element(trigger).toBeEnabled();
  expect(trigger.element().closest(".pwa-user-row")).toBe(row());
  return trigger;
}

async function beginWithdraw(screen: Awaited<ReturnType<typeof renderPwa>>, channel: TestChannel, large = false) {
  const requests = () => channel.frames.filter((frame) => frame.type === "session_message_withdraw");
  const count = requests().length;
  const trigger = await withdrawTrigger();
  // 大正文用 DOM 点击避免自动滚动改变历史读取锚点；键盘和可触摸入口由常规正文用例验证。
  if (large) (trigger.element() as HTMLButtonElement).click();
  else {
    await userEvent.hover(trigger.element().closest(".pwa-user-row")!.querySelector("article")!);
    await trigger.click();
  }
  const dialog = screen.getByRole("dialog", { name: "Withdraw this message and edit it?" });
  await dialog.getByRole("button", { name: WITHDRAW_LABEL, exact: true }).click();
  await expect.poll(() => requests().length).toBe(count + 1);
  const request = requests().at(-1)!;
  expect(request).toEqual({ protocol_version: 3, type: "session_message_withdraw", id: request.id,
    channel_id: channel.channelId, session_id: SESSION, leaf_id: null, message_id: "withdraw-1" });
  return { protocol_version: 3, type: "action_ok", action: "session_message_withdraw", in_reply_to: request.id,
    target_channel_id: channel.channelId, session_id: request.session_id, message_id: request.message_id } as const;
}

function userWrites(channel: TestChannel) {
  return channel.frames.filter((frame) => frame.type === "user_message" || frame.type === "attachment_begin");
}

test("a middle message from Pi has a keyboard-accessible withdrawal confirmation; cancelling sends nothing", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    withdrawRecords(channel);
    const trigger = await withdrawTrigger();
    channel.emit({ protocol_version: 3, type: "execution_state", session_id: SESSION, leaf_id: null, group_id: "running-now", background_active: false });
    const rect = trigger.element().getBoundingClientRect();
    expect(rect.width).toBeCloseTo(timelineActionHeight(), 1);
    expect(rect.height).toBeCloseTo(timelineActionHeight(), 1);
    (trigger.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const dialog = screen.getByRole("dialog", { name: "Withdraw this message and edit it?" });
    await expect.element(dialog.getByText(/Later messages will stay on the old branch.*File changes and executed commands will not be undone/)).toBeVisible();
    await expect.element(dialog.getByText(/The current task will stop first/)).toBeVisible();
    expect(dialog.element().closest(".pwa-root")).not.toBeNull();
    expect(dialog.element().closest(".pwa-user-row")).toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
    expect(channel.frames.filter((frame) => frame.type === "session_message_withdraw")).toEqual([]);
  } finally { await screen.unmount(); }
});

test.each(["cancelled", "error"] as const)("withdraw blocks duplicate stop until %s", async (outcome) => {
  const { screen, channel } = await enterSession(true);
  const stop = screen.getByRole("button", { name: "Stop current task", exact: true });
  const stopping = screen.getByRole("button", { name: "Stopping current task", exact: true });
  const cancels = () => channel.frames.filter((frame) => frame.type === "cancel");
  const send = channel.send.bind(channel);
  const sendSpy = vi.spyOn(channel, "send");
  try {
    withdrawRecords(channel);
    channel.emit({ protocol_version: 3, type: "execution_state", session_id: SESSION, leaf_id: null, group_id: "running-now", background_active: false });
    await expect.element(stop).toBeEnabled();
    const stopButton = stop.element() as HTMLButtonElement;
    // 在 React 把按钮渲染为禁用前触发停止，确认同步门禁也不放行。
    sendSpy.mockImplementation((frame) => {
      if (frame.type === "session_message_withdraw") {
        expect(stopButton.disabled).toBe(false);
        stopButton.click();
        expect(cancels()).toHaveLength(0);
      }
      return send(frame);
    });
    const reply = await beginWithdraw(screen, channel);
    await expect.element(stopping).toBeDisabled();
    flushSync(() => channel.emit({ ...reply, phase: "accepted" }));
    await expect.element(stopping).toBeDisabled();
    (stopping.element() as HTMLButtonElement).click();
    expect(cancels()).toHaveLength(0);

    if (outcome === "cancelled") channel.emit({ ...reply, phase: "cancelled" });
    else channel.emit({ protocol_version: 3, type: "action_error", action: reply.action, target_channel_id: channel.channelId,
      in_reply_to: reply.in_reply_to, error: SESSION_WITHDRAW_QUEUE_NOT_EMPTY });
    await expect.element(stop).toBeEnabled();
    await stop.click();
    expect(cancels()).toEqual([expect.objectContaining({ session_id: SESSION, group_id: "running-now" })]);
  } finally {
    sendSpy.mockRestore();
    await screen.unmount();
  }
});

test.each(["same target", "still syncing", "gone", "other session", "other owner"] as const)(
  "withdraw confirmation after a stream reset: %s", async mode => {
    const { screen, channel } = await enterSession(true);
    try {
      withdrawRecords(channel);
      const trigger = await withdrawTrigger();
      await userEvent.hover(trigger.element().closest(".pwa-user-row")!.querySelector("article")!);
      await trigger.click();
      const dialog = screen.getByRole("dialog", { name: "Withdraw this message and edit it?" });
      await expect.element(dialog).toBeVisible();
      channel.emit({ protocol_version: 3, type: "reset", target_channel_id: channel.channelId, session_id: SESSION, leaf_id: null, reason: "conflict" });
      const next = await waitForHello(1);
      const sessionId = mode === "other session" ? NEW_SESSION : SESSION;
      const leaf = "current-leaf";
      const hello = next.frames.find(frame => frame.type === "session_hello")!;
      const base = { protocol_version: 3, target_channel_id: next.channelId, session_id: sessionId, leaf_id: leaf } as const;
      next.emit({ ...base, type: "session_ready", in_reply_to: hello.id, head_seq: 1, tool_details: 1, background_active: false,
        group_id: "running", self_sender_ref: mode === "other owner" ? "other" : "self" });
      await vi.waitFor(() => expect(next.frames.some(frame => frame.type === "session_sync")).toBe(true));
      const sync = next.frames.find(frame => frame.type === "session_sync")!;
      const messageId = mode === "gone" ? "different-message" : "withdraw-1";
      if (mode !== "still syncing") {
        next.emit({ ...base, type: "session_history_chunk", in_reply_to: sync.id, chunk_index: 0, final_chunk: true, eos: true, fragments: [], events: [{
          session_id: sessionId, leaf_id: leaf, event_id: messageId, message_id: messageId, group_id: "group-1", event_seq: 1, timestamp: 1,
          kind: "user", status: "committed", delivery: "normal", origin: "extension", blocks: [{ type: "text", text: WITHDRAW_MIDDLE }],
        }] });
        await expect.poll(() => document.querySelector<HTMLButtonElement>(`[data-viewport-row="${messageId}"] .pwa-message-withdraw`)?.disabled).toBe(false);
      }
      await dialog.getByRole("button", { name: WITHDRAW_LABEL, exact: true }).click();
      await expect.element(dialog).not.toBeInTheDocument();
      expect(channel.frames.some(frame => frame.type === "session_message_withdraw")).toBe(false);
      const sent = next.frames.filter(frame => frame.type === "session_message_withdraw");
      const input = screen.getByPlaceholder("Message your agent…");
      if (mode !== "same target") {
        expect(sent).toHaveLength(0);
        await expect.element(screen.getByText(/No withdrawal request was sent/)).toBeVisible();
        await expect.element(input).toHaveValue("");
        return;
      }
      expect(sent).toMatchObject([{ channel_id: next.channelId, session_id: SESSION, leaf_id: leaf, message_id: messageId }]);
      next.emit({ protocol_version: 3, target_channel_id: next.channelId, type: "action_ok", action: "session_message_withdraw",
        phase: "completed", in_reply_to: sent[0]!.id, session_id: SESSION, message_id: messageId, draft: { attachments_unavailable: false } });
      await expect.element(input).toHaveValue(WITHDRAW_MIDDLE);
    } finally { await screen.unmount(); }
  },
);

test.each([1280, 390])("withdraw hands off focus to the composer across an immediate reset at %ipx", async (width) => {
  await page.viewport(width, 844);
  const { screen, channel } = await enterSession(true);
  try {
    withdrawRecords(channel);
    const input = screen.getByPlaceholder("Message your agent…");
    const reply = await beginWithdraw(screen, channel);
    channel.emit({ ...reply, phase: "completed", draft: { attachments_unavailable: false } });
    resetSession(channel);
    readySession(await waitForHello(1), true);
    await expect.element(input).toHaveValue(WITHDRAW_MIDDLE);
    await expect.element(input).toHaveFocus();
  } finally { await screen.unmount(); }
});

test("withdraw lets the user move focus during the Host operation without stealing it back", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    withdrawRecords(channel);
    const input = screen.getByPlaceholder("Message your agent…");
    const other = screen.getByRole("button", { name: "Collapse sidebar", exact: true });
    const reply = await beginWithdraw(screen, channel);
    channel.emit({ ...reply, phase: "accepted" });
    await expect.element(input).toHaveFocus();
    (other.element() as HTMLButtonElement).focus();
    await expect.element(other).toHaveFocus();
    channel.emit({ ...reply, phase: "completed", draft: { attachments_unavailable: false } });
    resetSession(channel);
    readySession(await waitForHello(1), true);
    await expect.element(input).toHaveValue(WITHDRAW_MIDDLE);
    await expect.element(screen.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
    await expect.element(other).toHaveFocus();
  } finally { await screen.unmount(); }
});

test.each([true, false])('withdraw restores the original skill through branch reset only with Host evidence (%s)', async skill => {
  const { screen, channel } = await enterSession(true);
  try {
    const invocation = '/skill:review 保留正文';
    withdrawRecords(channel, { invocation, skill });
    const reply = await beginWithdraw(screen, channel);
    channel.emit({ ...reply, phase: 'completed', draft: { attachments_unavailable: false } });
    resetSession(channel);
    const next = await waitForHello(1);
    readySession(next, true);
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveValue(invocation);
    await expect.poll(() => document.querySelector('.pwa-draft-reference')?.textContent).toBe(skill ? 'review' : undefined);
    await screen.getByRole('button', { name: 'Send message', exact: true }).click();
    await vi.waitFor(() => expect(sentUserMessages(next)).toEqual([expect.objectContaining({ text: invocation })]));
    expect(!!document.querySelector('.pwa-user-row .pwa-message-command')).toBe(skill);
  } finally { await screen.unmount(); }
});

test.each(["empty", "existing text", "existing attachment", "typed while waiting", "expired scope", "unavailable", "metadata text", "large empty", "large existing attachment"] as const)(
  "withdraw completed → reset restores only an untouched empty draft (%s)", async (mode) => {
    const { screen, channel } = await enterSession(true);
    const large = mode === "large empty" || mode === "large existing attachment";
    const withExistingAttachment = mode === "existing attachment" || mode === "large existing attachment";
    const withRestoredAttachment = mode === "empty" || mode === "large empty" || mode === "metadata text";
    try {
      withdrawRecords(channel, { large, metadata: mode === "metadata text" });
      if (mode === "metadata text") await expect.element(screen.getByText(WITHDRAW_METADATA_TEXT.trim(), { exact: true })).toBeVisible();
      replyAttachmentCapabilities(channel);
      const input = screen.getByPlaceholder("Message your agent…");
      const send = screen.getByRole("button", { name: "Send message", exact: true });
      await expect.element(screen.getByRole("button", { name: "Add attachments", exact: true })).toBeEnabled();
      if (mode === "empty") await input.fill("   ");
      if (mode === "existing text") await input.fill("keep existing text");
      if (withExistingAttachment) addColdFiles([new File(["file"], "keep.txt", { type: "text/plain" })]);
      const reply = await beginWithdraw(screen, channel, large);
      channel.emit({ ...reply, phase: "accepted" });
      await expect.element(screen.getByText("Withdrawing message…", { exact: true })).toBeVisible();
      await expect.element(send).toBeDisabled();
      await expect.element(input).toHaveValue(mode === "existing text" ? "keep existing text" : mode === "empty" ? "   " : "");
      if (mode === "typed while waiting") await input.fill("keep text entered while waiting");
      const draft = { attachments_unavailable: mode === "unavailable",
        ...(mode === "unavailable" ? {} : { attachments: { upload_scope: mode === "expired scope" ? "expired-lease" : "launch-lease", items: [WITHDRAWN_ATTACHMENT] } }) };
      // 先验证不关联的回执，再在一次同步调用里收到完成帧及随后 reset。
      channel.emit({ ...reply, phase: "completed", message_id: "withdraw-2", draft });
      channel.emit({ ...reply, phase: "completed", in_reply_to: "old-request", draft });
      channel.emit({ ...reply, phase: "completed", target_channel_id: "old-channel", draft });
      await expect.element(send).toBeDisabled();
      channel.emit({ ...reply, phase: "completed", draft });
      resetSession(channel);
      const next = await waitForHello(1);
      expect(userWrites(channel)).toEqual([]);
      await expect.element(send).toBeDisabled();
      const retainedPrefix = mode === "empty" || large;
      readySession(next, true, SESSION, undefined, retainedPrefix ? 1 : 0);
      replyAttachmentCapabilities(next);
      if (retainedPrefix) {
        await vi.waitFor(() => expect(next.frames.some((frame) => frame.type === "session_sync")).toBe(true));
        await expect.element(send).toBeDisabled();
        const sync = next.frames.find((frame) => frame.type === "session_sync")!;
        next.emit({ protocol_version: 3, type: "session_history_chunk", session_id: SESSION, leaf_id: null, target_channel_id: next.channelId,
          in_reply_to: sync.id, chunk_index: 0, fragments: [], final_chunk: true, eos: true, events: [{
            session_id: SESSION, leaf_id: null, kind: "user", origin: "extension", status: "committed", delivery: "normal",
            event_id: "withdraw-0", message_id: "withdraw-0", group_id: "group-0", event_seq: 1, timestamp: 0,
            blocks: [{ type: "text", text: "First question" }],
          }] });
        await expect.element(screen.getByRole("article").getByText("First question", { exact: true })).toBeVisible();
      }
      const expected = mode === "existing text" ? "keep existing text" : mode === "typed while waiting" ? "keep text entered while waiting"
        : withExistingAttachment ? "" : large ? WITHDRAW_LARGE_PARTS.join("\n") : mode === "metadata text" ? WITHDRAW_METADATA_TEXT : WITHDRAW_MIDDLE;
      const actual = () => (input.element() as HTMLTextAreaElement).value;
      await expect.poll(() => actual().length).toBe(expected.length);
      expect(actual() === expected).toBe(true);
      await expect.element(send).toBeEnabled();
      await expect.element(screen.getByText("Latest question", { exact: true })).not.toBeInTheDocument();
      const restored = screen.getByRole("button", { name: "Remove original.txt", exact: true });
      if (withRestoredAttachment) await expect.element(restored).toBeVisible();
      else await expect.element(restored).not.toBeInTheDocument();
      if (withExistingAttachment) await expect.element(screen.getByRole("button", { name: "Remove keep.txt", exact: true })).toBeVisible();
      if (mode === "expired scope" || mode === "unavailable") await expect.element(screen.getByText(/The original attachments could not be restored/)).toBeVisible();
      expect(userWrites(next)).toEqual([]);
      if (mode === "empty") {
        await expect.element(input).toHaveFocus();
        await send.click();
        await vi.waitFor(() => expect(userWrites(next)).toMatchObject([{ type: "user_message", text: WITHDRAW_MIDDLE, attachment_ids: [WITHDRAWN_ATTACHMENT.attachment_id] }]));
      }
    } finally { await screen.unmount(); }
  },
);

test("withdraw cancellation and queue errors release the send gate without replacing the draft", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    withdrawRecords(channel);
    const input = screen.getByPlaceholder("Message your agent…");
    const send = screen.getByRole("button", { name: "Send message", exact: true });
    await input.fill("keep my draft");
    const first = await beginWithdraw(screen, channel);
    const error = { protocol_version: 3, type: "action_error", action: first.action, target_channel_id: channel.channelId, in_reply_to: "old-request", error: SESSION_WITHDRAW_QUEUE_NOT_EMPTY } as const;
    channel.emit(error);
    await expect.element(send).toBeDisabled();
    channel.emit({ ...first, phase: "cancelled" });
    await expect.element(screen.getByText(/Withdrawal cancelled/)).toBeVisible();
    await expect.element(send).toBeEnabled();
    const second = await beginWithdraw(screen, channel);
    channel.emit({ ...error, in_reply_to: second.in_reply_to });
    await expect.element(screen.getByText("Handle the queued messages before withdrawing this message.")).toBeVisible();
    await expect.element(send).toBeEnabled();
    await expect.element(input).toHaveValue("keep my draft");
    expect(harness.channels).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("withdrawal timeout only re-handshakes and invalidates the saved context", async () => {
  await page.viewport(1536, 910);
  const { screen, channel } = await enterSession(true);
  try {
    withdrawRecords(channel);
    const usage = { input: 237, output: 31, cache_read: 0, cache_write: 0, cost: 0.123,
      cache_hit_rate_session: null, cache_hit_rate_latest: null };
    const context = { tokens: 380, window: 1000, level: "normal", auto_compact: true } as const;
    const subscription = channel.frames.find(frame => frame.type === "session_status_subscribe")!;
    channel.emit({ protocol_version: 3, type: "session_status", target_channel_id: channel.channelId, session_id: SESSION, leaf_id: null,
      subscription_id: subscription.id, in_reply_to: subscription.id, status: { context, usage, branch: "previous-branch", extensions: [] } });
    const key = makeTimelineScopeId({ deviceId: DEVICE, endpointId: SLOT, sessionId: SESSION });
    const record = () => getPwaDatabase().sessions.get(key).then(record => record?.lastStatus);
    await expect.poll(record).toMatchObject({ context, usage, branch: "previous-branch" });
    const previous = (await record())!;
    const card = screen.getByRole("complementary", { name: "Session status", exact: true });
    const usageToggle = card.getByRole("button", { name: /^Usage/ });
    const contextValue = card.getByText("38.0%", { exact: true });
    await expect.element(contextValue).toBeVisible();
    if (usageToggle.element().getAttribute("aria-expanded") === "false") await usageToggle.click();
    await expect.element(card.getByText(String(usage.input), { exact: true })).toBeVisible();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const reply = await beginWithdraw(screen, channel);
      channel.emit({ ...reply, phase: "accepted" });
      await expect.element(screen.getByText("Withdrawing message…", { exact: true })).toBeVisible();
      flushSync(() => vi.advanceTimersByTime(OPERATION_CONFIRMATION_TIMEOUT_MS));
    } finally { vi.useRealTimers(); }

    const next = await waitForHello(1);
    expect(channel.closed).toBe(true);
    expect(next.frames.map(frame => frame.type)).toEqual(["session_hello"]);
    await expect.poll(record).toEqual({ ...previous, context: null });
    const expectRetainedStatus = async () => {
      await expect.element(contextValue).not.toBeInTheDocument();
      await expect.element(card.getByText(String(usage.input), { exact: true })).toBeVisible();
      await expect.element(card.getByText("previous-branch", { exact: true })).toBeVisible();
      await expect.poll(() => card.element().querySelector("time")?.dateTime).toBe(new Date(previous.updatedAt).toISOString());
    };
    await expectRetainedStatus();
    readySession(next, true);
    await expectRetainedStatus();
    harness.relays[0].emit("control", { type: "device_offline", device_id: DEVICE, control_runtime_id: CONTROL });
    await expect.poll(() => next.closed).toBe(true);
    await expectRetainedStatus();
    expect(harness.channels.flatMap(peer => peer.frames).filter(frame => frame.type === "session_message_withdraw")).toHaveLength(1);
    expect(harness.channels.flatMap(userWrites)).toEqual([]);
    expect(controlTraffic().some(({ request }) => request.type === "resume_slot" || request.type === "start_slot")).toBe(false);
  } finally { await screen.unmount(); }
});

test.each([false, true])("withdraw branch reset and old replies cannot rewrite noninitiator or unconfirmed drafts (initiator=%s)", async (initiator) => {
  const { screen, channel } = await enterSession(true);
  try {
    withdrawRecords(channel);
    const input = screen.getByPlaceholder("Message your agent…");
    const draft = initiator ? "" : "another tab's draft";
    const other = screen.getByRole("button", { name: "Collapse sidebar", exact: true });
    await input.fill(draft);
    const reply = initiator ? await beginWithdraw(screen, channel) : null;
    if (!initiator) (other.element() as HTMLButtonElement).focus();
    resetSession(channel);
    const next = await waitForHello(1);
    readySession(next, true);
    await expect.element(input).toHaveValue(draft);
    if (reply) {
      const late = { ...reply, phase: "completed", draft: { attachments_unavailable: false } } as const;
      channel.emit(late);
      next.emit({ ...late, target_channel_id: next.channelId });
      await expect.element(screen.getByText(/Withdrawal not confirmed/)).toBeVisible();
      await expect.element(input).toHaveValue(draft);
      await input.fill("new text on the actual branch");
    }
    await expect.element(screen.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
    if (!initiator) await expect.element(other).toHaveFocus();
    expect(next.frames.some((frame) => frame.type === "session_message_withdraw")).toBe(false);
    expect(userWrites(next)).toEqual([]);
  } finally { await screen.unmount(); }
});

function retrySubscriptions(channel: TestChannel) {
  return channel.frames.filter((frame) => frame.type === "retry_subscribe");
}
function retryCancellations(channel: TestChannel) {
  return channel.frames.filter((frame) => frame.type === "retry_cancel");
}
type RetryState = Extract<ServerFrame, { type: "retry_state" }>;
type WaitingRetry = Extract<RetryState, { status: "waiting" }>;
function retryWaiting(channel: TestChannel, overrides: Partial<WaitingRetry> = {}) {
  channel.emit({ protocol_version: 3, type: "retry_state", target_channel_id: channel.channelId, session_id: SESSION, subscription_id: retrySubscriptions(channel)[0].id,
    revision: 0, status: "waiting", retry_id: "retry-one", attempt: 1, max_attempts: 3, remaining_ms: 60_000, can_cancel: true, ...overrides });
}
function retryResult(channel: TestChannel, result: Extract<ServerFrame, { type: "retry_cancel_result" }>["result"], overrides: Partial<Extract<ServerFrame, { type: "retry_cancel_result" }>> = {}) {
  const request = retryCancellations(channel).at(-1)!;
  channel.emit({ protocol_version: 3, type: "retry_cancel_result", target_channel_id: channel.channelId, session_id: request.session_id,
    subscription_id: request.subscription_id, in_reply_to: request.id, retry_id: request.retry_id, result, ...overrides });
}
function replyCommands(channel: TestChannel, requestId: string, name: string, target = channel.channelId) {
  channel.emit({ protocol_version: 3, type: "commands_list", target_channel_id: target, in_reply_to: requestId, commands: [{ name, source: "skill" }], truncated: false });
}
function replyCompact(channel: TestChannel, requestId: string, phase: "accepted" | "completed" | "cancelled") {
  channel.emit({ protocol_version: 3, type: "action_ok", target_channel_id: channel.channelId, in_reply_to: requestId, action: "session_compact", phase });
}

function reloadRequests(channel: TestChannel) {
  return channel.frames.filter((frame) => frame.type === "session_reload");
}
function replyReload(channel: TestChannel, requestId: string, phase: "accepted" | "completed", sessionId = SESSION) {
  channel.emit({ protocol_version: 3, type: "action_ok", target_channel_id: channel.channelId, in_reply_to: requestId, action: "session_reload", phase, session_id: sessionId });
}
function modelLists(channel: TestChannel) {
  return channel.frames.filter((frame) => frame.type === "list_models");
}
type ModelsReply = Extract<ServerFrame, { type: "models_list" }>;
type ListedModel = ModelsReply["models"][number];
const LISTED_ALPHA: ListedModel = { ...ALPHA, available_thinking_levels: ALPHA_LAUNCH.available_thinking_levels };
const LISTED_BETA: ListedModel = { ...BETA, available_thinking_levels: ["off"] };
const BETA_REASONING: WireModel = { ...BETA, reasoning: true };
const BETA_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high"];
const LISTED_BETA_REASONING: ListedModel = { ...BETA_REASONING, available_thinking_levels: BETA_LEVELS };
const LISTED_GAMMA: ListedModel = { ...GAMMA, available_thinking_levels: ["off", "low", "xhigh"] };
const MANAGED_ALPHA_LISTED: ListedModel = { ...MANAGED_ALPHA_WIRE, available_thinking_levels: MANAGED_ALPHA.available_thinking_levels };
function modelRequestScope(channel: TestChannel, sessionId = SESSION) {
  return { session_id: sessionId, channel_id: channel.channelId, leaf_id: null };
}
async function firstModelsRequest(channel: TestChannel, sessionId = SESSION) {
  await vi.waitFor(() => expect(modelLists(channel)).toMatchObject([modelRequestScope(channel, sessionId)]));
  expect(channel.frames.filter(frame => frame.type === "ping")).toHaveLength(0);
  return modelLists(channel)[0];
}
function replyModels(channel: TestChannel, requestId: string, current: WireModel, thinking: ThinkingLevel, levels: ThinkingLevel[],
  overrides: Partial<Pick<ModelsReply, "target_channel_id" | "models" | "truncated" | "provider_binding">> = {}) {
  channel.emit({ protocol_version: 3, type: "models_list", target_channel_id: channel.channelId, in_reply_to: requestId, models: [LISTED_ALPHA, LISTED_BETA],
    current, truncated: false, thinking_level: thinking, available_thinking_levels: levels, ...overrides });
}
function replyModelSet(channel: TestChannel, requestId: string, model: WireModel, thinking: ThinkingLevel, levels: ThinkingLevel[]) {
  channel.emit({ protocol_version: 3, type: "action_ok", target_channel_id: channel.channelId, in_reply_to: requestId, action: "model_set",
    model, thinking_level: thinking, available_thinking_levels: levels });
}
function replyThinkingSet(channel: TestChannel, requestId: string, thinking: ThinkingLevel) {
  channel.emit({ protocol_version: 3, type: "action_ok", target_channel_id: channel.channelId, in_reply_to: requestId, action: "thinking_set", thinking_level: thinking });
}
function modelSettings(screen: Awaited<ReturnType<typeof renderPwa>>) {
  return screen.getByRole("button", { name: /^Model and thinking settings, current/ });
}
function modelPanel(screen: Awaited<ReturnType<typeof renderPwa>>) {
  return screen.getByRole("region", { name: "Model and thinking", exact: true });
}
function thinkingSlider(screen: Awaited<ReturnType<typeof renderPwa>>) {
  return modelPanel(screen).getByRole("slider", { name: "Thinking level", exact: true });
}
async function showThinking(screen: Awaited<ReturnType<typeof renderPwa>>) {
  const chip = modelSettings(screen);
  if (chip.element().getAttribute("aria-expanded") !== "true") await chip.click();
  await expect.element(modelPanel(screen)).toBeVisible();
}
async function expectModelChip(screen: Awaited<ReturnType<typeof renderPwa>>, name: string, thinking: ThinkingLevel | null) {
  const chip = modelSettings(screen);
  await expect.element(chip).toHaveAccessibleName(`Model and thinking settings, current ${name}${thinking === null ? "" : `, thinking level ${thinking}`}`);
  expect(chip.element().textContent).toBe(name);
}
async function expectLaunchPreset(screen: Awaited<ReturnType<typeof renderPwa>>, model: WireModel, thinking: ThinkingLevel) {
  await expectModelChip(screen, model.name, thinking);
}
async function showLaunchModels(screen: Awaited<ReturnType<typeof renderPwa>>) {
  await showThinking(screen);
  await modelPanel(screen).getByRole("button", { name: /^Change model · / }).click();
}
function modelChoice(screen: Awaited<ReturnType<typeof renderPwa>>, model: WireModel, source = `${model.provider} · ${model.id}`) {
  const label = `${model.name} ${source}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return modelPanel(screen).getByRole("group", { name: "Change model", exact: true })
    .getByRole("button", { name: new RegExp(`^${label}(?: Current model)?$`) });
}
async function stepThinking(screen: Awaited<ReturnType<typeof renderPwa>>, key: "ArrowLeft" | "ArrowRight" | "Home") {
  const slider = thinkingSlider(screen);
  await expect.element(slider).toBeEnabled();
  slider.element().focus();
  await userEvent.keyboard(`{${key}}`);
}
async function chooseHighThinking(screen: Awaited<ReturnType<typeof renderPwa>>) {
  await showThinking(screen);
  await stepThinking(screen, "ArrowRight");
}

test.each([false, true])("one or zero thinking choices still allow model changes (truncated=%s)", async truncated => {
  const { screen, channel } = await enterSession(true);
  try {
    const initial = await firstModelsRequest(channel);
    await showThinking(screen);
    await expect.element(thinkingSlider(screen)).not.toBeInTheDocument();
    const levels: ThinkingLevel[] = truncated ? [] : ["medium"];
    replyModels(channel, initial.id, ALPHA, "medium", levels, { truncated, models: [{ ...ALPHA, available_thinking_levels: levels }, LISTED_BETA] });
    await expectModelChip(screen, "Alpha", "medium");
    await expect.element(thinkingSlider(screen)).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(modelSettings(screen)).toHaveFocus();
    await showLaunchModels(screen);
    const count = modelPanel(screen).getByRole("group", { name: "Change model", exact: true }).getByText("2", { exact: true });
    if (truncated) await expect.element(count).not.toBeInTheDocument();
    else await expect.element(count).toBeVisible();
    const beforeSwitch = modelLists(channel).length;
    await modelChoice(screen, BETA).click();
    await vi.waitFor(() => expect(launchWrites(channel)).toMatchObject([{ ...modelRequestScope(channel), type: "model_set", provider: BETA.provider, model_id: BETA.id }]));
    replyModelSet(channel, launchWrites(channel)[0].id, BETA, "off", ["off"]);
    await expectModelChip(screen, "Beta", "off");
    await expect.element(modelPanel(screen)).toBeVisible();
    await expect.element(thinkingSlider(screen)).not.toBeInTheDocument();
    expect(modelLists(channel)).toHaveLength(beforeSwitch);
    expect(channel.frames.some(frame => frame.type === "ping")).toBe(false);
    expect(document.querySelector(".pwa-status-error")).toBeNull();
  } finally { await screen.unmount(); }
});

test("the first correlated model list enables ordered choices and model writes display actual results", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const initial = await firstModelsRequest(channel);
    await showThinking(screen);
    flushSync(() => {
      replyModels(channel, initial.id, BETA, "off", ["off", "high"], { target_channel_id: "wrong-channel" });
      replyModels(channel, "wrong-request", BETA, "off", ["off", "high"]);
    });
    expect(modelLists(channel)).toEqual([initial]);
    await expect.element(thinkingSlider(screen)).not.toBeInTheDocument();
    expect(modelPanel(screen).element().textContent).not.toContain(BETA.name);
    const levels: ThinkingLevel[] = ["xhigh", "off", "medium"];
    replyModels(channel, initial.id, ALPHA, "medium", levels, { models: [{ ...ALPHA, available_thinking_levels: levels }, LISTED_BETA_REASONING] });
    const slider = thinkingSlider(screen);
    await expect.element(slider).toHaveAttribute("aria-valuetext", "medium");
    await expect.element(slider).toHaveAttribute("type", "range");
    await expect.element(slider).toHaveAttribute("max", "2");
    expect([...modelPanel(screen).element().querySelectorAll(".pwa-composer-effort-ticks > span")].map((tick) => tick.textContent)).toEqual(["XHigh", "Off", "Medium"]);
    const thinking = { ...modelRequestScope(channel), type: "thinking_set", provider: ALPHA.provider, model_id: ALPHA.id, level: "xhigh" };
    await stepThinking(screen, "Home");
    await vi.waitFor(() => expect(launchWrites(channel)).toMatchObject([thinking]));
    replyThinkingSet(channel, launchWrites(channel)[0].id, "off");
    await expect.element(slider).toHaveAttribute("aria-valuetext", "off");
    await expectModelChip(screen, "Alpha", "off");
    await showLaunchModels(screen);
    await expect.element(modelChoice(screen, ALPHA)).toHaveAttribute("aria-pressed", "true");
    await modelChoice(screen, BETA_REASONING).click();
    await vi.waitFor(() => expect(launchWrites(channel)).toMatchObject([thinking,
      { ...modelRequestScope(channel), type: "model_set", provider: BETA_REASONING.provider, model_id: BETA_REASONING.id }]));
    await expect.element(modelSettings(screen)).toHaveAttribute("aria-busy", "true");
    await expect.element(modelPanel(screen).getByRole("button", { name: `Change model · ${BETA_REASONING.name}`, exact: true })).toBeVisible();
    await expect.element(slider).toHaveAttribute("aria-valuetext", "off");
    replyModelSet(channel, launchWrites(channel)[1].id, BETA_REASONING, "off", []);
    flushSync(() => replyModels(channel, initial.id, ALPHA, "medium", ["medium", "high"]));
    await expectModelChip(screen, "Beta", "off");
    await expect.element(modelSettings(screen)).not.toHaveAttribute("aria-busy");
    await expect.element(modelPanel(screen)).toBeVisible();
    await expect.element(slider).not.toBeInTheDocument();
    expect(modelLists(channel)).toEqual([initial]);
    expect(launchWrites(channel)).toHaveLength(2);
    expect(channel.frames.some(frame => frame.type === "ping")).toBe(false);
  } finally { await screen.unmount(); }
});

test("a replacement ignores the old model write and accepts only its own first model list", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const initial = await firstModelsRequest(channel);
    await showLaunchModels(screen);
    replyModels(channel, initial.id, ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels);
    await modelChoice(screen, BETA).click();
    await vi.waitFor(() => expect(launchWrites(channel)).toMatchObject([{ ...modelRequestScope(channel), type: "model_set", provider: BETA.provider, model_id: BETA.id }]));
    const [write] = launchWrites(channel);
    await expect.element(modelSettings(screen)).toHaveAttribute("aria-busy", "true");
    expect(modelLists(channel)).toEqual([initial]);
    replaceSession(channel);
    const replacement = await waitForHello(1);
    readySession(replacement, true, NEW_SESSION);
    const query = await firstModelsRequest(replacement, NEW_SESSION);
    await showThinking(screen);
    flushSync(() => {
      replyModelSet(channel, write.id, BETA, "off", ["off"]);
      replyModelSet(replacement, write.id, BETA, "off", ["off"]);
      replyModels(channel, query.id, BETA, "off", ["off", "high"], { target_channel_id: replacement.channelId });
      replyModels(replacement, initial.id, BETA, "off", ["off", "high"]);
    });
    await expect.element(thinkingSlider(screen)).not.toBeInTheDocument();
    expect(modelPanel(screen).element().textContent).not.toContain(BETA.name);
    replyModels(replacement, query.id, ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels);
    await expectModelChip(screen, "Alpha", "medium");
    await expect.element(thinkingSlider(screen)).toHaveAttribute("aria-valuetext", "medium");
    expect(modelLists(replacement)).toEqual([query]);
    expect(launchWrites(replacement)).toEqual([]);
  } finally { await screen.unmount(); }
});

test("selecting Beta and High accepts M1 immediately and sends it once without replacing M2", async () => {
  await page.viewport(1600, 900);
  const { screen, channel } = await enterSession(true);
  const input = screen.getByPlaceholder(LIVE_INPUT);
  const send = screen.getByRole("button", { name: "Send message", exact: true });
  const card = screen.getByRole("complementary", { name: "Session status", exact: true });
  const first = "M1 waits for the model and thinking level";
  const next = "M2 stays in the input";
  const bubble = screen.getByText(first, { exact: true });
  try {
    const initial = await firstModelsRequest(channel);
    await showLaunchModels(screen);
    replyModels(channel, initial.id, ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels, { models: [LISTED_ALPHA, LISTED_BETA_REASONING] });
    await modelChoice(screen, BETA_REASONING).click();
    await expect.element(thinkingSlider(screen)).toHaveAttribute("aria-valuetext", "medium");
    await stepThinking(screen, "ArrowRight");
    await expect.element(thinkingSlider(screen)).toHaveAttribute("aria-valuetext", "high");
    await expect.element(card.getByText(ALPHA.name, { exact: true })).toBeVisible();
    await expect.element(card.getByText("medium", { exact: true })).toBeVisible();
    const target = { ...modelRequestScope(channel), provider: BETA_REASONING.provider, model_id: BETA_REASONING.id };
    const modelWrite = { ...target, type: "model_set" };
    const thinkingWrite = { ...target, type: "thinking_set", level: "high" };
    expect(launchWrites(channel)).toMatchObject([modelWrite]);
    const [write] = launchWrites(channel);
    await input.fill(first);
    await send.click();
    await expect.element(input).not.toHaveAttribute("readonly");
    await expect.element(input).toHaveValue("");
    await expect.element(bubble).toBeVisible();
    const displayed = bubble.element().closest(".pwa-message.user");
    expect(displayed).not.toBeNull();
    await input.fill(next);
    await expect.element(send).toBeDisabled();
    expect(sentUserMessages(channel)).toEqual([]);
    replyModelSet(channel, write.id, BETA_REASONING, "medium", BETA_LEVELS);
    await vi.waitFor(() => expect(launchWrites(channel)).toMatchObject([modelWrite, thinkingWrite]));
    await expect.element(card.getByText(BETA_REASONING.name, { exact: true })).toBeVisible();
    await expect.element(card.getByText("medium", { exact: true })).toBeVisible();
    await expect.element(input).toHaveValue(next);
    expect(sentUserMessages(channel)).toEqual([]);
    replyThinkingSet(channel, launchWrites(channel)[1].id, "high");
    await vi.waitFor(() => expect(sentUserMessages(channel)).toMatchObject([{ ...modelRequestScope(channel), text: first }]));
    await expectModelChip(screen, BETA_REASONING.name, "high");
    await expect.element(card.getByText("high", { exact: true })).toBeVisible();
    await expect.element(input).toHaveValue(next);
    expect(bubble.element().closest(".pwa-message.user")).toBe(displayed);
    const [sent] = sentUserMessages(channel);
    expect(sent.client_request_id).toBeTruthy();
    expect(sent).not.toHaveProperty("model_id");
    expect(sent).not.toHaveProperty("provider");
    expect(launchWrites(channel)).toMatchObject([modelWrite, thinkingWrite]);
    expect(modelLists(channel)).toEqual([initial]);
  } finally { await screen.unmount(); }
});

test("a newer model choice drops Beta's High and reuses the catalog after Beta settles", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const initial = await firstModelsRequest(channel);
    await showLaunchModels(screen);
    replyModels(channel, initial.id, ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels, { models: [LISTED_ALPHA, LISTED_BETA_REASONING, LISTED_GAMMA] });
    await modelChoice(screen, BETA_REASONING).click();
    await stepThinking(screen, "ArrowRight");
    await expect.element(thinkingSlider(screen)).toHaveAttribute("aria-valuetext", "high");
    await showLaunchModels(screen);
    await expect.element(modelChoice(screen, ALPHA)).toHaveAttribute("aria-pressed", "true");
    await expect.element(modelChoice(screen, BETA_REASONING)).toHaveAttribute("aria-pressed", "false");
    await modelChoice(screen, GAMMA).click();
    await expect.element(thinkingSlider(screen)).toHaveAttribute("aria-valuetext", "xhigh");
    const beta = { ...modelRequestScope(channel), type: "model_set", provider: BETA_REASONING.provider, model_id: BETA_REASONING.id };
    const gamma = { ...modelRequestScope(channel), type: "model_set", provider: GAMMA.provider, model_id: GAMMA.id };
    expect(launchWrites(channel)).toMatchObject([beta]);
    replyModelSet(channel, launchWrites(channel)[0].id, BETA_REASONING, "low", BETA_LEVELS);
    await vi.waitFor(() => expect(launchWrites(channel)).toMatchObject([beta, gamma]));
    await expect.element(modelPanel(screen).getByRole("button", { name: `Change model · ${GAMMA.name}`, exact: true })).toBeVisible();
    await expect.element(thinkingSlider(screen)).toHaveAttribute("aria-valuetext", "low");
    replyModelSet(channel, launchWrites(channel)[1].id, GAMMA, "off", LISTED_GAMMA.available_thinking_levels);
    await expectModelChip(screen, GAMMA.name, "off");
    await expect.element(thinkingSlider(screen)).toHaveAttribute("aria-valuetext", "off");
    expect(launchWrites(channel)).toMatchObject([beta, gamma]);
    expect(modelLists(channel)).toEqual([initial]);
    expect(sentUserMessages(channel)).toEqual([]);
  } finally { await screen.unmount(); }
});

test.each(["model_set", "thinking_set"] as const)("a failed %s reads back the other provider's current model and sends once without another write", async action => {
  const { screen, channel } = await enterSession(true);
  const input = screen.getByPlaceholder(LIVE_INPUT);
  const text = "Send with the model the Host confirms";
  // 读回模型与 Beta 同 ID、不同 provider，且不在截断的目录中。
  const actual: WireModel = { ...BETA_REASONING, provider: "other-provider", name: "Delta" };
  const models = [LISTED_ALPHA, LISTED_BETA_REASONING];
  try {
    const initial = await firstModelsRequest(channel);
    await showLaunchModels(screen);
    replyModels(channel, initial.id, ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels, { models });
    await modelChoice(screen, BETA_REASONING).click();
    await stepThinking(screen, "ArrowRight");
    await expect.element(thinkingSlider(screen)).toHaveAttribute("aria-valuetext", "high");
    const target = { ...modelRequestScope(channel), provider: BETA_REASONING.provider, model_id: BETA_REASONING.id };
    const change = { ...target, type: "model_set" };
    const thinking = { ...target, type: "thinking_set", level: "high" };
    expect(launchWrites(channel)).toMatchObject([change]);
    await input.fill(text);
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.element(input).toHaveValue("");
    await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    expect(sentUserMessages(channel)).toEqual([]);
    if (action === "thinking_set") {
      replyModelSet(channel, launchWrites(channel)[0].id, BETA_REASONING, "medium", BETA_LEVELS);
      await vi.waitFor(() => expect(launchWrites(channel)).toMatchObject([change, thinking]));
    }
    const failed = launchWrites(channel).at(-1)!;
    if (action === "model_set") channel.emit({ protocol_version: 3, type: "action_error", target_channel_id: channel.channelId, in_reply_to: failed.id, action, error: "Model selection rejected" });
    else channel.emit({ protocol_version: 3, type: "protocol_error", target_channel_id: channel.channelId, in_reply_to: failed.id, code: "invalid_message", message: "Model changed" });
    await vi.waitFor(() => expect(modelLists(channel)).toMatchObject([initial, modelRequestScope(channel)]));
    const readback = modelLists(channel)[1];
    expect(readback.id).not.toBe(initial.id);
    const subscription = channel.frames.find(frame => frame.type === "session_status_subscribe")!;
    flushSync(() => {
      channel.emit({ protocol_version: 3, type: "session_status", target_channel_id: channel.channelId, session_id: SESSION, leaf_id: null,
        subscription_id: subscription.id, in_reply_to: subscription.id,
        status: { model: actual, thinking_level: "low", branch: null, context: null, extensions: [], usage: { input: 0, output: 0, cache_read: 0, cache_write: 0,
          cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null } } });
      replyModels(channel, initial.id, actual, "low", ["off", "low"], { models, truncated: true });
    });
    await expect.element(modelSettings(screen)).not.toHaveAccessibleName(/current Delta/);
    expect(sentUserMessages(channel)).toEqual([]);
    replyModels(channel, readback.id, actual, "low", ["off", "low"], { models, truncated: true });
    await vi.waitFor(() => expect(sentUserMessages(channel)).toMatchObject([{ ...modelRequestScope(channel), text }]));
    await expectModelChip(screen, actual.name, "low");
    await expect.element(modelSettings(screen)).not.toHaveAttribute("aria-busy");
    flushSync(() => {
      replyModelSet(channel, launchWrites(channel)[0].id, BETA_REASONING, "medium", BETA_LEVELS);
      if (action === "thinking_set") replyThinkingSet(channel, failed.id, "high");
      replyModels(channel, readback.id, ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels);
    });
    await expectModelChip(screen, actual.name, "low");
    await expect.element(input).toHaveValue("");
    expect(launchWrites(channel)).toMatchObject(action === "model_set" ? [change] : [change, thinking]);
    expect(modelLists(channel)).toEqual([initial, readback]);
    expect(sentUserMessages(channel)).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test.each(['retry', 'refresh', 'attachment', 'two failures'] as const)('unverified configuration keeps M1 in the same bubble through %s without taking M2', async mode => {
  await page.viewport(390, 844);
  const { screen, channel } = await enterSession(true);
  const input = screen.getByPlaceholder(LIVE_INPUT);
  const send = screen.getByRole("button", { name: "Send message", exact: true });
  const first = "M1 needs a verified configuration";
  const next = "M2 stays editable";
  try {
    if (mode === 'attachment') {
      replyAttachmentCapabilities(channel);
      await selectAttachmentBatch(screen, ['first.txt']);
    }
    const initial = await firstModelsRequest(channel);
    await showLaunchModels(screen);
    replyModels(channel, initial.id, ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels, { models: [LISTED_ALPHA, LISTED_BETA_REASONING] });
    await modelChoice(screen, BETA_REASONING).click();
    await input.fill(first);
    await send.click();
    await expect.element(input).toHaveValue("");
    const original = screen.getByText(first, { exact: true }).element().closest('article');
    expect(original).not.toBeNull();
    await input.fill(next);
    channel.emit({ protocol_version: 3, type: "action_error", target_channel_id: channel.channelId, in_reply_to: launchWrites(channel)[0].id,
      action: "model_set", error: "Model selection rejected" });
    await vi.waitFor(() => expect(modelLists(channel)).toHaveLength(2));
    const read = modelLists(channel)[1];
    channel.emit({ protocol_version: 3, type: "protocol_error", target_channel_id: channel.channelId, in_reply_to: read.id,
      code: "internal_error", message: "Configuration unavailable" });
    const retry = screen.getByRole('button', { name: 'Retry send', exact: true });
    await expect.element(retry).toBeVisible();
    expect(retry.element().closest('.pwa-user-row')).toBe(original!.closest('.pwa-user-row'));
    await expect.element(screen.getByRole('region', { name: 'Not submitted' })).not.toBeInTheDocument();
    await expect.element(input).toHaveValue(next);
    await expect.element(send).toBeDisabled();
    if (mode === 'attachment') {
      expect(original!.textContent).toContain('first.txt');
      await selectAttachmentBatch(screen, ['second.txt']);
      await expect.element(retry).not.toBeInTheDocument();
      await screen.getByRole('button', { name: 'Remove second.txt', exact: true }).click();
    }
    if (mode === 'refresh' || mode === 'two failures') await modelSettings(screen).click();
    else await retry.click();
    await vi.waitFor(() => expect(modelLists(channel)).toHaveLength(3));
    expect(sentUserMessages(channel)).toHaveLength(0);
    expect(channel.frames.some(f => 'upload_id' in f)).toBe(false);
    replyModels(channel, modelLists(channel)[2].id, ALPHA, 'medium', ALPHA_LAUNCH.available_thinking_levels,
      { models: [LISTED_ALPHA, LISTED_BETA_REASONING] });
    if (mode === 'two failures') {
      await showLaunchModels(screen);
      await modelChoice(screen, BETA_REASONING).click();
      await send.click();
      await expect.element(input).toHaveValue('');
      channel.emit({ protocol_version: 3, type: 'action_error', target_channel_id: channel.channelId,
        in_reply_to: launchWrites(channel)[1].id, action: 'model_set', error: 'Model selection rejected' });
      const failRead = async (count: number) => {
        await vi.waitFor(() => expect(modelLists(channel)).toHaveLength(count));
        channel.emit({ protocol_version: 3, type: 'protocol_error', target_channel_id: channel.channelId,
          in_reply_to: modelLists(channel)[count - 1].id, code: 'internal_error', message: 'Configuration unavailable' });
        await vi.waitFor(() => expect(retry.elements()).toHaveLength(2));
      };
      const checkOrder = () => expect(original!.compareDocumentPosition(screen.getByText(next, { exact: true }).element())
        & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await failRead(4);
      checkOrder();
      await retry.nth(0).click();
      await vi.waitFor(() => expect(modelLists(channel)).toHaveLength(5));
      checkOrder();
      await failRead(5);
      checkOrder();
      expect(sentUserMessages(channel)).toHaveLength(0);
      return;
    }
    if (mode === 'attachment') {
      const uploads = uploadReplies(channel);
      await uploads.until(() => expect(sentUserMessages(channel)).toHaveLength(1));
      expect([...uploads.completed.values()].map(file => file.file_name)).toEqual(['first.txt']);
    }
    await expect.element(send).toBeEnabled();
    if (mode === 'refresh') {
      expect(sentUserMessages(channel)).toHaveLength(0);
      await modelSettings(screen).click();
      await retry.click();
    }
    await vi.waitFor(() => expect(sentUserMessages(channel)).toEqual([expect.objectContaining({ text: first })]));
    await expect.element(retry).not.toBeInTheDocument();
    expect(screen.getByText(first, { exact: true }).element().closest('article')).toBe(original);
    await expect.element(input).toHaveValue(next);
    expect(launchWrites(channel)).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("matches command discovery to the ready session and ignores stale requests after reset", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const query = channel.frames.find((frame) => frame.type === "list_commands")!;
    expect(query).toMatchObject({ channel_id: channel.channelId, session_id: SESSION, leaf_id: null });
    const trigger = screen.getByRole("button", { name: "Pi commands", exact: true });
    const item = (name: string) => screen.getByRole("button", { name, exact: true });
    replyCommands(channel, "unrelated-request", "skill:unrelated");
    replyCommands(channel, query.id, "skill:wrong-channel", "wrong-channel");
    await trigger.click();
    await expect.element(item("/new New session")).not.toBeInTheDocument();
    await expect.element(item("/skill:unrelated")).not.toBeInTheDocument();
    await expect.element(item("/skill:wrong-channel")).not.toBeInTheDocument();

    const leaf = "user-leaf";
    channel.emit({ protocol_version: 3, type: "timeline_event", session_id: SESSION, leaf_id: leaf, event: {
      kind: "user", event_id: "user-event", event_seq: 1, message_id: "user-event", group_id: "group", session_id: SESSION, leaf_id: leaf, timestamp: 2,
      blocks: [{ type: "text", text: "A new live event" }], origin: "extension", delivery: "normal", status: "committed",
    } });
    await expect.element(screen.getByRole("article").getByText("A new live event", { exact: true })).toBeVisible();
    expect(channel.frames.filter((frame) => frame.type === "list_commands")).toHaveLength(1);
    replyCommands(channel, query.id, "skill:before-reset");
    await expect.element(item("/skill:before-reset")).toBeVisible();

    resetSession(channel);
    await vi.waitFor(() => expect(harness.channels).toHaveLength(2));
    const replacement = harness.channels[1];
    readySession(replacement, true);
    const newQuery = replacement.frames.find((frame) => frame.type === "list_commands")!;
    expect(newQuery.id).not.toBe(query.id);
    replyCommands(channel, newQuery.id, "skill:old-channel");
    replyCommands(replacement, query.id, "skill:late");
    await expect.element(trigger).toBeEnabled();
    if (trigger.element().getAttribute("aria-expanded") !== "true") await trigger.click();
    await expect.element(item("/skill:before-reset")).not.toBeInTheDocument();
    await expect.element(item("/skill:old-channel")).not.toBeInTheDocument();
    await expect.element(item("/skill:late")).not.toBeInTheDocument();
    replacement.emit({ protocol_version: 3, type: "protocol_error", target_channel_id: replacement.channelId, in_reply_to: newQuery.id, code: "invalid_leaf", message: "private query failure" });
    replyCommands(replacement, newQuery.id, "skill:after-error");
    await expect.element(item("/new New session")).not.toBeInTheDocument();
    await expect.element(item("/skill:after-error")).not.toBeInTheDocument();
    expect(document.querySelector(".pwa-status-error")).toBeNull();
    expect(harness.channels).toHaveLength(2);
  } finally { await screen.unmount(); }
});

test("reload keeps a typed draft editable and clears only its unchanged version on matching completion", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const input = screen.getByPlaceholder("Message your agent…");
    const send = screen.getByRole("button", { name: "Send message", exact: true });
    await input.fill("/reload extra");
    await send.click();
    await expect.element(screen.getByText("Use /reload without arguments.")).toBeVisible();
    expect(reloadRequests(channel)).toHaveLength(0);
    await input.fill("/reload");
    await send.click();
    const [request] = reloadRequests(channel);
    expect(request).toEqual({ protocol_version: 3, type: "session_reload", id: request.id, channel_id: channel.channelId, session_id: SESSION, leaf_id: null });
    replyReload(channel, request.id, "accepted");
    replyReload(channel, request.id, "completed", "wrong-session");
    await expect.element(screen.getByText("Reloading session resources…")).toBeVisible();
    await expect.element(send).toBeDisabled();
    await expect.element(input).toHaveValue("/reload");
    await input.fill("edit during reload");
    await input.fill("/reload");
    replyReload(channel, request.id, "completed");
    await expect.element(screen.getByText("Session resources reloaded", { exact: true })).toBeVisible();
    await expect.element(input).toHaveValue("/reload");
    await send.click();
    const second = reloadRequests(channel)[1];
    replyReload(channel, request.id, "completed");
    await expect.element(input).toHaveValue("/reload");
    replyReload(channel, second.id, "completed");
    await expect.element(input).toHaveValue("");
    expect(channel.frames.filter((frame) => frame.type === "user_message")).toHaveLength(0);
    await input.fill("/reload-other");
    await send.click();
    expect(channel.frames.find((frame) => frame.type === "user_message")).toMatchObject({ text: "/reload-other" });
  } finally { await screen.unmount(); }
});

test.each(["session_compact", "session_reload"] as const)("%s accepts a typed query before exit, retaining it on dispatch failure", async action => {
  const { screen, channel } = await enterSession(true);
  const input = screen.getByPlaceholder(LIVE_INPUT);
  const send = channel.send.bind(channel);
  let refuse = true;
  const spy = vi.spyOn(channel, "send").mockImplementation(frame => {
    if (frame.type === action && refuse) return false;
    return send(frame);
  });
  try {
    const prefix = action === "session_compact" ? "/com" : "/rel";
    const button = screen.getByRole("button", { name: new RegExp(`^${prefix}`) });
    await input.click();
    await userEvent.keyboard(prefix);
    await button.click();
    await expect.element(input).toHaveValue(prefix);
    expect(channel.frames.some(frame => frame.type === action)).toBe(false);
    refuse = false;
    await input.fill("");
    await userEvent.keyboard(prefix);
    const item = await button.findElement() as HTMLButtonElement;
    flushSync(() => { item.click(); item.click(); });
    expect(channel.frames.filter(frame => frame.type === action)).toHaveLength(1);
    await expect.element(input).toHaveValue("");
    await input.fill("next draft");
    const request = channel.frames.find(frame => frame.type === action)!;
    if (action === "session_reload") replyReload(channel, request.id, "completed");
    else replyCompact(channel, request.id, "completed");
    await expect.element(input).toHaveValue("next draft");
  } finally { spy.mockRestore(); await screen.unmount(); }
});

test.each(["execution", "discovery"])("typed compact while running (%s) explains the rejection and keeps the draft", async signal => {
  const { screen, channel } = await enterSession(true);
  try {
    if (signal === "execution") {
      channel.emit({ protocol_version: 3, type: "execution_state", session_id: SESSION, leaf_id: null, group_id: "busy", background_active: false });
      await expect.element(screen.getByRole("button", { name: "Stop current task" })).toBeEnabled();
    } else {
      flushSync(() => harness.relays[0].emit("control", { type: "endpoint_upserted", device_id: DEVICE, control_runtime_id: CONTROL,
        endpoint: { endpoint_id: SLOT, runtime_instance_id: RUNTIME, metadata: { name: "Test session", working: true } } }));
    }
    const input = screen.getByPlaceholder(LIVE_INPUT);
    await input.fill("/compact keep evidence");
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.element(screen.getByText("Another session operation is in progress. Try compacting again when it finishes.")).toBeVisible();
    await expect.element(input).toHaveValue("/compact keep evidence");
    expect(channel.frames.some(frame => frame.type === "session_compact" || frame.type === "user_message")).toBe(false);
  } finally { await screen.unmount(); }
});

test("reload broadcasts replace command discovery, while busy menu replies preserve the draft and skip refresh", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const queries = () => channel.frames.filter((frame) => frame.type === "list_commands");
    const broadcast = (session_id = SESSION) => channel.emit({ protocol_version: 3, type: "session_reloaded", session_id, leaf_id: null });
    const trigger = screen.getByRole("button", { name: "Pi commands", exact: true });
    const input = screen.getByPlaceholder("Message your agent…");
    const send = screen.getByRole("button", { name: "Send message", exact: true });
    const reload = screen.getByRole("button", { name: "/reload Reload session resources", exact: true });
    const list = document.querySelector(".pwa-message-list");
    const historyRequests = channel.frames.filter((frame) => frame.type === "session_sync").length;
    const [initial] = queries();
    broadcast("wrong-session");
    expect(queries()).toHaveLength(1);
    broadcast();
    const latest = queries()[1];
    expect(latest).toMatchObject({ session_id: SESSION, channel_id: channel.channelId });
    expect(latest.id).not.toBe(initial.id);
    replyCommands(channel, initial.id, "skill:stale");
    replyCommands(channel, latest.id, "skill:fresh");
    await input.fill("unrelated draft");
    await trigger.click();
    await expect.element(screen.getByRole("button", { name: "/skill:fresh", exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "/skill:stale", exact: true })).not.toBeInTheDocument();
    await expect.element(screen.getByText("Session resources reloaded", { exact: true })).not.toBeInTheDocument();
    await reload.click();
    await vi.waitFor(() => expect(reloadRequests(channel)).toHaveLength(1));
    const [request] = reloadRequests(channel);
    channel.emit({ protocol_version: 3, type: "action_error", action: "session_reload", target_channel_id: channel.channelId, in_reply_to: request.id, error: SESSION_RELOAD_BUSY });
    await expect.element(screen.getByText("The session is busy. Try /reload once it is idle.")).toBeVisible();
    await expect.element(input).toHaveValue("unrelated draft");
    expect(queries()).toHaveLength(2);
    await input.fill("/reload");
    await send.click();
    const second = reloadRequests(channel)[1];
    channel.emit({ protocol_version: 3, type: "action_error", action: "session_reload", target_channel_id: channel.channelId, in_reply_to: second.id, error: SESSION_RELOAD_FAILED });
    await expect.element(screen.getByText("Could not reload session resources. Try again.")).toBeVisible();
    await expect.element(input).toHaveValue("/reload");
    expect(queries()).toHaveLength(3);
    expect(document.querySelector(".pwa-message-list")).toBe(list);
    expect(channel.frames.filter((frame) => frame.type === "session_sync")).toHaveLength(historyRequests);
    expect(harness.channels).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("reload stays unknown after reconnect, allowing chat without accepting stale success or retrying", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const input = screen.getByPlaceholder("Message your agent…");
    const send = screen.getByRole("button", { name: "Send message", exact: true });
    await input.fill("/reload");
    await send.click();
    const [request] = reloadRequests(channel);
    replyReload(channel, request.id, "accepted");
    resetSession(channel);
    const replacement = await waitForHello(1);
    readySession(replacement, true);
    await expect.element(screen.getByText("Session reload result not confirmed.")).toBeVisible();
    await expect.element(input).toHaveValue("/reload");
    replyReload(channel, request.id, "completed");
    replyReload(replacement, request.id, "completed");
    await expect.element(input).toHaveValue("/reload");
    await expect.element(screen.getByText("Session resources reloaded", { exact: true })).not.toBeInTheDocument();
    await input.fill("send after reconnect");
    await send.click();
    expect(replacement.frames.find((frame) => frame.type === "user_message")).toMatchObject({ text: "send after reconnect" });
    expect(reloadRequests(replacement)).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test("correlates retry snapshots and cancellation, reads the latest leaf, and waits for an idle snapshot", async () => {
  const { screen, channel } = await enterSession(true);
  const cancel = screen.getByRole("button", { name: "Cancel retry", exact: true });
  const waiting = screen.getByText(/^Automatic retry 1\/3 in about \d+s$/);
  try {
    const [subscription] = retrySubscriptions(channel);
    expect(subscription).toMatchObject({ channel_id: channel.channelId, session_id: SESSION, leaf_id: null });
    expect(channel.frames.filter((frame) => frame.id === subscription.id)).toHaveLength(1);
    readySession(channel, true);
    expect(retrySubscriptions(channel)).toHaveLength(1);
    retryWaiting(channel, { revision: 99, target_channel_id: "wrong-channel" });
    retryWaiting(channel, { revision: 99, session_id: "wrong-session" });
    retryWaiting(channel, { revision: 99, subscription_id: "wrong-subscription" });
    await expect.element(cancel).not.toBeInTheDocument();
    retryWaiting(channel);
    await expect.element(waiting).toBeVisible();
    await expect.element(cancel).toBeEnabled();
    retryWaiting(channel, { revision: 1 });
    retryWaiting(channel, { revision: 1, attempt: 2, can_cancel: false });
    retryWaiting(channel, { revision: 0, attempt: 2, can_cancel: false });

    const leaf = "retry-new-leaf";
    channel.emit({ protocol_version: 3, type: "timeline_event", session_id: SESSION, leaf_id: leaf, event: {
      kind: "user", event_id: "retry-user-event", event_seq: 1, message_id: "retry-user-event", group_id: "retry-group", session_id: SESSION, leaf_id: leaf, timestamp: 2,
      blocks: [{ type: "text", text: "Append while waiting" }], origin: "extension", delivery: "normal", status: "committed",
    } });
    await expect.element(screen.getByRole("article").getByText("Append while waiting", { exact: true })).toBeVisible();
    expect(retrySubscriptions(channel)).toHaveLength(1);
    await expect.element(waiting).toBeVisible();
    const button = cancel.element() as HTMLButtonElement;
    button.click(); button.click();
    expect(retryCancellations(channel)).toHaveLength(1);
    expect(retryCancellations(channel)[0]).toMatchObject({ channel_id: channel.channelId, session_id: SESSION, leaf_id: leaf, subscription_id: subscription.id, retry_id: "retry-one" });
    expect(retryCancellations(channel)[0].id).not.toBe(subscription.id);
    retryResult(channel, "not_waiting", { retry_id: "wrong-retry" });
    retryResult(channel, "not_waiting", { in_reply_to: "wrong-cancel" });
    retryWaiting(channel, { revision: 2 });
    await expect.element(waiting).toBeVisible();
    await expect.element(cancel).toBeDisabled();
    retryResult(channel, "accepted");
    await expect.element(cancel).not.toBeInTheDocument();
    await expect.element(waiting).toBeVisible();
    channel.emit({ protocol_version: 3, type: "retry_state", target_channel_id: channel.channelId, session_id: SESSION, subscription_id: subscription.id, revision: 3, status: "idle" });
    await expect.element(waiting).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test("shows an observation-only retry and applies guarded cancellation outcomes", async () => {
  const { screen, channel } = await enterSession();
  const cancel = screen.getByRole("button", { name: "Cancel retry", exact: true });
  try {
    retryWaiting(channel, { can_cancel: false });
    await expect.element(screen.getByText(/^Automatic retry 1\/3/)).toBeVisible();
    await expect.element(cancel).not.toBeInTheDocument();
    retryWaiting(channel, { revision: 1 });
    await cancel.click();
    retryResult(channel, "forbidden");
    retryWaiting(channel, { revision: 2 });
    await expect.element(screen.getByText("You can't cancel this retry.", { exact: true })).toBeVisible();
    await expect.element(cancel).not.toBeInTheDocument();
    expect(retryCancellations(channel)).toHaveLength(1);
    retryWaiting(channel, { revision: 3, retry_id: "retry-two", attempt: 2 });
    await cancel.click();
    const request = retryCancellations(channel).at(-1)!;
    channel.emit({ protocol_version: 3, type: "protocol_error", target_channel_id: channel.channelId, in_reply_to: request.id, code: "invalid_message", message: "private cancel failure" });
    await expect.element(screen.getByText("Retry cancellation not confirmed.", { exact: true })).toBeVisible();
    expect(document.querySelector(".pwa-status-error")).toBeNull();
    retryWaiting(channel, { revision: 4, retry_id: "retry-three", attempt: 3 });
    await cancel.click();
    retryResult(channel, "not_waiting");
    await expect.element(screen.getByText(/^Automatic retry 3\/3/)).not.toBeInTheDocument();
    await expect.element(cancel).not.toBeInTheDocument();
    expect(retryCancellations(channel)).toHaveLength(3);
  } finally { await screen.unmount(); }
});

test("clears retry state on reset and offline, then trusts only a fresh subscription", async () => {
  const { screen, channel } = await enterSession();
  const cancel = screen.getByRole("button", { name: "Cancel retry", exact: true });
  try {
    const [first] = retrySubscriptions(channel);
    retryWaiting(channel);
    await cancel.click();
    resetSession(channel);
    await vi.waitFor(() => expect(harness.channels).toHaveLength(2));
    await expect.element(cancel).not.toBeInTheDocument();
    const replacement = harness.channels[1];
    readySession(replacement, false);
    const [next] = retrySubscriptions(replacement);
    expect(next.id).not.toBe(first.id);
    expect(replacement.channelId).toBe(channel.channelId);
    retryWaiting(channel, { subscription_id: next.id, revision: 99 });
    retryWaiting(replacement, { subscription_id: first.id, revision: 99 });
    replacement.emit({ protocol_version: 3, type: "protocol_error", target_channel_id: replacement.channelId, in_reply_to: retryCancellations(channel)[0].id, code: "invalid_leaf", message: "private stale cancel" });
    await expect.element(screen.getByText(/^Automatic retry/)).not.toBeInTheDocument();
    retryWaiting(replacement, { attempt: 2, remaining_ms: 12_000 });
    retryResult(channel, "not_waiting", { subscription_id: next.id });
    await expect.element(screen.getByText(/^Automatic retry 2\/3 in about 1[012]s$/)).toBeVisible();
    await expect.element(cancel).toBeEnabled();
    expect(retryCancellations(replacement)).toHaveLength(0);
    expect(document.querySelector(".pwa-status-error")).toBeNull();
    harness.relays[0].emit("control", { type: "device_offline", device_id: DEVICE, control_runtime_id: CONTROL });
    await expect.element(cancel).not.toBeInTheDocument();
    await vi.waitFor(() => expect(replacement.closed).toBe(true));
  } finally { await screen.unmount(); }
});

test("settles a typed compact draft only on a matching completion and preserves an edited version", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const input = screen.getByPlaceholder("Message your agent…");
    const send = screen.getByRole("button", { name: "Send message", exact: true });
    const draft = "/compact   Keep context\nAnd decisions  ";
    await input.fill(draft);
    await send.click();
    const request = channel.frames.find((frame) => frame.type === "session_compact")!;
    expect(request).toMatchObject({ instructions: "Keep context\nAnd decisions" });
    replyCompact(channel, "unrelated-request", "completed");
    replyCompact(channel, request.id, "accepted");
    channel.emit({ protocol_version: 3, type: "compaction_activity", session_id: SESSION, leaf_id: null, reason: "manual", status: "completed" });
    await expect.element(input).toHaveValue(draft);
    await send.click();
    expect(channel.frames.filter((frame) => frame.type === "session_compact")).toHaveLength(1);
    await input.fill("changed while compacting");
    await input.fill(draft);
    replyCompact(channel, request.id, "completed");
    await expect.element(input).toHaveValue(draft);
    await send.click();
    const second = channel.frames.filter((frame) => frame.type === "session_compact").at(-1)!;
    expect(second.id).not.toBe(request.id);
    replyCompact(channel, second.id, "completed");
    await expect.element(input).toHaveValue("");
    expect(channel.frames.some((frame) => frame.type === "user_message")).toBe(false);
  } finally { await screen.unmount(); }
});

test("hands off compaction failure in the same commit and retains its timeline anchor", async () => {
  const runningText = "Compacting context…";
  const failureText = "Could not compact context.";
  const commits: { running: boolean; failed: boolean }[] = [];
  const screen = await renderPwa(<Profiler id="compaction-handoff" onRender={() => {
    // 终态行内可能短暂保留 aria-hidden 的退场画面，提交检查只读实际的状态文案。
    const running = document.querySelector(".pwa-compaction-status[role=status]");
    const result = document.querySelector(".pwa-compaction-notice[role=status] > .pwa-compaction-result");
    commits.push({ running: running?.textContent === runningText, failed: result?.textContent === failureText });
  }}><PwaApp /></Profiler>);
  try {
    await discoverDevice(true);
    const channel = await waitForHello();
    readySession(channel, true);
    sendAssistantRecord(channel, SESSION, "Before compaction");
    const before = screen.getByText("Before compaction", { exact: true });
    await expect.element(before).toBeVisible();
    const activity = { protocol_version: 3, type: "compaction_activity", session_id: SESSION, leaf_id: null, reason: "threshold" } as const;
    const running = screen.getByText(runningText, { exact: true });
    const failed = screen.getByText(failureText, { exact: true });
    channel.emit({ ...activity, status: "running" });
    await expect.element(running).toBeVisible();
    expect(commits).toContainEqual({ running: true, failed: false });

    commits.length = 0;
    flushSync(() => channel.emit({ ...activity, status: "failed" }));
    await expect.element(failed).toBeVisible();
    expect(document.querySelector(".pwa-compaction-status")).toBeNull();
    expect(commits.find((commit) => !commit.running)).toEqual({ running: false, failed: true });

    channel.emit({ protocol_version: 3, type: "timeline_event", session_id: SESSION, leaf_id: null, event: {
      event_id: "later-answer", event_seq: 2, session_id: SESSION, leaf_id: null, timestamp: 2, group_id: "later-run",
      kind: "assistant", status: "complete", blocks: [{ type: "text", text: "After compaction" }],
    } });
    flushSync(() => channel.emit({ ...activity, status: "failed" }));
    const after = screen.getByText("After compaction", { exact: true });
    await expect.element(after).toBeVisible();
    await expect.element(failed).toBeVisible();
    expect(before.element().compareDocumentPosition(failed.element())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(failed.element().compareDocumentPosition(after.element())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  } finally { await screen.unmount(); }
});

test("a compact completion delivered after reconnect releases the pending action but cannot clear its draft", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const input = screen.getByPlaceholder("Message your agent…");
    const send = screen.getByRole("button", { name: "Send message", exact: true });
    await input.fill("/compact");
    await send.click();
    const request = channel.frames.find((frame) => frame.type === "session_compact")!;
    expect(request).not.toHaveProperty("instructions");
    replyCompact(channel, request.id, "accepted");
    resetSession(channel);
    await vi.waitFor(() => expect(harness.channels).toHaveLength(2));
    const replacement = harness.channels[1];
    expect(replacement.channelId).toBe(channel.channelId);
    readySession(replacement, true);
    await expect.element(send).toBeEnabled();
    await expect.element(input).toHaveValue("/compact");
    replyCompact(channel, request.id, "completed");
    await send.click();
    expect(replacement.frames.some((frame) => frame.type === "session_compact")).toBe(false);
    replyCompact(replacement, request.id, "completed");
    await expect.element(input).toHaveValue("/compact");
    await send.click();
    const next = replacement.frames.find((frame) => frame.type === "session_compact")!;
    replyCompact(replacement, next.id, "cancelled");
    await expect.element(input).toHaveValue("/compact");
  } finally { await screen.unmount(); }
});

test("worktree choice scopes drafts and attachments, preserves them after a busy refusal and never falls back to main", async () => {
  harness.deferStart = true;
  const screen = await mountNewWorkspace();
  const picker = screen.getByTestId("chat-target-worktree");
  const input = screen.getByTestId("chat-first-input");
  const send = screen.getByTestId("chat-first-send");
  const file = screen.getByRole("button", { name: "Remove tree.txt", exact: true });
  const chooseTree = async () => {
    await picker.click();
    await page.getByRole("menuitem", { name: /feature-ui/ }).click();
    await expect.element(picker).toHaveTextContent(tree.name);
  };
  try {
    await expect.element(picker).toHaveTextContent("Main workspace");
    await input.fill("main only");
    await chooseTree();
    await expect.element(input).toHaveValue("");
    await input.fill("tree only");
    addColdFiles([new File(["example"], "tree.txt", { type: "text/plain" })]);
    await expect.element(file).toBeVisible();
    await screen.getByTestId("chat-new").click();
    await expect.element(picker).toHaveTextContent("Main workspace");
    await expect.element(input).toHaveValue("main only");
    await expect.element(file).not.toBeInTheDocument();
    await chooseTree();
    await expect.element(input).toHaveValue("tree only");
    await expect.element(file).toBeVisible();
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
    await send.click();
    const { route, request } = await waitForControl(({ request }) => request.type === "start_slot");
    expect(request).toMatchObject({ project_id: PROJECT, worktree_id: tree.worktree_id });
    replyControl(harness.relays[0], route, { type: "start_slot_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "error", error: { code: "slot_active" } });
    await expect.element(input).toHaveValue("tree only");
    await expect.element(file).toBeVisible();
    await expect.element(send).toBeDisabled();
    await expect.element(screen.getByText(/Worktree in use\. Draft kept/)).toBeVisible();
    await chooseTree();
    await file.click();
    await send.click();
    const retry = await waitForControl(({ request: next }) => next.type === "start_slot" && next.request_id !== request.request_id);
    expect(retry.request).toMatchObject({ project_id: PROJECT, worktree_id: tree.worktree_id });
    const head = { type: "start_slot_result", control_version: CONTROL_VERSION, target_channel_id: retry.request.channel_id,
      in_reply_to: retry.request.request_id, status: "ok" } as const;
    replyControl(harness.relays[0], retry.route, { ...head, result: { operation: "start_slot", slot } });
    expect(harness.channels).toHaveLength(0);
    const confirmed = { ...slot, workspace: treeWorkspace };
    harness.slots = [confirmed];
    harness.relays[0].emit("control", discovery(true));
    replyControl(harness.relays[0], retry.route, { ...head, result: { operation: "start_slot", slot: confirmed } });
    const channel = await waitForHello();
    readySession(channel, true);
    await vi.waitFor(() => expect(channel.frames.filter(frame => frame.type === "user_message")).toEqual([expect.objectContaining({ text: "tree only" })]));
    await screen.getByTestId("chat-new").click();
    await expect.element(picker).toHaveTextContent("Main workspace");
    await expect.element(input).toHaveValue("main only");
    await chooseTree();
    await expect.element(input).toHaveValue("");
  } finally { await screen.unmount(); }
});

test("worktree drafts cannot follow a new control channel or a different project", async () => {
  harness.extraProject = true;
  const screen = await mountNewWorkspace();
  const picker = screen.getByTestId("chat-target-worktree");
  const input = screen.getByTestId("chat-first-input");
  try {
    await picker.click();
    await page.getByRole("menuitem", { name: /feature-ui/ }).click();
    await input.fill("first tree only");
    harness.relays[0].emit("control", discovery(false, crypto.randomUUID()));
    await expect.element(screen.getByText(/The worktree changed\. Draft kept/)).toBeVisible();
    await expect.element(screen.getByTestId("chat-first-send")).toBeDisabled();
    await expect.element(input).toHaveValue("first tree only");
    await screen.getByTestId("chat-target-project").click();
    await screen.getByTestId("chat-project").filter({ hasText: "Other project" }).click();
    await expect.element(picker).toHaveTextContent("Main workspace");
    await expect.element(input).toHaveValue("");
    await picker.click();
    await page.getByRole("menuitem", { name: /feature-ui/ }).click();
    await expect.element(input).toHaveValue("");
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
  } finally { await screen.unmount(); }
});

test.each([1280, 390])("worktree management restores the same settings scroll position without opening a worker (%ipx)", async width => {
  await page.viewport(width, 900);
  const screen = await mountNewWorkspace();
  const entry = screen.getByTestId("settings-worktrees");
  try {
    if (width === 390) {
      await enableTouch();
      await screen.getByRole("button", { name: "Open navigation", exact: true }).click();
    }
    await screen.getByRole("button", { name: "Open settings", exact: true }).click();
    await expect.poll(() => document.querySelector(".pwa-root[data-view-transition]")).toBeNull();
    const view = document.querySelector<HTMLElement>(".pwa-settings-view")!;
    entry.element().scrollIntoView({ block: "center", behavior: "instant" });
    await expect.poll(() => view.scrollTop).toBeGreaterThan(0);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const scrollTop = view.scrollTop;
    await entry.click();
    await expect.element(screen.getByRole("heading", { name: "Worktree management" })).toBeVisible();
    expect(document.querySelector<HTMLElement>(".pwa-settings-home")!.hidden).toBe(true);
    expect(view.scrollTop).toBe(0);
    await expect.element(screen.getByText(tree.name, { exact: true })).toBeVisible();
    if (width === 390) {
      await touch("touchStart", [{ x: 40, y: 500, id: 1 }]);
      await touch("touchMove", [{ x: 80, y: 500, id: 1 }]);
      await touch("touchMove", [{ x: 300, y: 500, id: 1 }]);
      await touch("touchEnd", []);
    } else await screen.getByRole("button", { name: "Back to settings" }).click();
    await expect.element(entry).toHaveFocus();
    await expect.poll(() => view.scrollTop).toBe(scrollTop);
    expect(view.closest<HTMLElement>(".pwa-root")!.dataset.view).toBe("settings");
    await screen.getByRole("button", { name: width === 390 ? "Back to navigation" : "Back to workspace" }).click();
    await waitForNewTarget(screen);
    expect(harness.channels).toHaveLength(0);
    expect(controlTraffic().some(({ request }) => request.type === "start_slot" || request.type === "resume_slot")).toBe(false);
  } finally { await screen.unmount(); if (width === 390) await resetTouch(); }
});

test("worktree cleanup updates the current session in place and reads final history without restoring the worker", async () => {
  harness.slots = [{ ...slot, workspace: treeWorkspace }];
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(true);
    const channel = await waitForHello();
    readySession(channel, true);
    await expect.element(screen.getByPlaceholder("Message your agent…")).toBeVisible();
    harness.slots = [{ slot_id: SLOT, project_id: PROJECT, session_id: SESSION, state: "stopped", workspace: { ...treeWorkspace, cleanup_error: true } }];
    harness.relays[0].emit("control", discovery(false));
    await expect.element(screen.getByText(/Worktree cleanup could not be confirmed/)).toBeVisible();
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).not.toHaveAttribute("readonly");
    const first = await waitForControl(({ request }) => request.type === "read_session_history");
    harness.slots = [{ slot_id: SLOT, project_id: PROJECT, session_id: SESSION, state: "stopped",
      workspace: { ...treeWorkspace, removed: true, available: false, branch_status: "preserved" } }];
    await screen.getByTestId("chat-refresh").click();
    await expect.element(screen.getByText("Local branch kept")).toBeVisible();
    await expect.element(screen.getByText("Worktree removed. History is read-only.")).toBeVisible();
    const second = await waitForControl(({ request }) => request.type === "read_session_history" && request.request_id !== first.request.request_id);
    for (const { route, request } of [second, first]) replyControl(harness.relays[0], route, { type: "read_session_history_result", control_version: CONTROL_VERSION,
      target_channel_id: request.channel_id, in_reply_to: request.request_id, status: "ok", result: { slot_id: SLOT, session_id: SESSION,
        snapshot_id: "cleanup", head_seq: 1, start_seq: 1, end_seq: 1, leaf_id: null, fragments: [], events: [{
        event_id: "cleanup", event_seq: 1, session_id: SESSION, leaf_id: null, timestamp: 123, group_id: "cleanup-run", kind: "assistant", status: "complete",
        blocks: [{ type: "text", text: request === second.request ? "Final history" : "Stale history" }],
      }] } });
    await expect.element(screen.getByText("Final history")).toBeVisible();
    await expect.element(screen.getByText("Stale history")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("chat-resume")).not.toBeInTheDocument();
    expect(harness.channels).toHaveLength(1);
    expect(controlTraffic().some(({ request }) => request.type === "resume_slot")).toBe(false);
  } finally { await screen.unmount(); }
});

test.each([1280, 390])("worktree links follow the reply that created each authorized session at %ipx", async width => {
  await page.viewport(width, 844);
  const target = (name: string): SlotSummary => ({
    slot_id: crypto.randomUUID(), session_id: crypto.randomUUID(), session_name: name, project_id: PROJECT,
    state: "stopped", source_session_id: SESSION, workspace: { ...treeWorkspace, name, worktree_id: name[0].repeat(64) },
  });
  const longName = "Review worktree changes and verify the release checklist for the next deployment";
  const first = target("alpha"), second = target("beta"), third = { ...target("charlie"), session_name: longName };
  const unrelated = { ...target("delta"), source_session_id: NEW_SESSION };
  const elsewhere = { ...target("echo"), project_id: OTHER_PROJECT };
  harness.extraProject = true;
  harness.slots = [slot, third, second, first, unrelated, elsewhere];
  const { screen, channel } = await enterSession(true);
  try {
    let seq = 0;
    const emit = (event: Extract<ServerFrame, { type: "timeline_event" }>["event"]) =>
      channel.emit({ protocol_version: 3, type: "timeline_event", session_id: SESSION, leaf_id: null, event });
    const turn = (group_id: string, targets: string[]) => {
      const scope = { session_id: SESSION, leaf_id: null, group_id, timestamp: Date.now() };
      for (const worktree_session_id of targets) {
        const tool_call_id = `create-${++seq}`;
        emit({ ...scope, kind: "tool", tool: "worktree_create", representation: "summary", status: "complete", worktree_session_id,
          event_id: tool_call_id, event_seq: seq, tool_call_id, tool_ref: { call_entry_id: tool_call_id, tool_call_id }, summary: { action: "other" } });
      }
      emit({ ...scope, event_id: `reply-${group_id}`, event_seq: ++seq, kind: "assistant", status: "complete", blocks: [{ type: "text", text: `Reply ${group_id}` }] });
      emit({ ...scope, event_id: `end-${group_id}`, event_seq: ++seq, kind: "run_end", status: "complete" });
    };
    const pending = screen.getByRole("button", { name: "View session · beta", exact: true });
    await expect.element(pending).toBeVisible();
    expect(pending.element().closest(".pwa-workspace-column > .pwa-session-worktree-context")).not.toBeNull();
    turn("one", [first.session_id, second.session_id, unrelated.session_id, elsewhere.session_id, crypto.randomUUID()]);
    turn("two", [third.session_id]);
    await expect.poll(() => document.querySelectorAll(".pwa-message-list > [data-viewport-completion]").length, { timeout: 5000 }).toBe(2);
    const groups = [...document.querySelectorAll(".pwa-message-list > .pwa-turn-worktree-links")];
    expect(groups.map(group => group.previousElementSibling?.textContent)).toEqual([expect.stringContaining("Reply one"), expect.stringContaining("Reply two")]);
    expect(groups.map(group => group.nextElementSibling?.getAttribute("data-viewport-completion"))).toEqual(["one", "two"]);
    expect(groups.map(group => [...group.querySelectorAll("button")].map(button => button.textContent))).toEqual([
      ["alpha", "beta"], [longName],
    ]);
    const longLink = screen.getByRole("button", { name: `View session · ${longName}`, exact: true }).element();
    const label = longLink.querySelector("span")!;
    expect(getComputedStyle(label).whiteSpace).toBe("nowrap");
    expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
    if (width === 390) expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
    expect(longLink.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    expect(document.querySelectorAll(".pwa-session-worktree-context button")).toHaveLength(3);
    await screen.getByRole("button", { name: "View session · beta", exact: true }).click();
    const { request } = await waitForControl(({ request }) => request.type === "read_session_history");
    expect(request).toMatchObject({ slot_id: second.slot_id, session_id: second.session_id });
    const back = screen.getByRole("button", { name: "Task from · Main session", exact: true });
    await expect.element(back).toBeVisible();
    expect(back.element().textContent).toBe("Main session");
    expect(back.element().closest(".pwa-workspace-column > .pwa-session-worktree-context")).not.toBeNull();
    expect(back.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(document.querySelector(".pwa-title-bar")!.getBoundingClientRect().bottom);
    expect(harness.channels).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test.each([1280, 390])("worktree source scrolls away with the first message at %ipx", async width => {
  await page.viewport(width, 844);
  harness.slots = [
    { ...slot, source_session_id: NEW_SESSION, workspace: treeWorkspace },
    { slot_id: CURSOR, project_id: PROJECT, session_id: NEW_SESSION, state: "stopped", session_name: "Source topic" },
  ];
  const { screen, channel } = await enterSession(true);
  try {
    const back = screen.getByRole("button", { name: "Task from · Source topic", exact: true });
    await expect.element(back).toBeVisible();
    const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
    const source = back.element();
    expect(source.parentElement).toBe(list.firstElementChild);
    sendAssistantRecord(channel, SESSION, "First reply\n\n" + "More content in the same worktree session.\n\n".repeat(40));
    await expect.element(screen.getByText("First reply", { exact: true })).toBeInTheDocument();
    await expect.poll(() => list.querySelector(".pwa-chat-empty-slot")).toBeNull();
    await expect.poll(() => list.scrollHeight - list.clientHeight).toBeGreaterThan(200);
    expect(source.parentElement?.nextElementSibling).toBe(list.querySelector(".pwa-message.assistant"));
    const scrollTo = (top: number) => {
      list.dispatchEvent(new WheelEvent("wheel", { deltaY: top - list.scrollTop }));
      list.scrollTop = top;
    };
    scrollTo(0);
    await expect.poll(() => source.getBoundingClientRect().top).toBeGreaterThanOrEqual(list.getBoundingClientRect().top);
    const title = document.querySelector(".pwa-title-bar")!;
    const titleTop = title.getBoundingClientRect().top;
    scrollTo(200);
    await expect.poll(() => source.getBoundingClientRect().bottom).toBeLessThan(list.getBoundingClientRect().top);
    expect(title.getBoundingClientRect().top).toBe(titleTop);
    scrollTo(0);
    await back.click();
    await expect.element(screen.getByText("First reply", { exact: true })).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test("unnamed links ignore both first-message previews while the sidebar retains them", async () => {
  harness.slots = [
    { slot_id: SLOT, project_id: PROJECT, session_id: SESSION, state: "stopped", workspace: { kind: "main", name: "Project", available: true } },
    { slot_id: CURSOR, project_id: PROJECT, session_id: NEW_SESSION, state: "stopped", source_session_id: SESSION, workspace: treeWorkspace },
  ];
  for (const [endpointId, sessionId, text] of [[SLOT, SESSION, "Initial project question"], [CURSOR, NEW_SESSION, "Detailed worktree instructions"]]) {
    await mergeTimelineEvents({ deviceId: DEVICE, endpointId, sessionId, leafId: null }, [{
      session_id: sessionId, leaf_id: null, event_id: "first", event_seq: 1, group_id: "first-turn", timestamp: Date.now(),
      kind: "user", message_id: "first", origin: "pwa", sender_ref: "self", delivery: "normal", status: "committed", blocks: [{ type: "text", text }],
    }]);
  }
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(false);
    const source = screen.getByRole("button", { name: "Initial project question", exact: true });
    await expect.element(screen.getByRole("button", { name: "Detailed worktree instructions", exact: true })).toBeVisible();
    await source.click();
    const child = screen.getByRole("button", { name: `View session · ${tree.name}`, exact: true });
    await expect.element(child).toBeVisible();
    expect(child.element().textContent).toBe(tree.name);
    await child.click();
    const back = screen.getByRole("button", { name: "Task from · Main session", exact: true });
    await expect.element(back).toBeVisible();
    expect(back.element().textContent).toBe("Main session");
    await back.click();
    await expect.element(source).toHaveAttribute("aria-current", "true");
  } finally { await screen.unmount(); }
});

test.each(["removed", "busy", "late"] as const)("worktree history uses ordinary session links and does not start a worker (%s)", async mode => {
  const removed = mode !== "busy";
  if (mode === "busy") await page.viewport(1536, 910);
  harness.slots = [
    { slot_id: SLOT, project_id: PROJECT, session_id: SESSION, state: "stopped", session_name: "Source topic" },
    { slot_id: CURSOR, project_id: PROJECT, session_id: NEW_SESSION, state: "stopped", session_name: "Child topic", source_session_id: SESSION,
      workspace: { ...treeWorkspace, available: !removed, removed, busy: !removed, ...(removed ? { branch_status: "failed" as const } : {}) } },
  ];
  const screen = await renderPwa(<PwaApp />);
  const source = screen.getByRole("button", { name: "Source topic", exact: true });
  try {
    await discoverDevice(false);
    await source.click();
    const child = screen.getByRole("button", { name: "View session · Child topic", exact: true });
    await expect.element(child).toBeVisible();
    expect(child.element().textContent).toBe("Child topic");
    await child.click();
    const { route, request } = await waitForControl(({ request }) => request.type === "read_session_history" && request.slot_id === CURSOR);
    expect(request).toMatchObject({ slot_id: CURSOR, session_id: NEW_SESSION });
    const back = screen.getByRole("button", { name: "Task from · Source topic", exact: true });
    await expect.element(back).toBeVisible();
    expect(back.element().textContent).toBe("Source topic");
    await expect.element(screen.getByTestId("chat-resume")).not.toBeInTheDocument();
    if (removed) await expect.element(screen.getByText("Worktree removed. History is read-only.")).toBeVisible();
    else await expect.element(screen.getByPlaceholder(LIVE_INPUT)).not.toHaveAttribute("readonly");
    if (removed) await expect.element(screen.getByText("Local branch deletion failed")).toBeVisible();
    expect(document.querySelectorAll(`.pwa-worktree-name .lucide-${removed ? "folder-x" : "folder-git-2"}`).length).toBeGreaterThanOrEqual(2);
    const statusBody = document.querySelector<HTMLElement>(".pwa-status-body");
    if (mode === "busy") {
      expect(statusBody?.querySelector('[role="status"]')).toBeNull();
      await expect.poll(() => statusBody?.getAnimations().length).toBe(0);
    }
    const badge = document.querySelector(".pwa-title-bar-heading .pwa-chat-title-status");
    if (removed) expect(badge?.textContent).toBe("Read only");
    else expect(badge).toBeNull();
    if (mode === "late") {
      await back.click();
      await expect.element(source).toHaveAttribute("aria-current", "true");
    }
    replyControl(harness.relays[0], route, { type: "read_session_history_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "ok", result: { slot_id: CURSOR, session_id: NEW_SESSION,
        snapshot_id: "child", head_seq: 1, start_seq: 1, end_seq: 1, leaf_id: null, fragments: [], events: [{
        event_id: "child-answer", event_seq: 1, session_id: NEW_SESSION, leaf_id: null, timestamp: 123, group_id: "child-run",
        kind: "assistant", status: "complete", blocks: [{ type: "text", text: "Historical answer" }],
      }] } });
    if (mode !== "late") {
      await expect.element(screen.getByText("Historical answer")).toBeVisible();
      if (mode === "busy") expect(statusBody?.getAnimations()).toHaveLength(0);
      const list = document.querySelector(".pwa-message-list")!;
      expect(back.element().parentElement).toBe(list.firstElementChild);
      expect(list.querySelectorAll(".pwa-worktree-source")).toHaveLength(1);
      if (removed) expect(list.contains(screen.getByText("Local branch deletion failed").element())).toBe(false);
      await back.click();
    }
    await expect.element(source).toHaveAttribute("aria-current", "true");
    await expect.element(screen.getByText("Historical answer")).not.toBeInTheDocument();
    if (mode === "removed") {
      harness.relays[0].emit("control", { type: "device_offline", device_id: DEVICE, control_runtime_id: CONTROL });
      const cached = screen.getByTestId("chat-session-row").filter({ hasText: "Child topic" });
      await expect.element(cached).toHaveAttribute("data-liveness", "device_offline");
      await cached.getByRole("button", { name: "Child topic", exact: true }).click();
      await expect.element(screen.getByText("Historical answer")).toBeVisible();
      expect(controlTraffic().filter(({ request }) => request.type === "read_session_history" && request.slot_id === CURSOR)).toHaveLength(1);
    }
    expect(harness.channels).toHaveLength(0);
    expect(controlTraffic().some(({ request }) => request.type === "start_slot" || request.type === "resume_slot")).toBe(false);
  } finally { await screen.unmount(); }
});

test.each([1280, 390])("a device with no slots opens a new draft without starting a worker at %ipx", async (width) => {
  await page.viewport(width, 844);
  const screen = await mountNewWorkspace();
  try {
    await expect.element(screen.getByRole("heading", { name: "Start a new session", exact: true })).toHaveClass("pwa-sr-only");
    expect(harness.channels).toHaveLength(0);
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  } finally { await screen.unmount(); }
});

test.each([1280, 390])("hands off the old session to a ready draft at %ipx without a loading frame", async (width) => {
  await page.viewport(width, 844);
  const { screen, channel } = await enterSession();
  const nativeAnimate = HTMLElement.prototype.animate;
  const animate = vi.spyOn(HTMLElement.prototype, "animate");
  const getFades = () => animate.mock.calls.filter((_, index) => (animate.mock.contexts[index] as Element).matches(".pwa-message-list"));
  const old = screen.getByText("Preserve this conversation until handoff", { exact: true });
  const draft = screen.getByRole("heading", { name: "Start a new session", exact: true });
  const newButton = screen.getByTestId("chat-new");
  const title = () => document.querySelector(width === 390 ? ".pwa-session-trigger-title" : ".pwa-title-bar-heading")?.textContent;
  try {
    sendAssistantRecord(channel, SESSION, "Preserve this conversation until handoff");
    await expect.element(old).toBeVisible();
    if (width === 390) (document.querySelector(".pwa-session-trigger") as HTMLButtonElement).click();
    await expect.element(newButton).toBeVisible();
    const sourceTitle = title();
    const sourceList = old.element().closest(".pwa-message-list")!;
    const onOldTitle = (): boolean => title() === sourceTitle;
    const clickNew = () => flushSync(() => (newButton.element() as HTMLButtonElement).click());
    animate.mockClear();
    if (width === 1280) {
      // 当前行的重选只取消待定动作：保留标题、通道和同一个列表。
      clickNew();
      const outgoing = sourceList.getAnimations().at(-1)!;
      const cancelled = outgoing.finished.catch((error: DOMException) => error.name);
      outgoing.pause();
      outgoing.currentTime = readPwaMotionDuration("--pwa-duration-switch-out") / 2;
      const currentRow = document.querySelector<HTMLButtonElement>('.pwa-chat-session-select[aria-current="true"]')!;
      flushSync(() => currentRow.click());
      expect(await cancelled).toBe("AbortError");
      expect(onOldTitle()).toBe(true);
      expect(channel.closed).toBe(false);
      expect(old.element().closest(".pwa-message-list")).toBe(sourceList);
      expect(getFades()).toHaveLength(2);
      const recovery = sourceList.getAnimations().at(-1)!;
      expect((recovery.effect as KeyframeEffect).getKeyframes().at(-1)?.opacity).toBe("1");
      recovery.finish();
      animate.mockClear();
    }
    const handoffs: unknown[] = [];
    animate.mockImplementation(function (this: HTMLElement, frames, options) {
      if (this.matches(".pwa-message-list") && Array.isArray(frames) && frames[0]?.opacity === CONTENT_ENTER_OPACITY && frames.at(-1)?.opacity === 1) {
        handoffs.push({ old: Boolean(old.query()), oldTitle: onOldTitle(), draft: Boolean(draft.query()), loading: Boolean(this.querySelector(".pwa-skeleton-rows")) });
      }
      return nativeAnimate.call(this, frames, options);
    });
    clickNew();
    // 发现数据仍可刷新标题；消息列表和通道才是此刻的会话身份。
    expect(old.query()?.closest(".pwa-message-list")).toBe(sourceList);
    expect(channel.closed).toBe(false);
    expect(draft.query()).toBeNull();
    expect(getFades()[0]![1]).toMatchObject({ duration: readPwaMotionDuration(width === 390 ? "--pwa-duration-drawer-out" : "--pwa-duration-switch-out") });
    await expect.element(draft).toHaveClass("pwa-sr-only");
    expect(document.querySelector(".pwa-chat-new-mark")).toBeVisible();
    expect(onOldTitle()).toBe(false);
    expect(old.query()).toBeNull();
    expect(document.querySelector(".pwa-skeleton-rows")).toBeNull();
    expect(handoffs).toEqual([{ old: false, oldTitle: false, draft: true, loading: false }]);
    expect(getFades().map(([frames]) => frames)).toEqual([
      expect.arrayContaining([{ opacity: CONTENT_ENTER_OPACITY }]), [{ opacity: CONTENT_ENTER_OPACITY }, { opacity: 1 }],
    ]);
    expect(harness.channels).toHaveLength(1);
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
  } finally { animate.mockRestore(); await screen.unmount(); }
});

test("auto-enters the only online session, then stays in a new draft without starting a worker", async () => {
  const { screen, channel } = await enterSession();
  try {
    await expect.element(screen.getByTestId("chat-session-row")).toHaveAttribute("data-liveness", "online");
    expect(channel.frames.map((frame) => frame.type)).toEqual(["session_hello", "retry_subscribe"]);
    await screen.getByTestId("chat-new").click();
    await waitForNewTarget(screen);
    await screen.getByTestId("chat-first-input").fill("Keep this as a draft");
    await expect.element(screen.getByTestId("chat-first-send")).toBeEnabled();
    expect(channel.closed).toBe(false);
    expect(harness.channels).toHaveLength(1);
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
  } finally { await screen.unmount(); }
});

test("desktop chat keeps its status lane through uncached history, read failure and a new draft", async () => {
  await page.viewport(1536, 910);
  harness.slots = [{ slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped", session_name: "Stopped session" }];
  await saveTimelineSessionDetails({ deviceId: DEVICE, endpointId: SLOT, sessionId: SESSION, leafId: null }, { name: "Stopped session" });
  await saveTimelineSessionDetails({ deviceId: DEVICE, endpointId: SLOT, sessionId: SESSION, leafId: null }, {
    model: "Last confirmed model", thinking: "high",
    lastStatus: { branch: "previous-branch", updatedAt: 700, extensions: [{ label: "Build", text: "3 / 5" }],
      context: { tokens: 50, window: 1000, level: "normal", auto_compact: true },
      usage: { input: 211, output: 44, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null } },
  });
  await getPwaDatabase().sessions.update(makeTimelineScopeId({ deviceId: DEVICE, endpointId: SLOT, sessionId: SESSION }), {
    modelDisplay: { projectId: PROJECT, provider: "pm", modelId: "last", channelKind: "api_key",
      binding: { groupId: MODEL_GROUP, groupName: "Recorded group", channel: "Offline API", imageAccount: "Image account", stale: false } },
  });
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(false);
    await waitForNewTarget(screen);
    const card = document.querySelector<HTMLElement>(".pwa-session-status-card")!;
    const main = card.closest("main")!;
    const changes: MutationRecord[] = [];
    const lane = new MutationObserver(records => changes.push(...records));
    lane.observe(main, { attributes: true, attributeFilter: ["data-chat-status-card"] });
    await expectLaunchPreset(screen, ALPHA, "medium");
    await expect.poll(() => card.textContent).toContain(ALPHA.name);
    expect(card.querySelector('[role="status"]')).toBeNull();
    await screen.getByRole("button", { name: "Stopped session", exact: true }).click();
    const { route, request } = await waitForControl(({ request }) => request.type === "read_session_history");
    expect(card.querySelector('[role="status"]')).toBeNull();
    expect(card.textContent).not.toContain(ALPHA.name);
    expect(document.querySelector(".pwa-chat-title-status")).toBeNull();
    await expect.poll(() => card.textContent).toContain("Last confirmed model");
    await expect.poll(() => card.textContent).toContain("previous-branch");
    for (const value of ["3 / 5", "Recorded group", "API Key · Offline API", "Image account"]) expect(card.textContent).toContain(value);
    await expect.poll(() => document.querySelector('[title*="Last confirmed model"]:is(button, [aria-label])')?.getAttribute('title')).toContain('Offline API');
    replyControl(harness.relays[0], route, { type: "read_session_history_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "error", error: { code: "slot_unknown" } });
    await expect.element(screen.getByText("Could not read session history. Try again.", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("No local history cached", { exact: true })).toBeVisible();
    expect(card.textContent).toContain("Last confirmed model");
    await screen.getByTestId("chat-new").click();
    await expect.poll(() => card.textContent).toContain(ALPHA.name);
    expect(card.querySelector('[role="status"]')).toBeNull();
    expect(card.textContent).not.toContain("Last confirmed model");
    expect(main.querySelector(".pwa-session-status-card")).toBe(card);
    changes.push(...lane.takeRecords());
    lane.disconnect();
    expect(changes).toHaveLength(0);
    expect(harness.channels).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test.each([1536, 390])("cached history replaces the previous conversation without an empty frame at %ipx", async width => {
  await page.viewport(width, 910);
  harness.slots = [slot, { slot_id: OTHER_PROJECT, project_id: PROJECT, session_id: NEW_SESSION, state: "stopped", session_name: "Review" }];
  // 同一槽位的两段历史不能共用预读结果。
  for (const [sessionId, name] of [[NEW_SESSION, "Review"], [CURSOR, "Archive"]]) {
    const scope = { deviceId: DEVICE, endpointId: OTHER_PROJECT, sessionId, leafId: null };
    await mergeTimelineEvents(scope, [{ session_id: sessionId, leaf_id: null, event_id: "reply", event_seq: 1, group_id: "turn", timestamp: 1,
      kind: "assistant", status: "complete", blocks: [{ type: "text", text: `${name} reply` }] }]);
    await saveTimelineSessionDetails(scope, { name });
  }
  const { screen, channel } = await enterSession(true);
  const frames = new Set<string>();
  const sample = () => {
    const list = document.querySelector(".pwa-message-list");
    frames.add(list?.querySelector(".pwa-skeleton-rows") || list?.hasAttribute("data-preparing") ? "loading"
      : list?.textContent?.match(/(Live|Review|Archive) reply/)?.[0] ?? "blank");
  };
  const observer = new MutationObserver(sample);
  try {
    sendAssistantRecord(channel, SESSION, "Live reply");
    await expect.element(screen.getByText("Live reply", { exact: true })).toBeVisible();
    sample();
    observer.observe(document.querySelector("main")!, { childList: true, subtree: true, characterData: true });
    for (const name of ["Review", "Archive"]) {
      if (width === 390) document.querySelector<HTMLButtonElement>(".pwa-session-trigger")!.click();
      await screen.getByRole("button", { name, exact: true }).click();
      await expect.element(screen.getByText(`${name} reply`, { exact: true })).toBeVisible();
    }
    expect([...frames]).toEqual(["Live reply", "Review reply", "Archive reply"]);
    expect(controlTraffic().filter(({ request }) => request.type === "read_session_history")).toHaveLength(1);
    expect(harness.channels).toHaveLength(1);
  } finally { observer.disconnect(); await screen.unmount(); }
});

test("an online handoff preserves the menu and status shell and shows the named cached target before hello", async () => {
  await page.viewport(1536, 910);
  const next = { ...slot, slot_id: OTHER_PROJECT, runtime_instance_id: CURSOR, session_id: NEW_SESSION, session_name: "Build review", created_at: 1 };
  harness.slots = [{ ...slot, session_name: "First draft", created_at: 2 }, next];
  await mergeTimelineEvents({ deviceId: DEVICE, endpointId: next.slot_id, sessionId: NEW_SESSION, leafId: null }, [{
    session_id: NEW_SESSION, leaf_id: null, event_id: "answer", event_seq: 1, group_id: "turn", timestamp: 1,
    kind: "assistant", status: "complete", blocks: [{ type: "text", text: "Target cached reply" }],
  }]);
  const screen = await renderPwa(<PwaApp />);
  let raf = 0;
  try {
    await vi.waitFor(() => expect(harness.relays[0]?.subscriptions).toContainEqual([DEVICE]));
    harness.relays[0].emit("control", { ...discovery(true), endpoints: [...discovery(true).endpoints,
      { endpoint_id: next.slot_id, runtime_instance_id: CURSOR, metadata: { name: "second", working: true } }] });
    const first = await waitForHello();
    readySession(first, true);
    const id = first.frames.find(frame => frame.type === "session_status_subscribe")!.id;
    first.emit({ protocol_version: 3, type: "session_status", target_channel_id: first.channelId, session_id: SESSION, leaf_id: null,
      subscription_id: id, in_reply_to: id, status: { context: null, usage: { input: 111, output: 12, cache_read: 0, cache_write: 0,
        cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null }, branch: "synthetic", extensions: [] } });
    sendAssistantRecord(first, SESSION, "Source conversation");
    await expect.element(screen.getByText("Source conversation", { exact: true })).toBeVisible();
    const card = document.querySelector<HTMLElement>(".pwa-session-status-card")!;
    const usageToggle = screen.getByRole("button", { name: /^Usage/ });
    await expect.element(usageToggle).toHaveAttribute("aria-expanded", "false");
    await usageToggle.click();
    await expect.element(screen.getByText("111", { exact: true })).toBeVisible();
    const box = card.querySelector<HTMLElement>(".pwa-status-size")!;
    const body = card.querySelector<HTMLElement>(".pwa-status-body")!;
    // 展开用量时外壳逐帧贴合明细；等内部折叠也结束，再取切换前的稳定高度。
    await expect.poll(() => box.style.height && !box.getAnimations({ subtree: true }).some(animation => animation instanceof CSSTransition)
      && box.clientHeight === body.clientHeight).toBe(true);
    const height = card.getBoundingClientRect().height;
    const row = screen.getByRole("button", { name: next.session_name, exact: true });
    const frames = new Set<string>();
    const sample = () => {
      const menu = row.query()?.parentElement?.querySelector('[data-testid="chat-session-menu"]');
      const text = document.querySelector(".pwa-message-list")?.textContent ?? "";
      const source = text.includes("Source conversation");
      const title = document.querySelector(".pwa-title-bar-heading")?.textContent ?? "";
      const target = title.startsWith(next.session_name) && text.includes("Target cached reply")
        && !card.textContent?.includes("111") && !card.querySelector('[role="status"]');
      frames.add([menu?.getAttribute("aria-label"), card.getBoundingClientRect().height, source ? "source" : target ? "target" : "invalid"].join(":"));
    };
    const observe = () => { sample(); raf = requestAnimationFrame(observe); };
    observe();
    await row.click();
    await waitForHello(1);
    cancelAnimationFrame(raf);
    sample();
    expect(frames).toEqual(new Set([`Session actions:${height}:source`, `Session actions:${height}:target`]));
    expect(first.closed).toBe(false);
    expect(card.querySelector('[role="status"]')).toBeNull();
    expect(card.getBoundingClientRect().height).toBe(height);
    harness.relays[0].emit("control", { type: "device_offline", device_id: DEVICE, control_runtime_id: CONTROL });
    await expect.poll(() => harness.channels[1].closed).toBe(true);
    expect(card.querySelector('[role="status"]')).toBeNull();
    expect(document.querySelector(".pwa-chat-title-status")).toBeNull();
    // 未确认过状态的目标断线后可以收成空壳，不沿用来源会话的内容或高度。
    expect(document.querySelector(".pwa-session-status-card")).toBe(card);
    expect(card.textContent).not.toContain("111");
    await expect.poll(() => box.getAnimations().length).toBe(0);
  } finally { cancelAnimationFrame(raf); await screen.unmount(); }
});

test.each(["slow", "fast"] as const)("switching between loading sessions gives B its own skeleton timing (%s)", async (mode) => {
  const screen = await renderPwa(<PwaApp />);
  const nextName = "Other session";
  const nextRow = screen.getByRole("button", { name: nextName, exact: true });
  const nextTitle = screen.getByRole("heading", { name: nextName, exact: true });
  const empty = screen.getByRole("heading", { name: "Start a new session", exact: true });
  const skeletonRows = () => [...document.querySelectorAll(".pwa-skeleton-rows .pwa-skeleton")].filter(row => {
    const { width, height } = row.getBoundingClientRect();
    return width > 0 && height > 0;
  }).length;
  const advance = (ms: number) => flushSync(() => vi.advanceTimersByTime(ms));
  try {
    await discoverDevice(true);
    const channel = await waitForHello();
    harness.relays[0].emit("control", { type: "endpoint_upserted", device_id: DEVICE, control_runtime_id: CONTROL,
      endpoint: { endpoint_id: crypto.randomUUID(), runtime_instance_id: crypto.randomUUID(), metadata: { name: nextName } } });
    await expect.element(nextRow).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Demo", exact: true })).toBeVisible();
    await expect.poll(skeletonRows).toBe(3);
    const list = document.querySelector(".pwa-message-list")!;

    // 先观察到 A 的真实骨架，再固定 B 的计时；把真实退场动画推进到接管帧。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    flushSync(() => (nextRow.element() as HTMLButtonElement).click());
    const outgoing = list.getAnimations().at(-1)!;
    outgoing.finish();
    // Vitest 的轮询也会推进假时钟，等待握手时不消耗 B 的 300ms。
    await expect.poll(() => harness.channels[1]?.frames.some(frame => frame.type === "session_hello"), { interval: 0 }).toBe(true);
    expect(channel.closed).toBe(true);
    const nextChannel = harness.channels[1];
    expect(nextTitle.query()).not.toBeNull();
    expect(document.querySelector(".pwa-message-list")).toBe(list);
    expect(list.querySelector(".pwa-skeleton-rows")).not.toBeNull();
    expect(skeletonRows()).toBe(0);

    advance(mode === "slow" ? 299 : 100);
    expect(skeletonRows()).toBe(0);
    if (mode === "slow") {
      advance(1);
      expect(skeletonRows(), "B has its own visible skeleton after 300 ms").toBe(3);
    }
    flushSync(() => readySession(nextChannel, true, NEW_SESSION));
    if (mode === "slow") {
      advance(499);
      expect(skeletonRows()).toBe(3);
      expect(empty.query()).toBeNull();
      advance(1);
    } else {
      expect(empty.query()).not.toBeNull();
      advance(500);
    }
    expect(skeletonRows()).toBe(0);
    expect(empty.query()).not.toBeNull();
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test("endpoint removal never opens another session implicitly", async () => {
  const { screen, channel } = await enterSession();
  try {
    const relay = harness.relays[0];
    const otherSlot = "88888888-8888-4888-8888-888888888888";
    const otherRuntime = "99999999-9999-4999-8999-999999999999";
    const otherSession = screen.getByRole("button", { name: "Other session", exact: true });
    const addOther = () => relay.emit("control", { type: "endpoint_upserted", device_id: DEVICE, control_runtime_id: CONTROL, endpoint: { endpoint_id: otherSlot, runtime_instance_id: otherRuntime, metadata: { name: "Other session" } } });
    addOther();
    await expect.element(otherSession).toBeVisible();
    relay.emit("control", { type: "endpoint_removed", device_id: DEVICE, control_runtime_id: CONTROL, endpoint_id: otherSlot, runtime_instance_id: otherRuntime });
    await expect.element(otherSession).not.toBeInTheDocument();
    expect(channel.closed).toBe(false);
    await expect.element(screen.getByPlaceholder("Message your agent…")).toBeVisible();
    addOther();
    await expect.element(otherSession).toBeVisible();
    relay.emit("control", { type: "endpoint_removed", device_id: DEVICE, control_runtime_id: CONTROL, endpoint_id: SLOT, runtime_instance_id: RUNTIME });
    await vi.waitFor(() => expect(channel.closed).toBe(true));
    await expect.element(otherSession).toBeVisible();
    await expect.element(otherSession).not.toHaveAttribute("aria-current", "true");
    expect(harness.channels).toHaveLength(1);
    expect(channel.frames.filter((frame) => frame.type === "session_hello")).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test.each(["silent", "unsupported_type"] as const)("a %s legacy retry subscription still sends normal text without queue snapshots", async (result) => {
  const { screen, channel } = await enterSession();
  try {
    const [subscription] = retrySubscriptions(channel);
    if (result === "unsupported_type") channel.emit({ protocol_version: 3, type: "protocol_error", target_channel_id: channel.channelId, in_reply_to: subscription.id, code: result, message: "private subscription failure" });
    await screen.getByPlaceholder("Message your agent…").fill("hello minimal worker");
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    const sent = channel.frames.find((frame) => frame.type === "user_message");
    expect(sent?.type).toBe("user_message");
    if (!sent || sent.type !== "user_message") throw new Error("missing user_message");
    expect(sent).not.toHaveProperty("streaming_behavior");
    channel.emit({ protocol_version: 3, type: "user_message_status", target_channel_id: channel.channelId, in_reply_to: sent.id, session_id: SESSION, leaf_id: null, client_request_id: sent.client_request_id, status: "unknown_delivery" });
    await expect.element(screen.getByText("Not confirmed", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Cancel retry", exact: true })).not.toBeInTheDocument();
    expect(document.querySelector(".pwa-status-error")).toBeNull();
    expect(channel.frames.some((frame) => ["list_models", "ping", "session_status_request", "attachment_capabilities_request", "user_message_status_request"].includes(frame.type))).toBe(false);
    const db = await openPwaDatabase();
    expect(await db.events.count()).toBe(0);
  } finally { await screen.unmount(); }
});

test("shows basic controls only after this session confirms the legacy capability", async () => {
  const screen = await renderPwa(<PwaApp />);
  const panel = minimalControls(screen);
  try {
    await discoverDevice(true);
    const channel = await waitForHello();
    await expect.element(panel).not.toBeInTheDocument();
    readySession(channel, false, SESSION, "unrelated-request");
    await expect.element(panel).not.toBeInTheDocument();
    readySession(channel, false);
    await expect.element(panel).toBeVisible();

    const newSession = "88888888-8888-4888-8888-888888888888";
    channel.emit({ protocol_version: 3, type: "bye", session_id: SESSION, leaf_id: null, reason: "session_replaced" });
    await vi.waitFor(() => expect(harness.channels).toHaveLength(2));
    const replacement = harness.channels[1];
    await expect.element(panel).not.toBeInTheDocument();
    readySession(channel, false, newSession, replacement.frames.find((frame) => frame.type === "session_hello")!.id);
    await expect.element(panel).not.toBeInTheDocument();
    readySession(replacement, true, newSession);
    await expect.element(screen.getByRole("button", { name: "Pi commands", exact: true })).toBeEnabled();
    await expect.element(panel).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test.each(["network offline", "Relay retrying"] as const)("hides basic controls during %s without losing the draft", async (failure) => {
  const { screen, channel } = await enterSession();
  const panel = minimalControls(screen);
  const input = screen.getByPlaceholder("Message your agent…");
  const send = screen.getByRole("button", { name: "Send message", exact: true });
  try {
    await expect.element(panel).toBeVisible();
    await input.fill("Keep the draft while disconnected");
    await expect.element(send).toBeEnabled();
    if (failure === "network offline") window.dispatchEvent(new Event("offline"));
    else harness.relays[0].close();
    await vi.waitFor(() => expect(channel.closed).toBe(true));
    await expect.element(send).toBeDisabled();
    await expect.element(input).toHaveValue("Keep the draft while disconnected");
    await expect.element(panel).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test.each([1280, 320])("aligns basic controls with the composer and keeps 44px targets at %ipx", async (width) => {
  await page.viewport(width, 844);
  const { screen } = await enterSession();
  const panel = minimalControls(screen);
  try {
    await expect.element(panel).toBeVisible();
    const bounds = panel.element().getBoundingClientRect();
    const composer = document.querySelector(".pwa-composer-card")!.getBoundingClientRect();
    expect(bounds.left).toBeCloseTo(composer.left, 0);
    expect(bounds.right).toBeCloseTo(composer.right, 0);
    for (const control of panel.element().querySelectorAll("input, button")) {
      const target = control.getBoundingClientRect();
      expect(target.height).toBeGreaterThanOrEqual(44);
      expect(target.width).toBeGreaterThanOrEqual(44);
      expect(target.left).toBeGreaterThan(bounds.left);
      expect(target.right).toBeLessThan(bounds.right);
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  } finally { await screen.unmount(); }
});

test("model input reflects only correlated action_ok and reports protocol failure", async () => {
  const { screen, channel } = await enterSession();
  try {
    await screen.getByLabelText("Provider", { exact: true }).fill("local");
    await screen.getByLabelText("Model ID", { exact: true }).fill("demo");
    await screen.getByRole("button", { name: "Set model", exact: true }).click();
    const request = channel.frames.find((frame) => frame.type === "model_set")!;
    channel.emit({ protocol_version: 3, type: "action_ok", target_channel_id: channel.channelId, in_reply_to: "unrelated", action: "model_set", thinking_level: "off", model: { provider: "local", id: "wrong", name: "Wrong", reasoning: false, context_window: 1000, vision: false } });
    await expect.element(screen.getByText("Waiting for the model result…", { exact: true })).toBeVisible();
    channel.emit({ protocol_version: 3, type: "action_ok", target_channel_id: channel.channelId, in_reply_to: request.id, action: "model_set", thinking_level: "off", model: { provider: "local", id: "demo", name: "Demo", reasoning: false, context_window: 1000, vision: false } });
    await expect.element(screen.getByText("Model updated: local / demo", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Set model", exact: true }).click();
    const failed = channel.frames.filter((frame) => frame.type === "model_set").at(-1)!;
    channel.emit({ protocol_version: 3, type: "protocol_error", target_channel_id: channel.channelId, in_reply_to: failed.id, code: "invalid_message", message: "private host error" });
    await expect.element(screen.getByText("Model setting failed. Check provider and model_id.", { exact: true })).toBeVisible();
    expect(document.body.textContent).not.toContain("private host error");
  } finally { await screen.unmount(); }
});

test("ping requires matching channel and request and releases on device offline", async () => {
  const { screen, channel } = await enterSession();
  try {
    await screen.getByRole("button", { name: "Check connection", exact: true }).click();
    const ping = channel.frames.find((frame) => frame.type === "ping")!;
    channel.emit({ protocol_version: 3, type: "pong", target_channel_id: "wrong_channel", in_reply_to: ping.id });
    channel.emit({ protocol_version: 3, type: "pong", target_channel_id: channel.channelId, in_reply_to: "wrong_request" });
    await expect.element(screen.getByText("Waiting for Pong…", { exact: true })).toBeVisible();
    channel.emit({ protocol_version: 3, type: "pong", target_channel_id: channel.channelId, in_reply_to: ping.id });
    await expect.element(screen.getByText("Pong received from this session.", { exact: true })).toBeVisible();
    harness.relays[0].emit("control", { type: "device_offline", device_id: DEVICE, control_runtime_id: CONTROL });
    await vi.waitFor(() => expect(channel.closed).toBe(true));
    await expect.element(screen.getByRole("button", { name: /^All computers/ })).toHaveTextContent("0/1 online");
    expect(await (await openPwaDatabase()).devices.count()).toBe(1);
  } finally { await screen.unmount(); }
});

test("control runtime replacement rebuilds the client and ignores stale offline", async () => {
  const screen = await mountNewWorkspace();
  try {
    const relay = harness.relays[0];
    const replacement = "88888888-8888-4888-8888-888888888888";
    relay.emit("control", discovery(false, replacement));
    await vi.waitFor(() => expect(relay.routes.some((route) => route.target.kind === "control" && route.target.control_runtime_id === replacement)).toBe(true));
    relay.emit("control", { type: "device_offline", device_id: DEVICE, control_runtime_id: CONTROL });
    await waitForNewTarget(screen);
  } finally { await screen.unmount(); }
});

test("the target menu paginates projects and choosing one does not start a worker", async () => {
  harness.paginate = true;
  const screen = await mountNewWorkspace();
  try {
    await screen.getByTestId("chat-target-project").click();
    await screen.getByTestId("chat-more-projects").click();
    await vi.waitFor(() => expect(controlTraffic().some(({ request }) => request.type === "list_projects" && request.cursor === CURSOR)).toBe(true));
    await screen.getByTestId("chat-project").click();
    await waitForNewTarget(screen);
    expect(harness.channels).toHaveLength(0);
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
  } finally { await screen.unmount(); }
});

test.each([1536, 390])("status previews the current new session default without starting a worker at %ipx", async width => {
  await page.viewport(width, 910);
  harness.extraProject = true;
  const screen = await mountNewWorkspace();
  const mobile = width < 768;
  const surface = screen.getByRole(mobile ? "dialog" : "complementary", { name: "Session status", exact: true });
  const trigger = screen.getByRole("button", { name: "Session status", exact: true });
  const show = async () => { if (mobile) await trigger.click(); };
  const hide = async () => {
    if (!mobile) return;
    await userEvent.keyboard("{Escape}");
    await expect.element(surface).not.toBeInTheDocument();
  };
  try {
    await expectLaunchPreset(screen, ALPHA, "medium");
    await show();
    await expect.element(surface.getByText(ALPHA.name, { exact: true })).toBeVisible();
    await expect.element(surface.getByText("medium", { exact: true })).toBeVisible();
    await expect.element(surface.getByRole("button", { name: /^(Context|Usage)/ })).not.toBeInTheDocument();
    expect(surface.element().querySelector("time")).toBeNull();
    await hide();

    harness.deferLaunchInspect = true;
    await screen.getByTestId("chat-target-project").click();
    await screen.getByTestId("chat-project").filter({ hasText: "Other project" }).click();
    const { route, request } = await waitForControl(({ request }) => request.type === "inspect_project_launch" && request.project_id === OTHER_PROJECT);
    if (mobile) await expect.element(trigger).not.toBeInTheDocument();
    else await expect.element(surface).toBeVisible();
    await expect.element(surface.getByText(ALPHA.name, { exact: true })).not.toBeInTheDocument();
    await expect.element(surface.getByText("medium", { exact: true })).not.toBeInTheDocument();
    replyControl(harness.relays[0], route, { control_version: CONTROL_VERSION, type: "inspect_project_launch_result", in_reply_to: request.request_id,
      target_channel_id: request.channel_id, status: "ok", result: { default_model: GAMMA_LAUNCH, thinking_level: "high", has_commands: true } });
    await show();
    await expect.element(surface.getByText(GAMMA.name, { exact: true })).toBeVisible();
    await expect.element(surface.getByText("high", { exact: true })).toBeVisible();
    await hide();
    await expectLaunchPreset(screen, GAMMA, "high");
    const requests = controlTraffic().map(({ request }) => request.type);
    expect(requests.filter(type => type === "inspect_project_launch")).toHaveLength(2);
    expect(requests.filter(type => type === "list_project_models" || type === "start_slot" || type === "resume_slot")).toEqual([]);
    expect(harness.channels).toHaveLength(0);
  } finally { await screen.unmount(); }
});

function publishTestBalance({ route, request }: ControlTicket, balance: number) {
  if (request.type !== "provider_manage" || request.operation.kind !== "quotas") throw new Error("Expected a quota request");
  const relay = harness.relays[0];
  const head = { type: "provider_quota" as const, control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
    project_id: request.project_id, group_id: request.operation.groupId, subscription_id: request.operation.subscriptionId };
  const emit = (sequence: number, update: ProviderQuotaEvent["update"]) => relay.emit("route", {
    ...route, target_owner_id: relay.ownerId, delivery_id: `delivery_${crypto.randomUUID()}`, ct: encodeControlEvent({ ...head, sequence, update }),
  });
  emit(1, { kind: "reset", ids: [MODEL_SOURCE] });
  emit(2, { kind: "item", refreshing: false, entry: { id: MODEL_SOURCE, name: "Test wallet", value: { kind: "deepseek", balances: [{ currency: "USD", balance }] } } });
}

test('a saved default may preview its group balance before inspection without subscribing or starting a worker', async () => {
  await page.viewport(1600, 900);
  const preview = { default_model: MANAGED_ALPHA, thinking_level: 'medium' as const, has_commands: true, provider_selection: MODEL_SELECTION,
    project_default: { groupId: MODEL_GROUP, provider: 'pm', modelId: MANAGED_ALPHA.id, thinkingLevel: 'medium' as const } };
  const db = getPwaDatabase();
  const { pairedAt } = (await db.devices.get(makePwaDeviceId(DEVICE)))!;
  await storePreview(previewKey(DEVICE, PROJECT, pairedAt), preview);
  const batch = displayOrder();
  await db.settings.put({ key: projectQuotaPrefix(DEVICE, pairedAt, PROJECT) + MODEL_GROUP, value: JSON.stringify({ generation: crypto.randomUUID(),
    snapshot: { projectId: PROJECT, groupId: MODEL_GROUP, batch, rows: [{ id: MODEL_SOURCE, successBatch: batch, order: displayOrder(),
      entry: { id: MODEL_SOURCE, name: 'Test wallet', value: { kind: 'deepseek', balances: [{ currency: 'USD', balance: 60 }] } } }] } }) });
  harness.deferLaunchInspect = true;
  const screen = await mountNewWorkspace();
  try {
    const card = screen.getByRole('complementary', { name: 'Session status' });
    const { route, request } = await waitForControl(({ request }) => request.type === 'inspect_project_launch');
    await expect.element(card.getByText('60.00 USD')).toBeVisible();
    expect(controlTraffic().some(({ request }) => request.type === 'provider_manage')).toBe(false);
    replyControl(harness.relays[0], route, { control_version: CONTROL_VERSION, type: 'inspect_project_launch_result', in_reply_to: request.request_id,
      target_channel_id: request.channel_id, status: 'ok', result: preview });
    const ticket = await waitForControl(({ request }) => request.type === 'provider_manage' && request.operation.kind === 'quotas');
    await expect.element(card.getByText('60.00 USD')).toBeVisible();
    publishTestBalance(ticket, 55);
    await expect.element(card.getByText('55.00 USD')).toBeVisible();
    expect(await db.sessions.count()).toBe(0);
    expect(harness.channels).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test('a fresh offline app restores the last live status, extensions, channel and wallet from its own row', async () => {
  await page.viewport(1600, 900);
  const { screen, channel } = await enterSession(true);
  const key = makeTimelineScopeId({ deviceId: DEVICE, endpointId: SLOT, sessionId: SESSION });
  try {
    withdrawRecords(channel);
    const subscription = channel.frames.find(frame => frame.type === 'session_status_subscribe')!;
    channel.emit({ protocol_version: 3, type: 'session_status', target_channel_id: channel.channelId, session_id: SESSION, leaf_id: null,
      subscription_id: subscription.id, in_reply_to: subscription.id, status: { model: MANAGED_ALPHA_WIRE, thinking_level: 'high',
        context: null, usage: { input: 237, output: 31, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null },
        provider_binding: { groupId: MODEL_GROUP, groupName: 'Example group', channel: 'Example API', imageAccount: 'Demo images', stale: false },
        branch: 'feat/restore', extensions: [{ key: 'private-key-id', label: 'Progress', text: '3 / 5' }] } });
    publishTestBalance(await waitForControl(({ request }) => request.type === 'provider_manage' && request.operation.kind === 'quotas'), 100);
    await expect.poll(() => getPwaDatabase().sessions.get(key)).toMatchObject({ lastStatus: { branch: 'feat/restore' },
      quotaSnapshot: { rows: [{ entry: { value: { balances: [{ balance: 100 }] } } }] } });
  } finally { await screen.unmount(); }
  const offline = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
  const reopened = await renderPwa(<PwaApp />);
  try {
    const card = reopened.getByRole('complementary', { name: 'Session status' });
    for (const value of ['3 / 5', 'Example group', 'Example API', 'Demo images', 'feat/restore', '100.00 USD']) await expect.element(card.getByText(value, { exact: true })).toBeVisible();
    await expect.element(reopened.getByRole('button', { name: /Model and thinking settings, current Alpha.*high.*channel Example API/i })).toBeDisabled();
    expect(harness.channels).toHaveLength(1);
  } finally { await reopened.unmount(); offline.mockRestore(); }
});

test("desktop launch status keeps its preview and quota lease until live status takes over", async () => {
  await page.viewport(1600, 900);
  harness.deferStart = true;
  const groupName = "Daily development";
  const previewChannel = "Draft API";
  const imageAccount = "Draft images";
  const previewBranch = "draft-branch";
  const firstBalance = "7.50 USD";
  const text = "Send with a known launch preview";
  harness.launchPreview = { default_model: { ...MANAGED_ALPHA, channel: { kind: "api_key", name: previewChannel } },
    thinking_level: "medium", has_commands: true, provider_selection: MODEL_SELECTION,
    project_default: { groupId: MODEL_GROUP, provider: "pm", modelId: MANAGED_ALPHA.id, thinkingLevel: "medium" },
    branch: previewBranch, provider_preview: { groupName, imageAccount } };
  const screen = await mountNewWorkspace();
  const surface = screen.getByRole("complementary", { name: "Session status", exact: true });
  const matchesQuota = (action: "subscribe" | "refresh", groupId?: string) => ({ request }: ControlTicket) =>
    request.type === "provider_manage" && request.operation.kind === "quotas" && request.operation.action === action
    && (!groupId || request.operation.groupId === groupId);
  const subscriptions = () => controlTraffic().filter(matchesQuota("subscribe"));
  const expectPreview = async () => {
    for (const value of [MANAGED_ALPHA.name, "medium", groupName, imageAccount, firstBalance]) {
      await expect.element(surface.getByText(value, { exact: true })).toBeVisible();
    }
    await expect.element(surface.getByText(/Draft API/)).toBeVisible();
    await expect.element(surface).toHaveTextContent(previewBranch);
    expect(surface.element().querySelector("time")).toBeNull();
    expect(subscriptions()).toHaveLength(1);
    expect(controlTraffic().filter(matchesQuota("refresh"))).toHaveLength(0);
  };
  let observer: MutationObserver | undefined;
  try {
    const originalQuota = await waitForControl(matchesQuota("subscribe", MODEL_GROUP));
    expect(originalQuota.request).toMatchObject({ project_id: PROJECT });
    publishTestBalance(originalQuota, 7.5);
    await expectPreview();
    expect(controlTraffic().filter(({ request }) => request.type === "list_project_models" || request.type === "start_slot")).toEqual([]);
    expect(harness.channels).toHaveLength(0);

    const card = surface.element();
    const gaps: string[] = [];
    observer = new MutationObserver(() => {
      const content = card.textContent ?? "";
      if (!card.isConnected || ![MANAGED_ALPHA.name, "medium", groupName, previewBranch, firstBalance].every(value => content.includes(value))) gaps.push(content);
    });
    observer.observe(card.parentElement!, { childList: true, subtree: true, characterData: true });
    await screen.getByTestId("chat-first-input").fill(text);
    await screen.getByTestId("chat-first-send").click();
    const { route, request } = await waitForControl(({ request }) => request.type === "start_slot");
    await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    await expectPreview();

    harness.slots = [slot];
    const relay = harness.relays[0];
    relay.emit("control", discovery(true));
    replyControl(relay, route, { type: "start_slot_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "ok", result: { operation: "start_slot", slot } });
    const channel = await waitForHello();
    readySession(channel, true);
    const initial = await firstModelsRequest(channel);
    replyModels(channel, initial.id, MANAGED_ALPHA_WIRE, "medium", MANAGED_ALPHA.available_thinking_levels, {
      models: [MANAGED_ALPHA_LISTED], provider_binding: { groupId: MODEL_GROUP, groupName, channel: previewChannel, imageAccount, stale: false },
    });
    await vi.waitFor(() => expect(sentUserMessages(channel)).toEqual([expect.objectContaining({ text })]));
    const [sent] = sentUserMessages(channel);
    channel.emit({ protocol_version: 3, type: "user_message_status", target_channel_id: channel.channelId, in_reply_to: sent.id,
      session_id: SESSION, leaf_id: null, client_request_id: sent.client_request_id, message_id: "preview-first-message", group_id: "preview-turn", status: "committed" });
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).not.toHaveAttribute("readonly");
    await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    await expectPreview();
    observer.disconnect();
    expect(gaps).toEqual([]);

    const findLease = () => channel.frames.findLast(frame => frame.type === "session_status_subscribe");
    await vi.waitFor(() => expect(findLease()).toBeDefined());
    const lease = findLease()!;
    const liveStatus = (branch: string, provider_binding: ProviderBinding, first = false) => channel.emit({
      protocol_version: 3, type: "session_status", target_channel_id: channel.channelId, session_id: SESSION, leaf_id: null,
      subscription_id: lease.id, ...(first ? { in_reply_to: lease.id } : {}),
      status: { model: { ...BETA, provider: "pm" }, thinking_level: "off", branch, context: null, extensions: [], provider_binding,
        usage: { input: 10, output: 2, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null } },
    });
    const confirmLiveStatus = async (branch: string, binding: ProviderBinding, first = false) => {
      const count = modelLists(channel).length;
      liveStatus(branch, binding, first);
      await vi.waitFor(() => expect(modelLists(channel)).toHaveLength(count + 1));
      const request = modelLists(channel).at(-1)!;
      expect(request).toMatchObject(modelRequestScope(channel));
      const current: WireModel = { ...BETA, provider: "pm" };
      replyModels(channel, request.id, current, "off", ["off"], { models: [{ ...current, available_thinking_levels: ["off"] }], provider_binding: binding });
    };
    await confirmLiveStatus("live-branch", { groupId: MODEL_GROUP, groupName, channel: "Live API", stale: false }, true);
    await expect.element(surface.getByText(BETA.name, { exact: true })).toBeVisible();
    const key = makeTimelineScopeId({ deviceId: DEVICE, endpointId: SLOT, sessionId: SESSION });
    const read = () => getPwaDatabase().sessions.get(key);
    await expect.poll(read).toMatchObject({ model: BETA.name, modelDisplay: { binding: { channel: 'Live API' } },
      quotaSnapshot: { groupId: MODEL_GROUP, rows: [{ entry: { value: { balances: [{ balance: 7.5 }] } } }] } });
    await expect.element(screen.getByRole('button', { name: /Model and thinking settings, current Beta.*channel Live API/i })).toBeVisible();
    await expect.element(surface.getByText("off", { exact: true })).toBeVisible();
    await expect.element(surface).toHaveTextContent("live-branch");
    await expect.element(surface).not.toHaveTextContent(previewBranch);
    await expect.element(surface).not.toHaveTextContent(imageAccount);
    await expect.poll(() => surface.element().querySelector("time")?.dateTime).toBeTruthy();
    await expect.element(surface.getByText(firstBalance, { exact: true })).toBeVisible();
    expect(surface.element()).toBe(card);
    expect(subscriptions()).toHaveLength(1);

    const nextGroupId = crypto.randomUUID();
    await confirmLiveStatus("updated-branch", { groupId: nextGroupId, groupName: "Release team", channel: "Release API", stale: false });
    const nextQuota = await waitForControl(matchesQuota("subscribe", nextGroupId));
    await expect.element(surface.getByText("Release team", { exact: true })).toBeVisible();
    await expect.element(surface).not.toHaveTextContent(firstBalance);
    publishTestBalance(nextQuota, 16);
    await expect.element(surface.getByText("16.00 USD", { exact: true })).toBeVisible();
    expect(controlTraffic().filter(matchesQuota("refresh"))).toHaveLength(0);
    await surface.getByRole("button", { name: "Refresh quotas", exact: true }).click();
    await waitForControl(matchesQuota("refresh", nextGroupId));
    expect(controlTraffic().filter(matchesQuota("refresh"))).toHaveLength(1);
    expect(subscriptions()).toHaveLength(2);

    relay.emit("control", { type: "device_offline", device_id: DEVICE, control_runtime_id: CONTROL });
    await vi.waitFor(() => expect(channel.closed).toBe(true));
    await expect.element(surface).toHaveTextContent("updated-branch");
    for (const old of [previewBranch, previewChannel, groupName, firstBalance]) await expect.element(surface).not.toHaveTextContent(old);
    await expect.element(surface).toHaveTextContent("16.00 USD");
    await expect.poll(read).toMatchObject({ quotaSnapshot: { groupId: nextGroupId, rows: [{ entry: { value: { balances: [{ balance: 16 }] } } }] } });
  } finally { observer?.disconnect(); await screen.unmount(); }
});

test("launch catalog appends model pages and replaces them after invalid_cursor", async () => {
  harness.deferModelPages = true;
  const screen = await mountNewWorkspace();
  try {
    await expectLaunchPreset(screen, ALPHA, "medium");
    await showLaunchModels(screen);
    const first = await waitForControl(({ request }) => request.type === "list_project_models" && !request.cursor);
    expect(first.request).toMatchObject({ project_id: PROJECT });
    const more = screen.getByRole("button", { name: "Load more models", exact: true });
    const alpha = modelChoice(screen, ALPHA);
    const beta = modelChoice(screen, BETA);
    await expect.element(screen.getByText("Loading models…", { exact: true })).toBeVisible();
    await expect.element(alpha).not.toBeInTheDocument();
    replyModelPage(first, [ALPHA_LAUNCH], "models-two");
    await expect.element(alpha).toBeVisible();
    await more.click();
    const second = await waitForControl(({ request }) => request.type === "list_project_models" && request.cursor === "models-two");
    await expect.element(more).toBeDisabled();
    replyModelPage(second, [BETA_LAUNCH], "models-three");
    await expect.element(beta).toBeVisible();
    await expect.element(alpha).toBeVisible();
    await more.click();
    const expired = await waitForControl(({ request }) => request.type === "list_project_models" && request.cursor === "models-three");
    replyModelPage(expired, null);
    const refresh = await waitForControl(({ request }) => request.type === "list_project_models" && !request.cursor && request.request_id !== first.request.request_id);
    replyModelPage(refresh, [ALPHA_LAUNCH, GAMMA_LAUNCH]);
    await expect.element(modelChoice(screen, GAMMA)).toBeVisible();
    await expect.element(alpha).toBeVisible();
    await expect.element(beta).not.toBeInTheDocument();
    await expect.element(more).not.toBeInTheDocument();
    expect(harness.channels).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test("launch catalog preserves or clamps thinking on a model change and restores a different project's default without clearing the draft", async () => {
  harness.extraProject = true;
  harness.modelPage = { items: [ALPHA_LAUNCH, BETA_LAUNCH, GAMMA_LAUNCH, DELTA_LAUNCH] };
  const screen = await mountNewWorkspace();
  try {
    const input = screen.getByTestId("chat-first-input");
    await input.fill("Keep this draft on project change");
    addColdFiles([new File(["original"], "original.txt", { type: "text/plain" })]);
    await expectLaunchPreset(screen, ALPHA, "medium");
    await chooseHighThinking(screen);
    await expectLaunchPreset(screen, ALPHA, "high");
    await showLaunchModels(screen);
    await modelChoice(screen, GAMMA).click();
    await expectLaunchPreset(screen, GAMMA, "high");
    await expect.element(thinkingSlider(screen)).toHaveAttribute("aria-valuetext", "high");
    await expect.element(modelChoice(screen, GAMMA)).not.toBeInTheDocument();
    await showLaunchModels(screen);
    await modelChoice(screen, DELTA_LAUNCH).click();
    await expectLaunchPreset(screen, DELTA_LAUNCH, "xhigh");
    await expect.element(thinkingSlider(screen)).toHaveAttribute("aria-valuetext", "xhigh");
    await showLaunchModels(screen);
    await modelChoice(screen, GAMMA).click();
    await expectLaunchPreset(screen, GAMMA, "high");
    await showLaunchModels(screen);
    await modelChoice(screen, BETA).click();
    await expectLaunchPreset(screen, BETA, "off");
    await expect.element(modelPanel(screen)).toBeVisible();
    await expect.element(thinkingSlider(screen)).not.toBeInTheDocument();
    await expect.element(modelChoice(screen, BETA)).not.toBeInTheDocument();
    await screen.getByTestId("chat-target-project").click();
    await screen.getByTestId("chat-project").filter({ hasText: "Other project" }).click();
    await expectLaunchPreset(screen, GAMMA, "medium");
    await expect.element(input).toHaveValue("Keep this draft on project change");
    await expect.element(screen.getByRole("button", { name: "Remove original.txt", exact: true })).toBeVisible();
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
  } finally { await screen.unmount(); }
});

test("launch catalog resets overrides and drops a late model page from a replaced control runtime", async () => {
  harness.deferModelPages = true;
  const screen = await mountNewWorkspace();
  try {
    const relay = harness.relays[0];
    const replacement = "88888888-8888-4888-8888-888888888888";
    const more = screen.getByRole("button", { name: "Load more models", exact: true });
    await expectLaunchPreset(screen, ALPHA, "medium");
    await chooseHighThinking(screen);
    await expectLaunchPreset(screen, ALPHA, "high");
    await showLaunchModels(screen);
    const first = await waitForControl(({ request }) => request.type === "list_project_models" && !request.cursor);
    replyModelPage(first, [ALPHA_LAUNCH], "models-old");
    await more.click();
    const late = await waitForControl(({ request }) => request.type === "list_project_models" && request.cursor === "models-old");
    relay.emit("control", discovery(false, replacement));
    await expectLaunchPreset(screen, ALPHA, "medium");
    await showLaunchModels(screen);
    const fresh = await waitForControl(({ route, request }) => route.target.kind === "control" && route.target.control_runtime_id === replacement
      && request.type === "list_project_models" && !request.cursor);
    replyModelPage(fresh, [ALPHA_LAUNCH, GAMMA_LAUNCH]);
    const gamma = modelChoice(screen, GAMMA);
    await expect.element(gamma).toBeVisible();
    replyModelPage(late, [BETA_LAUNCH], "ignored-cursor");
    await expect.element(gamma).toBeVisible();
    await expect.element(modelChoice(screen, BETA)).not.toBeInTheDocument();
    await expect.element(more).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

function defaultSaves() {
  return controlTraffic().filter(({ request }) => request.type === "provider_manage" && request.operation.kind === "save_default");
}
function replyDefaultSave({ route, request }: ControlTicket, choice?: ProjectModelChoice) {
  const head = { control_version: CONTROL_VERSION, type: "provider_manage_result" as const, in_reply_to: request.request_id, target_channel_id: request.channel_id };
  replyControl(harness.relays[0], route, { ...head, status: "ok", result: choice ? { projectDefault: choice } : { error: "Model unavailable" } });
}

test("only a confirmed star save changes the project model, group and thinking used by a new workspace", async () => {
  const original: ProjectModelChoice = { groupId: MODEL_GROUP, provider: "pm", modelId: MANAGED_ALPHA.id, thinkingLevel: "medium" };
  const saved: ProjectModelChoice = { ...original, thinkingLevel: "high" };
  const preview = { project_default: original, provider_selection: MODEL_SELECTION, default_model: MANAGED_ALPHA, thinking_level: original.thinkingLevel, has_commands: true };
  harness.launchPreview = preview;
  harness.providerSnapshot = { ...MANAGED_SNAPSHOT, projectDefault: original };
  harness.modelPage = { items: [MANAGED_ALPHA, MANAGED_GAMMA], provider_selection: MODEL_SELECTION };
  const screen = await mountNewWorkspace();
  try {
    const panel = modelPanel(screen);
    const star = panel.getByRole("button", { name: "Set as project default", exact: true });
    const filled = panel.getByRole("button", { name: "Already the project default", exact: true });
    await expectLaunchPreset(screen, MANAGED_ALPHA, "medium");
    await showLaunchModels(screen);
    await expect.element(modelChoice(screen, MANAGED_ALPHA, "Local test API · API")).toHaveAttribute("aria-pressed", "true");
    await expect.element(filled).not.toBeInTheDocument();
    await panel.getByRole("button", { name: "Back", exact: true }).click();
    await expect.element(panel.getByRole("button", { name: "Switch group · Daily development", exact: true })).toBeVisible();
    await expect.element(filled).toHaveAttribute("aria-pressed", "true");
    await filled.click();
    expect(defaultSaves()).toHaveLength(0);

    await chooseHighThinking(screen);
    await expectLaunchPreset(screen, MANAGED_ALPHA, "high");
    expect(defaultSaves()).toHaveLength(0);
    await star.click();
    await expect.element(star).toBeDisabled();
    await expect.element(star).toHaveAttribute("aria-pressed", "false");
    await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
    await vi.waitFor(() => expect(defaultSaves()).toHaveLength(1));
    const [failed] = defaultSaves();
    expect(failed.request).toMatchObject({ project_id: PROJECT, operation: { kind: "save_default", revision: MODEL_REVISION, choice: saved } });
    replyDefaultSave(failed);
    await expect.element(screen.getByText("Could not save. Check the model and try again.", { exact: true })).toBeVisible();
    await expect.element(star).toHaveAttribute("aria-pressed", "false");
    await stepThinking(screen, "ArrowLeft");
    await expect.element(filled).toHaveAttribute("aria-pressed", "true");

    await chooseHighThinking(screen);
    await star.click();
    await vi.waitFor(() => expect(defaultSaves()).toHaveLength(2));
    const [, confirmed] = defaultSaves();
    expect(confirmed.request).toMatchObject({ project_id: PROJECT, operation: { kind: "save_default", revision: MODEL_REVISION, choice: saved } });
    harness.providerSnapshot = { ...MANAGED_SNAPSHOT, projectDefault: saved };
    harness.launchPreview = { ...preview, project_default: saved, thinking_level: saved.thinkingLevel };
    replyDefaultSave(confirmed, saved);
    await expect.element(filled).toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Project default saved", { exact: true })).toBeVisible();
    expect(harness.channels).toHaveLength(0);
  } finally { await screen.unmount(); }

  const other = await renderPwa(<PwaApp />);
  const text = "Use the saved project choice";
  try {
    await vi.waitFor(() => expect(harness.relays[1]?.subscriptions).toContainEqual([DEVICE]));
    const relay = harness.relays[1];
    relay.emit("control", discovery(false));
    await vi.waitFor(() => expect(controlTraffic(relay).some(({ request }) => request.type === "inspect_project_launch" && request.project_id === PROJECT)).toBe(true));
    await expectLaunchPreset(other, MANAGED_ALPHA, "high");
    await other.getByTestId("chat-first-input").fill(text);
    await other.getByTestId("chat-first-send").click();
    await vi.waitFor(() => expect(controlTraffic(relay).find(({ request }) => request.type === "start_slot")?.request)
      .toMatchObject({ project_id: PROJECT, expected_default: saved, provider_selection: MODEL_SELECTION }));
    expect(controlTraffic(relay).find(({ request }) => request.type === "start_slot")?.request).not.toHaveProperty("model_choice");
    harness.slots = [slot]; relay.emit("control", discovery(true));
    const channel = await waitForHello();
    readySession(channel, true);
    const initial = await firstModelsRequest(channel);
    expect(launchHandoffFrames(channel)).toHaveLength(0);
    replyModels(channel, initial.id, MANAGED_ALPHA_WIRE, "high", MANAGED_ALPHA.available_thinking_levels, {
      models: [MANAGED_ALPHA_LISTED], provider_binding: { groupId: MODEL_GROUP, channel: "Local test API", stale: false },
    });
    await vi.waitFor(() => expect(launchHandoffFrames(channel)).toEqual([expect.objectContaining({ type: "user_message", text })]));
    expect(launchWrites(channel)).toHaveLength(0);
  } finally { await other.unmount(); }
});

test("an unavailable project default blocks first send and restores the hidden draft when manually replaced", async () => {
  harness.deferLaunchInspect = true;
  harness.providerSnapshot = MANAGED_SNAPSHOT;
  harness.modelPage = { items: [MANAGED_GAMMA], provider_selection: MODEL_SELECTION };
  const screen = await mountNewWorkspace();
  const text = "Keep the draft across an unavailable default";
  try {
    const input = screen.getByTestId("chat-first-input");
    const send = screen.getByTestId("chat-first-send");
    await input.fill(text);
    await expect.element(send).toBeEnabled();
    const { request, route } = await waitForControl(({ request }) => request.type === "inspect_project_launch");
    const choice: ProjectModelChoice = { groupId: MODEL_GROUP, provider: "pm", modelId: MANAGED_ALPHA.id, thinkingLevel: "high" };
    replyControl(harness.relays[0], route, { control_version: CONTROL_VERSION, type: "inspect_project_launch_result", in_reply_to: request.request_id,
      target_channel_id: request.channel_id, status: "ok", result: { default_unavailable: true, project_default: choice, provider_selection: MODEL_SELECTION, has_commands: true } });
    const warning = screen.getByText("Default model unavailable. Choose another model.", { exact: true });
    await expect.element(warning).toBeVisible();
    const tray = document.querySelector(".pwa-chat-target-tray-slot")!;
    expect(warning.element().closest(".pwa-composer-hint")!.getBoundingClientRect().bottom).toBeLessThanOrEqual(tray.getBoundingClientRect().top);
    await expect.element(input).not.toBeVisible();
    await expect.element(input).toHaveAttribute("readonly");
    await expect.element(input).toHaveValue("");
    await expect.element(send).toBeDisabled();
    (send.element() as HTMLButtonElement).click();
    input.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    (input.element() as HTMLTextAreaElement).form!.requestSubmit();
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);

    await expectModelChip(screen, MANAGED_ALPHA.id, null);
    await modelSettings(screen).click();
    const panel = modelPanel(screen);
    await expect.element(panel.getByRole("button", { name: /^alpha Default model unavailable/ })).toBeDisabled();
    await expect.element(panel.getByRole("button", { name: "Set as project default", exact: true })).not.toBeInTheDocument();
    await expect.element(thinkingSlider(screen)).not.toBeInTheDocument();
    await modelChoice(screen, MANAGED_GAMMA, "Local test API · API").click();
    await expectLaunchPreset(screen, MANAGED_GAMMA, "high");
    await expect.element(input).toHaveValue(text);
    await expect.element(input).not.toHaveAttribute("readonly");
    await expect.element(send).toBeEnabled();
    await expect.element(screen.getByText("Default model unavailable. Choose another model.", { exact: true })).not.toBeInTheDocument();
    await expect.element(thinkingSlider(screen)).toHaveAttribute("aria-valuetext", "high");
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
    expect(defaultSaves()).toHaveLength(0);
    expect(harness.channels).toHaveLength(0);

    await send.click();
    const start = await waitForControl(({ request }) => request.type === "start_slot");
    expect(start.request).toMatchObject({ project_id: PROJECT, provider_selection: MODEL_SELECTION,
      model_choice: { groupId: MODEL_GROUP, provider: "pm", modelId: MANAGED_GAMMA.id, thinkingLevel: "high" } });
    expect(start.request).not.toHaveProperty("expected_default");
    expect(defaultSaves()).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test.each(['draft only', 'save replacement'] as const)('an invalid default can be reselected on its current authorized line (%s)', async mode => {
  const choice: ProjectModelChoice = { groupId: MODEL_GROUP, provider: 'pm', modelId: MANAGED_ALPHA.id, thinkingLevel: 'high' };
  const selection = { groupId: MODEL_GROUP, revision: '1'.repeat(64) };
  const source = { ...MANAGED_SNAPSHOT.providers[0], id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', name: 'Replacement API' };
  const group = { ...MANAGED_SNAPSHOT.groups[0], routes: [{ ...MANAGED_SNAPSHOT.groups[0].routes[0], providerId: source.id }] };
  harness.deferLaunchInspect = true;
  harness.providerSnapshot = { ...MANAGED_SNAPSHOT, revision: selection.revision, projectDefault: choice, providers: [source], groups: [group] };
  harness.modelPage = { items: [MANAGED_ALPHA], provider_selection: selection };
  const screen = await mountNewWorkspace();
  const text = 'Keep the draft on this model';
  try {
    const input = screen.getByTestId('chat-first-input');
    const send = screen.getByTestId('chat-first-send');
    await input.fill(text);
    const { route, request } = await waitForControl(({ request }) => request.type === 'inspect_project_launch');
    replyControl(harness.relays[0], route, { control_version: CONTROL_VERSION, type: 'inspect_project_launch_result', in_reply_to: request.request_id,
      target_channel_id: request.channel_id, status: 'ok', result: { default_unavailable: true, project_default: choice, provider_selection: selection, has_commands: false } });
    await expect.element(send).toBeDisabled();
    await modelSettings(screen).click();
    const panel = modelPanel(screen);
    const currentLine = panel.getByRole('button', { name: 'Alpha Replacement API · API · Default model unavailable' });
    await expect.element(currentLine).toBeEnabled();
    await expect.element(currentLine).toHaveAttribute('aria-pressed', 'false');
    await currentLine.click();
    await expectLaunchPreset(screen, MANAGED_ALPHA, 'high');
    const star = panel.getByRole('button', { name: 'Set as project default', exact: true });
    await expect.element(star).toHaveAttribute('aria-pressed', 'false');
    expect(defaultSaves()).toHaveLength(0);
    expect(controlTraffic().some(({ request }) => request.type === 'start_slot')).toBe(false);
    await expect.element(input).not.toHaveAttribute('readonly');
    await expect.element(input).toHaveValue(text);
    if (mode === 'save replacement') {
      await star.click();
      await vi.waitFor(() => expect(defaultSaves()).toHaveLength(1));
      const [save] = defaultSaves();
      expect(save.request).toMatchObject({ project_id: PROJECT, operation: { kind: 'save_default', revision: selection.revision, choice } });
      harness.deferModelPages = true;
      await panel.getByRole('button', { name: 'Switch group · Daily development' }).click();
      await panel.getByRole('button', { name: /^Daily development/ }).click();
      const groupModels = await waitForControl(({ request }) => request.type === 'list_project_models' && request.provider_selection?.groupId === MODEL_GROUP);
      replyDefaultSave(save, choice);
      await expect.element(screen.getByText('Project default saved', { exact: true })).toBeVisible();
      harness.deferLaunchInspect = false;
      harness.launchPreview = { project_default: choice, default_model: MANAGED_ALPHA, thinking_level: choice.thinkingLevel,
        provider_selection: selection, has_commands: false };
      replyModelPage(groupModels, [MANAGED_ALPHA]);
      await expect.element(panel).not.toBeInTheDocument();
      await modelSettings(screen).click();
      await expect.element(panel.getByRole('button', { name: 'Already the project default', exact: true })).toHaveAttribute('aria-pressed', 'true');
      expect(controlTraffic().some(({ request }) => request.type === 'start_slot')).toBe(false);
      return;
    }
    await send.click();
    const start = await waitForControl(({ request }) => request.type === 'start_slot');
    expect(start.request).toMatchObject({ project_id: PROJECT, model_choice: choice, provider_selection: selection });
    expect(start.request).not.toHaveProperty('expected_default');
    expect(defaultSaves()).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test('an unavailable default still requires an explicit model after switching groups in the open panel', async () => {
  const replacement = { groupId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', revision: MODEL_REVISION };
  const choice: ProjectModelChoice = { groupId: MODEL_GROUP, provider: 'pm', modelId: MANAGED_ALPHA.id, thinkingLevel: 'high' };
  harness.providerSnapshot = { ...MANAGED_SNAPSHOT, projectDefault: choice, groups: [...MANAGED_SNAPSHOT.groups,
    { ...MANAGED_SNAPSHOT.groups[0], id: replacement.groupId, name: 'Other account' }] };
  harness.launchPreview = { default_unavailable: true, project_default: choice, provider_selection: MODEL_SELECTION, has_commands: false };
  harness.modelPage = { items: [], provider_selection: MODEL_SELECTION };
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(false);
    const warning = screen.getByText('Default model unavailable. Choose another model.', { exact: true });
    await expect.element(warning).toBeVisible();
    await modelSettings(screen).click();
    const panel = modelPanel(screen);
    await panel.getByRole('button', { name: 'Back', exact: true }).click();
    await panel.getByRole('button', { name: 'Switch group · Daily development' }).click();
    harness.launchPreview = { default_model: MANAGED_ALPHA, provider_selection: replacement, has_commands: true };
    harness.modelPage = { items: [MANAGED_ALPHA, MANAGED_GAMMA], provider_selection: replacement };
    await panel.getByRole('button', { name: /^Other account/ }).click();
    await expect.element(panel).not.toBeInTheDocument();
    await expect.element(warning).toBeVisible();
    await expectModelChip(screen, MANAGED_ALPHA.id, null);
    await modelSettings(screen).click();
    await panel.getByRole('button', { name: 'Back', exact: true }).click();
    await expect.element(panel.getByRole('button', { name: 'Switch group · Other account' })).toBeVisible();
    await panel.getByRole('button', { name: /^Change model · / }).click();
    const gamma = modelChoice(screen, MANAGED_GAMMA, 'Local test API · API');
    await expect.element(gamma).toBeEnabled();
    await expect.element(warning).toBeVisible();
    await expect.element(screen.getByTestId('chat-first-input')).toHaveAttribute('readonly');
    await expect.element(screen.getByTestId('chat-first-send')).toBeDisabled();
    await gamma.click();
    await expectLaunchPreset(screen, MANAGED_GAMMA, 'high');
    await expect.element(warning).not.toBeInTheDocument();
    expect(defaultSaves()).toHaveLength(0);
    expect(controlTraffic().some(({ request }) => request.type === 'start_slot')).toBe(false);
  } finally { await screen.unmount(); }
});

test("launch catalog slash menu displays the project's commands, not live built-ins", async () => {
  harness.deferLaunchCommands = true;
  const screen = await mountNewWorkspace();
  try {
    await screen.getByRole("button", { name: "Pi commands", exact: true }).click();
    await expect.element(screen.getByText("Loading commands…", { exact: true })).toBeVisible();
    const { route, request } = await waitForControl(({ request }) => request.type === "list_project_commands");
    expect(request).toMatchObject({ project_id: PROJECT });
    replyControl(harness.relays[0], route, { control_version: CONTROL_VERSION, type: "list_project_commands_result", target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "ok", result: { commands: [{ name: "skill:review", source: "skill" }], truncated: true } });
    await expect.element(screen.getByRole("button", { name: "/skill:review", exact: true })).toBeEnabled();
    await expect.element(screen.getByText("Only part of the command list is shown.", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /^\/(new|compact)\b/ })).not.toBeInTheDocument();
    expect(harness.channels).toHaveLength(0);
  } finally { await screen.unmount(); }
});

async function addSecondComputer() {
  const db = await openPwaDatabase();
  await db.devices.put({ id: makePwaDeviceId(SECOND_DEVICE), deviceId: SECOND_DEVICE, hostname: "computer-B", relayUrl: metadata.content, pairedAt: new Date().toISOString() });
}

test.each([1440, 390])("global navigation preserves the 64-row anchor through staggered foreground discovery and animates an active pin once at %ipx", async width => {
  const mobile = width === 390;
  await page.viewport(width, mobile ? 844 : 900);
  if (mobile) await enableTouch();
  await addSecondComputer();
  harness.slots = Array.from({ length: 64 }, (_, i) => ({ slot_id: crypto.randomUUID(), session_id: crypto.randomUUID(),
    project_id: PROJECT, session_name: `Review ${i}`, created_at: 100 - i, state: "stopped", ...(i === 0 && { pinned_at: 10 }) }));
  const screen = await renderPwa(<PwaApp />);
  const relay = () => harness.relays[0];
  const peer = { type: "device_state", device_id: SECOND_DEVICE, online: false };
  const rows = () => [...document.querySelectorAll<HTMLElement>(".pwa-chat-session-row")];
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  try {
    await vi.waitFor(() => expect(relay()?.subscriptions[0]).toContain(SECOND_DEVICE));
    relay().emit("control", discovery());
    relay().emit("control", peer);
    if (mobile) await screen.getByRole("button", { name: "Open navigation" }).click();
    await expect.poll(() => rows().length).toBe(32);
    if (mobile) await expect.poll(() => new DOMMatrix(getComputedStyle(document.querySelector(".pwa-session-sheet")!).transform).m41).toBe(0);
    expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(false);
    const list = rows()[0].closest<HTMLElement>(".pwa-navigation-scroll")!;
    list.scrollTop = list.scrollHeight;
    await frame();
    const anchor = rows()[27];
    const y = anchor.getBoundingClientRect().top;
    list.dispatchEvent(new WheelEvent("wheel", { deltaY: 80, bubbles: true }));
    await expect.poll(() => rows().length).toBe(64);
    await frame();
    expect(Math.abs(anchor.getBoundingClientRect().top - y)).toBeLessThanOrEqual(1);
    const animations = vi.spyOn(HTMLElement.prototype, "animate");
    const moves = () => animations.mock.contexts.filter(el => el instanceof HTMLElement && el.dataset.flipKey?.startsWith("row:"));
    const seen: number[] = [];
    const observer = new MutationObserver(() => seen.push(rows().length));
    observer.observe(list, { childList: true, subtree: true });
    try {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("pageshow"));
      await frame();
      relay().emit("control", discovery());
      await expect.poll(() => controlTraffic().filter(({ request }) => request.type === "list_slots").length).toBe(4);
      await frame();
      expect(rows()[27]).toBe(anchor);
      relay().emit("control", peer);
      await frame();
      expect(relay().subscriptions).toHaveLength(2);
      expect(controlTraffic().filter(({ request }) => request.type === "list_slots")).toHaveLength(4);
      expect(seen.every(count => count === 64)).toBe(true);
      expect(rows()[27]).toBe(anchor);
      expect(Math.abs(anchor.getBoundingClientRect().top - y)).toBeLessThanOrEqual(1);
      expect(moves()).toHaveLength(0);
      list.scrollTop = 0;
      await new Promise(resolve => window.setTimeout(resolve, 250));
      const [target] = harness.slots.splice(3, 1);
      harness.slots.unshift({ ...target, pinned_at: 20 });
      const { route } = await waitForControl(({ request }) => request.type === "list_slots");
      relay().emit("route", { ...route, target_owner_id: relay().ownerId, delivery_id: crypto.randomUUID(),
        ct: encodeControlEvent({ type: "session_pins_changed", control_version: CONTROL_VERSION }) });
      await frame();
      await frame();
      await expect.poll(() => rows()[0].innerText).toContain("Review 3");
      expect(moves().filter(el => el === rows()[0])).toHaveLength(1);
      expect(list.querySelector("[data-flip-ghost]")).toBeNull();
    } finally { observer.disconnect(); animations.mockRestore(); }
  } finally { await screen.unmount(); if (mobile) await resetTouch(); }
});

test("a slot replaced during mobile sheet exit cannot take over the old click or the live draft", async () => {
  await page.viewport(390, 844);
  const second = { ...slot, slot_id: CURSOR, runtime_instance_id: OTHER_PROJECT, session_name: "Switch target", session_id: NEW_SESSION };
  harness.slots = [slot, second];
  const { screen, channel } = await enterSession(true);
  try {
    const draft = screen.getByPlaceholder(LIVE_INPUT);
    await draft.fill("Retain current draft");
    await screen.getByRole("button", { name: "Open navigation" }).click();
    const button = screen.getByRole("button", { name: "Switch target", exact: true });
    await expect.element(button).toBeVisible();
    await expect.poll(() => new DOMMatrix(getComputedStyle(document.querySelector(".pwa-session-sheet")!).transform).m41).toBe(0);
    (button.element() as HTMLButtonElement).click();
    harness.slots = [slot, { ...second, session_id: crypto.randomUUID(), session_name: "Replacement" }];
    const { route } = await waitForControl(({ request }) => request.type === "list_slots");
    harness.relays[0].emit("route", { ...route, target_owner_id: harness.relays[0].ownerId, delivery_id: crypto.randomUUID(),
      ct: encodeControlEvent({ type: "session_pins_changed", control_version: CONTROL_VERSION }) });
    await expect.element(screen.getByRole("button", { name: "Replacement", exact: true })).toBeInTheDocument();
    await expect.poll(() => document.querySelector(".pwa-session-sheet")).toBeNull();
    await expect.element(draft).toHaveValue("Retain current draft");
    expect(channel.closed).toBe(false);
    expect(harness.channels).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("computer filter preserves the live channel and draft, and only preselects a target on New session", async () => {
  await addSecondComputer();
  harness.secondProjects = "ready";
  const screen = await renderPwa(<PwaApp />);
  try {
    await vi.waitFor(() => expect(harness.relays[0]?.subscriptions[0]).toContain(SECOND_DEVICE));
    const relay = harness.relays[0];
    relay.emit("control", discovery(true));
    const channel = await waitForHello();
    readySession(channel, true);
    const live = screen.getByPlaceholder("Message your agent…");
    await live.fill("Keep my live draft");
    // B 尚未回报，主区已可用，导航不能提前发布单机结果。
    await expect.element(screen.getByTestId("chat-session-row")).not.toBeInTheDocument();
    relay.emit("control", { type: "device_state", device_id: SECOND_DEVICE, online: false });
    await expect.element(screen.getByTestId("chat-session-row")).toHaveAttribute("data-current", "true");
    harness.slots = [];
    relay.emit("control", { ...discovery(false), device_id: SECOND_DEVICE });
    const all = screen.getByRole("button", { name: /^All computers / });
    await expect.element(all).toHaveTextContent("2/2 online");
    await all.click();
    await screen.getByRole("dialog").getByText("computer-B", { exact: true }).click();
    await expect.element(screen.getByTestId("chat-session-row")).not.toBeInTheDocument();
    await expect.element(live).toHaveValue("Keep my live draft");
    expect(channel.closed).toBe(false);
    expect(harness.channels).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem("pi-air-workspace-computer-filter")!)).toBe(SECOND_DEVICE);
    await screen.getByTestId("chat-new").click();
    const computer = screen.getByTestId("chat-target-computer");
    await expect.element(computer).toHaveTextContent("computer-B");
    await expect.element(screen.getByTestId("chat-target-project")).toHaveTextContent("Studio");
    await computer.click();
    await screen.getByTestId("chat-computer").filter({ hasText: "test-host" }).click();
    await waitForNewTarget(screen);
    await screen.getByTestId("chat-first-input").fill("Shared draft");
    addColdFiles([new File(["keep"], "keep.txt", { type: "text/plain" })]);
    await screen.getByTestId("chat-new").click();
    await expect.element(computer).toHaveTextContent("computer-B");
    await screen.getByRole("complementary").getByRole("button", { name: /^computer-B/ }).click();
    await screen.getByRole("dialog").getByRole("button", { name: "All computers", exact: true }).click();
    await expect.element(all).toHaveTextContent("2/2 online");
    await expect.element(computer).toHaveTextContent("computer-B");
    await expect.element(screen.getByTestId("chat-first-input")).toHaveValue("Shared draft");
    await expect.element(screen.getByRole("button", { name: "Remove keep.txt" })).toBeVisible();
    expect(controlTraffic().some(({ request }) => request.type === "start_slot" || request.type === "resume_slot")).toBe(false);
  } finally { await screen.unmount(); }
});

test("filter and rename update navigation without moving an open offline history", async () => {
  await addSecondComputer();
  const scope = { deviceId: SECOND_DEVICE, endpointId: CURSOR, sessionId: NEW_SESSION, leafId: null };
  await mergeTimelineEvents(scope, [{ session_id: NEW_SESSION, leaf_id: null, event_id: "saved-reply", event_seq: 1,
    group_id: "saved-turn", timestamp: 1, kind: "assistant", status: "complete", blocks: [{ type: "text", text: "Offline reply" }] }]);
  await saveTimelineSessionDetails(scope, { name: "Offline history" });
  const screen = await renderPwa(<PwaApp />);
  try {
    await vi.waitFor(() => expect(harness.relays[0]?.subscriptions[0]).toContain(SECOND_DEVICE));
    const relay = harness.relays[0];
    relay.emit("control", discovery(false));
    relay.emit("control", { type: "device_state", device_id: SECOND_DEVICE, online: false });
    const sidebar = screen.getByRole("complementary", { name: "Workspace navigation" });
    const chooser = screen.getByRole("dialog");
    await sidebar.getByRole("button", { name: /^All computers/ }).click();
    await chooser.getByText("computer-B", { exact: true }).click();
    const history = sidebar.getByRole("button", { name: "Offline history", exact: true });
    await history.click();
    const reply = screen.getByRole("main").getByText("Offline reply", { exact: true });
    await expect.element(reply).toBeVisible();

    await sidebar.getByRole("button", { name: /^computer-B/ }).click();
    await chooser.getByRole("button", { name: "Computer actions for computer-B" }).click();
    await screen.getByRole("menuitem", { name: "Rename computer-B" }).click();
    const rename = screen.getByRole("dialog", { name: "Rename computer" });
    await rename.getByRole("textbox").fill("Travel Mac");
    await rename.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(rename).not.toBeInTheDocument();
    expect((await getPwaDatabase().devices.get(makePwaDeviceId(SECOND_DEVICE)))?.nickname).toBe("Travel Mac");
    await expect.element(sidebar.getByTestId("chat-session-row")).toHaveTextContent("Travel Mac");

    await sidebar.getByRole("button", { name: /^Travel Mac/ }).click();
    await chooser.getByText("test-host", { exact: true }).click();
    await expect.element(history).not.toBeInTheDocument();
    await expect.element(reply).toBeVisible();
    await expect.element(screen.getByRole("heading", { level: 1, name: "Offline history" })).toBeVisible();
    expect(harness.channels).toHaveLength(0);
    expect(controlTraffic().some(({ request }) => request.type === "start_slot" || request.type === "resume_slot")).toBe(false);
  } finally { await screen.unmount(); }
});

test("restoring an offline computer filter never silently launches on another computer", async () => {
  await addSecondComputer();
  localStorage.setItem("pi-air-workspace-computer-filter", JSON.stringify(SECOND_DEVICE));
  harness.slots = [];
  const screen = await renderPwa(<PwaApp />);
  try {
    await vi.waitFor(() => expect(harness.relays[0]?.subscriptions[0]).toContain(SECOND_DEVICE));
    const relay = harness.relays[0];
    relay.emit("control", discovery(false));
    relay.emit("control", { type: "device_state", device_id: SECOND_DEVICE, online: false });
    await expect.element(screen.getByRole("button", { name: /^computer-B/ })).toHaveTextContent("Offline");
    await waitForNewTarget(screen);
    const input = screen.getByTestId("chat-first-input");
    await input.fill("Draft, not for the other computer");
    await screen.getByTestId("chat-new").click();
    const computer = screen.getByTestId("chat-target-computer");
    await expect.element(computer).toHaveTextContent("Choose a computer");
    await expect.element(screen.getByText("This computer is offline. Choose an online computer.")).toBeVisible();
    await expect.element(screen.getByTestId("chat-target-project")).toBeDisabled();
    await expect.element(input).toHaveAttribute("readonly");
    await expect.element(screen.getByTestId("chat-first-send")).toBeDisabled();
    (input.element() as HTMLTextAreaElement).form!.requestSubmit();
    await computer.click();
    await screen.getByTestId("chat-computer").filter({ hasText: "test-host" }).click();
    await waitForNewTarget(screen);
    await expect.element(input).toHaveValue("Draft, not for the other computer");
    await expect.element(screen.getByTestId("chat-first-send")).toBeEnabled();
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
  } finally { await screen.unmount(); }
});

test("a removed computer filter resets after the paired devices finish loading", async () => {
  const key = "pi-air-workspace-computer-filter";
  localStorage.setItem(key, JSON.stringify(SECOND_DEVICE));
  const screen = await mountNewWorkspace();
  try {
    await expect.element(screen.getByRole("button", { name: /^All computers/ })).toHaveTextContent("1/1 online");
    await expect.poll(() => localStorage.getItem(key)).toBeNull();
  } finally { await screen.unmount(); }
});

test.each(["empty", "loading", "error"] as const)("explicit computer B with %s projects keeps the shared draft and cannot send to computer A", async (mode) => {
  harness.slots = [];
  harness.secondProjects = mode;
  await addSecondComputer();
  const screen = await renderPwa(<PwaApp />);
  try {
    await vi.waitFor(() => expect(harness.relays[0]?.subscriptions.some((ids) => ids.includes(DEVICE) && ids.includes(SECOND_DEVICE))).toBe(true));
    const relay = harness.relays[0];
    relay.emit("control", discovery(false));
    relay.emit("control", { ...discovery(false), device_id: SECOND_DEVICE });
    await expect.element(screen.getByTestId("chat-target-computer")).toBeVisible();
    await screen.getByTestId("chat-target-computer").click();
    await screen.getByTestId("chat-computer").filter({ hasText: "test-host" }).click();
    await waitForNewTarget(screen);
    const input = screen.getByTestId("chat-first-input");
    await input.fill("Shared across computers");
    addColdFiles([new File(["original"], "original.txt", { type: "text/plain" })]);
    await expect.element(screen.getByTestId("chat-first-send")).toBeEnabled();
    const chooseComputer = async (name: string) => {
      await screen.getByTestId("chat-target-computer").click();
      await screen.getByTestId("chat-computer").filter({ hasText: name }).click();
    };
    await chooseComputer("computer-B");
    await expect.element(screen.getByTestId("chat-target-computer")).toHaveTextContent("computer-B");
    await expect.element(screen.getByTestId("chat-first-send")).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Add attachments", exact: true })).toBeDisabled();
    await expect.element(input).toHaveValue("Shared across computers");
    await expect.element(screen.getByRole("button", { name: "Remove original.txt", exact: true })).toBeVisible();
    // 表单和键盘即使被程序触发，也必须重新核对当前电脑，而不是沿用 A 的目标。
    const textarea = input.element() as HTMLTextAreaElement;
    textarea.form!.requestSubmit();
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, metaKey: true, bubbles: true }));
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
    await chooseComputer("test-host");
    await expect.element(screen.getByTestId("chat-first-send")).toBeEnabled();
    await expect.element(input).toHaveValue("Shared across computers");
    await chooseComputer("computer-B");
    await expect.element(screen.getByTestId("chat-first-send")).toBeDisabled();
    expect(harness.channels).toHaveLength(0);
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
  } finally { await screen.unmount(); }
});

const LIVE_INPUT = "Message your agent…";
const LAUNCH_FAILURE = "Sending is currently unavailable";
const RETRY_SEND = { name: "Retry send", exact: true };
const RESTORE_SEND = { name: "Restore to composer", exact: true };
const workingActivity = () => document.querySelector(".pwa-turn-activity[data-working]");

async function expectColdFailure(screen: Awaited<ReturnType<typeof renderPwa>>, text: string, { started = false }: { started?: boolean } = {}) {
  await expect.element(screen.getByText(LAUNCH_FAILURE, { exact: true })).toBeVisible();
  await expect.element(screen.getByText(text.trim(), { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", RETRY_SEND)).toBeEnabled();
  await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveValue("");
  expect(document.querySelector(".pwa-turn-activity")).toBeNull();
  if (!started) expect(document.querySelector('[data-testid="chat-session-row"] [aria-current="true"]')).toBeNull();
}

function installLaunchClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  return Date.now();
}

async function expireStartRequest(startedAt: number) {
  // waitFor 和 DOM 轮询也会推进假时钟，按点击发起时的时间补足剩余预算。
  const remaining = SLOT_LAUNCH_TIMEOUT_MS - (Date.now() - startedAt);
  expect(remaining).toBeGreaterThan(0);
  const queries = () => controlTraffic().filter(({ request }) => request.type === "get_operation_result");
  await vi.advanceTimersByTimeAsync(remaining - 1);
  expect(queries()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(queries()).toHaveLength(1);
}

test.each(["control channel changed", "start timed out"] as const)("a lost launch is only reconciled by original request (%s)", { timeout: DEFAULT_CONTROL_TIMEOUT_MS + 10_000 }, async (mode) => {
  harness.deferStart = true;
  harness.deferOperationQuery = true;
  const screen = await mountNewWorkspace();
  try {
    const relay = harness.relays[0];
    const input = screen.getByTestId("chat-first-input");
    const send = screen.getByTestId("chat-first-send");
    const draft = "Keep the first draft here";
    await input.fill(draft);
    const startedAt = mode === "start timed out" ? installLaunchClock() : undefined;
    await send.click();
    const original = await waitForControl(({ request }) => request.type === "start_slot");
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveValue("");
    await expect.element(screen.getByText(draft, { exact: true })).toBeVisible();
    expect(document.querySelector(".pwa-composer-hint-line")).toBeNull();
    await expect.element(screen.getByText(/Pending operations/)).not.toBeInTheDocument();
    expect(controlTraffic().filter(({ request }) => request.type === "get_operation_result")).toHaveLength(0);

    if (startedAt === undefined) relay.emit("control", discovery(true, crypto.randomUUID()));
    else await expireStartRequest(startedAt);
    await expect.poll(() => controlTraffic().some(({ request }) => request.type === "get_operation_result"), { timeout: DEFAULT_CONTROL_TIMEOUT_MS + 5_000 }).toBe(true);
    const { route, request } = await waitForControl(({ request }) => request.type === "get_operation_result");
    expect(request).toMatchObject({ target_request_id: original.request.request_id });
    if (mode === "control channel changed") expect(request.channel_id).not.toBe(original.request.channel_id);
    else expect(request.channel_id).toBe(original.request.channel_id);
    await expect.element(screen.getByText("Session start has not been confirmed", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", RETRY_SEND)).not.toBeInTheDocument();
    expect(harness.channels).toHaveLength(0);
    const row = screen.getByTestId("chat-session-row");
    if (mode === "control channel changed") await expect.element(row).toHaveAttribute("data-liveness", "unverified");
    else await expect.element(row).not.toBeInTheDocument();
    harness.slots = [slot];
    replyControl(relay, route, { type: "get_operation_result_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "ok", result: { operation: "start_slot", slot } });
    await expect.element(row).toHaveAttribute("data-liveness", mode === "control channel changed" ? "online" : "unverified");
    await expect.element(screen.getByRole("button", { name: "Check status", exact: true })).toBeEnabled();
    await screen.getByRole("button", { name: "Check status", exact: true }).click();
    await expect.element(screen.getByText(draft, { exact: true })).toBeVisible();
    expect(harness.channels).toHaveLength(0);
    expect(controlTraffic().filter(({ request }) => ["start_slot", "get_operation_result"].includes(request.type))).toHaveLength(2);
    await expect.element(screen.getByText(/Pending operations/)).not.toBeInTheDocument();
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test.each(["automatic", "manual", "resubmitted draft"] as const)("a settled start failure from %s reconciliation allows an explicit in-place retry", { timeout: DEFAULT_CONTROL_TIMEOUT_MS + 10_000 }, async (mode) => {
  harness.deferStart = true;
  harness.deferOperationQuery = true;
  await page.viewport(1600, 900);
  harness.launchPreview = { default_model: ALPHA_LAUNCH, thinking_level: "medium", has_commands: true, branch: "retry-branch" };
  const screen = await mountNewWorkspace();
  const surface = screen.getByRole("complementary", { name: "Session status", exact: true });
  const relay = harness.relays[0];
  const text = "Retry after confirming the start failed";
  const starts = () => controlTraffic().filter(({ request }) => request.type === "start_slot");
  const queries = () => controlTraffic().filter(({ request }) => request.type === "get_operation_result");
  const check = screen.getByRole("button", { name: "Check status", exact: true });
  try {
    await expect.element(surface).toHaveTextContent("retry-branch");
    await screen.getByTestId("chat-first-input").fill(text);
    const startedAt = mode === "resubmitted draft" ? undefined : installLaunchClock();
    await screen.getByTestId("chat-first-send").click();
    const original = await waitForControl(({ request }) => request.type === "start_slot");
    if (startedAt === undefined) {
      replyControl(relay, original.route, { type: "start_slot_result", control_version: CONTROL_VERSION, target_channel_id: original.request.channel_id,
        in_reply_to: original.request.request_id, status: "error", error: { code: "not_found" } });
      await expect.element(check).toBeEnabled();
      await screen.getByTestId("chat-new").click();
      await expect.element(screen.getByTestId("chat-first-input")).toHaveValue(text);
      await screen.getByTestId("chat-first-send").click();
    } else {
      await expireStartRequest(startedAt);
      await expect.element(screen.getByText("Session start has not been confirmed", { exact: true })).toBeVisible();
      await expect.element(screen.getByRole("button", RETRY_SEND)).not.toBeInTheDocument();
    }
    await vi.waitFor(() => expect(queries()).toHaveLength(1));
    await expect.element(surface).toHaveTextContent("retry-branch");
    if (mode === "manual") {
      const [auto] = queries();
      replyControl(relay, auto.route, { type: "get_operation_result_result", control_version: CONTROL_VERSION, target_channel_id: auto.request.channel_id,
        in_reply_to: auto.request.request_id, status: "error", error: { code: "not_found" } });
      await check.click();
      await vi.waitFor(() => expect(queries()).toHaveLength(2));
    }
    const { route, request } = queries().at(-1)!;
    expect(request).toMatchObject({ target_request_id: original.request.request_id });
    const bubble = document.querySelector(".pwa-message.user");
    replyControl(relay, route, { type: "get_operation_result_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "error", error: { code: mode === "automatic" ? "runtime_error" : "missing_credentials" } });
    await expectColdFailure(screen, text);
    await expect.element(surface).toHaveTextContent("retry-branch");
    await expect.element(surface.getByText(ALPHA.name, { exact: true })).toBeVisible();
    await expect.element(check).not.toBeInTheDocument();
    expect(starts()).toHaveLength(1);
    expect(harness.channels).toHaveLength(0);

    const retry = screen.getByRole("button", RETRY_SEND);
    expect(retry.element().querySelector("svg.lucide-refresh-cw")).not.toBeNull();
    harness.deferStart = false;
    harness.slots = [slot];
    await retry.click();
    relay.emit("control", discovery(true));
    const channel = await waitForHello();
    readySession(channel, true);
    await vi.waitFor(() => expect(channel.frames.filter(frame => frame.type === "user_message")).toEqual([expect.objectContaining({ text })]));
    expect(starts()).toHaveLength(2);
    expect(starts()[1].request.request_id).not.toBe(original.request.request_id);
    expect(document.querySelector(".pwa-message.user")).toBe(bubble);
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test.each(["shell_init_failed", "shell_init_timeout", "slot_unknown", "unknown state"] as const)("first-message bubble handles direct %s without losing its files", async (outcome) => {
  harness.deferStart = true;
  harness.launchPreview = { default_model: ALPHA_LAUNCH, thinking_level: "medium", has_commands: true, branch: "shell-branch" };
  await page.viewport(1600, 900);
  const screen = await mountNewWorkspace();
  const text = "Keep this message and its attachment";
  const reason = outcome === "shell_init_failed" ? /Login shell initialization failed/
    : outcome === "shell_init_timeout" ? /Login shell initialization timed out/ : /Tracking stopped; refresh and check on the computer/;
  const safeToRetry = outcome.startsWith("shell_");
  const starts = () => controlTraffic().filter(({ request }) => request.type === "start_slot");
  const retry = screen.getByRole("button", RETRY_SEND);
  try {
    const status = screen.getByRole("complementary", { name: "Session status", exact: true });
    await expect.element(status).toHaveTextContent("shell-branch");
    await screen.getByTestId("chat-first-input").fill(text);
    addColdFiles([new File(["one"], "shell-note.txt", { type: "text/plain" })]);
    await expect.element(screen.getByRole("button", { name: "Remove shell-note.txt", exact: true })).toBeVisible();
    await screen.getByTestId("chat-first-send").click();
    const { route, request } = await waitForControl(({ request }) => request.type === "start_slot");
    const bubble = document.querySelector(".pwa-message.user");
    const header = { type: "start_slot_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id, in_reply_to: request.request_id } as const;
    replyControl(harness.relays[0], route, outcome === "unknown state"
      ? { ...header, status: "ok", result: { operation: "start_slot", slot: { ...slot, state: "unknown", runtime_instance_id: undefined } } }
      : { ...header, status: "error", error: { code: outcome } });
    await expect.element(screen.getByText(reason)).toBeVisible();
    await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    const attachment = screen.getByRole("group", { name: "shell-note.txt", exact: true });
    await expect.element(attachment).toBeVisible();
    await expect.element(status).toHaveTextContent("shell-branch");
    await expect.element(status.getByText(ALPHA.name, { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Check status", exact: true })).not.toBeInTheDocument();
    expect(document.querySelector(".pwa-message.user")).toBe(bubble);
    expect(harness.channels).toHaveLength(0);
    expect(starts()).toHaveLength(1);
    if (safeToRetry) {
      await expect.element(retry).toBeEnabled();
      await retry.click();
      await expect.element(attachment).toBeVisible();
      expect(document.querySelector(".pwa-message.user")).toBe(bubble);
    } else {
      await expect.element(retry).not.toBeInTheDocument();
      await screen.getByTestId("chat-new").click();
      await waitForNewTarget(screen);
      await screen.getByTestId("chat-first-input").fill("A separate message for this project");
      await screen.getByTestId("chat-first-send").click();
    }
    await expect.poll(() => starts().length).toBe(2);
    expect(starts()[1].request.request_id).not.toBe(request.request_id);
  } finally { await screen.unmount(); }
});

test.each(["retry", "new session", "settings"] as const)("a settled start failure stays in place until the user chooses %s", async (action) => {
  harness.deferStart = true;
  const screen = await mountNewWorkspace();
  const text = "Retry this original message";
  try {
    await screen.getByTestId("chat-first-input").fill(text);
    const removeFile = screen.getByRole("button", { name: "Remove original.txt", exact: true });
    if (action !== "retry") {
      addColdFiles([new File(["original"], "original.txt", { type: "text/plain" })]);
      await expect.element(removeFile).toBeVisible();
    }
    await screen.getByTestId("chat-first-send").click();
    const original = await waitForControl(({ request }) => request.type === "start_slot");
    const bubble = document.querySelector(".pwa-message.user");
    replyControl(harness.relays[0], original.route, { type: "start_slot_result", control_version: CONTROL_VERSION,
      target_channel_id: original.request.channel_id, in_reply_to: original.request.request_id, status: "error", error: { code: "runtime_error" } });
    await expectColdFailure(screen, text, { started: action !== 'retry' });
    if (action === 'retry') await expect.element(screen.getByTestId('chat-session-row')).not.toBeInTheDocument();
    else await expect.element(screen.getByTestId('chat-session-row')).toBeVisible();
    const retry = screen.getByRole("button", RETRY_SEND);
    expect(retry.element().querySelector("svg.lucide-refresh-cw")).not.toBeNull();
    if (action !== "retry") {
      if (action === "settings") {
        await screen.getByRole("button", { name: "Open settings", exact: true }).click();
        await expect.element(screen.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
        await screen.getByRole("button", { name: "Back to workspace", exact: true }).click();
      } else {
        await screen.getByTestId('chat-new').click();
        await waitForNewTarget(screen);
        await expect.element(screen.getByTestId('chat-first-input')).toHaveValue('');
        await expect.element(removeFile).not.toBeInTheDocument();
        expect(document.querySelector('.pwa-message.user')).toBeNull();
        await screen.getByTestId('chat-session-row').getByRole('button').first().click();
      }
      await expectColdFailure(screen, text, { started: true });
      await expect.element(screen.getByRole('group', { name: 'original.txt', exact: true })).toBeVisible();
      expect(controlTraffic().filter(({ request }) => request.type === "start_slot")).toHaveLength(1);
      expect(harness.channels).toHaveLength(0);
      return;
    }
    harness.deferStart = false;
    harness.slots = [slot];
    await screen.getByRole("button", RETRY_SEND).click();
    harness.relays[0].emit("control", discovery(true));
    const channel = await waitForHello();
    readySession(channel, true);
    await vi.waitFor(() => expect(channel.frames.filter(frame => frame.type === "user_message")).toEqual([expect.objectContaining({ text })]));
    expect(controlTraffic().filter(({ request }) => request.type === "start_slot")).toHaveLength(2);
    expect(document.querySelector(".pwa-message.user")).toBe(bubble);
  } finally { await screen.unmount(); }
});

test.each(['start', 'upload', 'return during hello'] as const)('file launch in A survives selection of B without taking B over (%s)', async phase => {
  harness.deferStart = true;
  const screen = await mountNewWorkspace();
  try {
    await screen.getByTestId('chat-first-input').fill('A only');
    addColdFiles([new File(['one'], 'one.txt', { type: 'text/plain' })]);
    await screen.getByTestId('chat-first-send').click();
    const { route, request } = await waitForControl(({ request }) => request.type === 'start_slot');
    const relay = harness.relays[0];
    const other = { endpoint_id: crypto.randomUUID(), runtime_instance_id: crypto.randomUUID(), metadata: { name: 'Another session' } };
    const accept = () => {
      harness.slots = [slot];
      replyControl(relay, route, { type: 'start_slot_result', control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
        in_reply_to: request.request_id, status: 'ok', result: { operation: 'start_slot', slot } });
      relay.emit('control', { ...discovery(true), endpoints: [...discovery(true).endpoints, other] });
    };
    const ready = async (channel: TestChannel) => {
      readySession(channel, true);
      await vi.waitFor(() => expect(channel.frames.some(frame => frame.type === 'attachment_capabilities_request')).toBe(true));
      replyAttachmentCapabilities(channel);
      await vi.waitFor(() => expect(channel.frames.some(frame => frame.type === 'attachment_status_request')).toBe(true));
    };
    if (phase === 'upload') { accept(); await ready(await waitForHello()); }
    else relay.emit('control', { ...discovery(), endpoints: [other] });
    const button = screen.getByRole('button', { name: 'Another session', exact: true });
    await button.click();
    const b = await waitForHello(phase === 'upload' ? 1 : 0);
    readySession(b, true, crypto.randomUUID());
    await screen.getByPlaceholder(LIVE_INPUT).fill('B next draft');
    if (phase !== 'upload') accept();
    const a = phase === 'upload' ? harness.channels[0] : await waitForHello(1);
    if (phase === 'return during hello') {
      await vi.waitFor(() => expect(screen.getByTestId('chat-session-row').all()).toHaveLength(2));
      const row = screen.getByTestId('chat-session-row').all().find(item => !item.element().textContent?.includes('Another session'))!;
      await row.click();
      await expect.element(screen.getByText('A only', { exact: true })).toBeVisible();
    }
    if (phase !== 'upload') await ready(a);
    await completeLaunchUploads(a);
    expect(a.frames.filter(frame => frame.type === 'user_message')).toEqual([expect.objectContaining({ text: 'A only' })]);
    expect(b.frames.some(frame => frame.type === 'user_message')).toBe(false);
    expect(harness.channels).toHaveLength(2);
    if (phase !== 'return during hello') {
      await expect.element(button).toHaveAttribute('aria-current', 'true');
      await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveValue('B next draft');
    }
    expect(controlTraffic().filter(({ request }) => request.type === 'start_slot')).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("switching to another online session drops the optimistic launch and ignores its late result", async () => {
  harness.deferStart = true;
  const screen = await mountNewWorkspace();
  const text = "Do not send after switching";
  try {
    await screen.getByTestId("chat-first-input").fill(text);
    await screen.getByTestId("chat-first-send").click();
    const { route, request } = await waitForControl(({ request }) => request.type === "start_slot");
    const relay = harness.relays[0];
    relay.emit("control", { ...discovery(), endpoints: [{ endpoint_id: crypto.randomUUID(), runtime_instance_id: crypto.randomUUID(), metadata: { name: "Another session" } }] });
    await screen.getByRole("button", { name: "Another session", exact: true }).click();
    const channel = await waitForHello();
    readySession(channel, true, crypto.randomUUID());
    await expect.element(screen.getByText(text, { exact: true })).not.toBeInTheDocument();
    replyControl(relay, route, { type: "start_slot_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "ok", result: { operation: "start_slot", slot } });
    await expect.element(screen.getByRole("button", { name: "Another session", exact: true })).toHaveAttribute("aria-current", "true");
    expect(harness.channels).toHaveLength(1);
    expect(channel.frames.some(frame => frame.type === "user_message")).toBe(false);
    await screen.getByTestId("chat-new").click();
    await waitForNewTarget(screen);
    await expect.element(screen.getByTestId("chat-first-input")).toHaveValue(text);
    expect(controlTraffic().filter(({ request }) => request.type === "start_slot")).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test.each(["ready", "minimal", "leave", "handshake failure"] as const)("only a matching start and worker handshake may hand off the first message (%s)", async (mode) => {
  harness.deferStart = true;
  const screen = await mountNewWorkspace();
  try {
    const relay = harness.relays[0];
    const draft = "  First message for this worker\n ";
    const input = screen.getByTestId("chat-first-input");
    const starts = () => controlTraffic(relay).filter(({ request }) => request.type === "start_slot");
    await input.fill(draft);
    await screen.getByTestId("chat-first-send").click();
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    const [{ route, request }] = starts();
    expect(request).toMatchObject({ project_id: PROJECT });
    const success: ControlResponse = { type: "start_slot_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "ok", result: { operation: "start_slot", slot } };
    replyControl(relay, route, { ...success, in_reply_to: crypto.randomUUID() });
    harness.slots = [slot];
    relay.emit("control", discovery(true));
    await expect.poll(() => screen.getByTestId("chat-session-row").all().length).toBe(2);
    await expect.element(screen.getByText(draft.trim(), { exact: true })).toBeVisible();
    expect(harness.channels).toHaveLength(0);

    replyControl(relay, route, success);
    const channel = await waitForHello();
    await expect.element(screen.getByTestId("chat-session-row")).toBeVisible();
    expect(screen.getByTestId("chat-session-row").all()).toHaveLength(1);
    expect(document.querySelector('[data-testid="chat-session-row"] [aria-current="true"]')).not.toBeNull();
    const messages = () => channel.frames.filter((frame) => frame.type === "user_message");
    expect(messages()).toHaveLength(0);
    if (mode === "handshake failure") {
      const hello = channel.frames.find((frame) => frame.type === "session_hello")!;
      channel.emit({ protocol_version: 3, type: "protocol_error", code: "internal_error", message: "Handshake failed", in_reply_to: hello.id, target_channel_id: channel.channelId });
      readySession(channel, true);
      await expectColdFailure(screen, draft, { started: true });
      expect(messages()).toHaveLength(0);
      const bubble = document.querySelector(".pwa-message.user");
      harness.deferStart = false;
      await screen.getByRole("button", RETRY_SEND).click();
      const restarted = await waitForHello(1);
      expect(channel.closed).toBe(true);
      expect(messages()).toHaveLength(0);
      readySession(restarted, true);
      await vi.waitFor(() => expect(restarted.frames.filter(frame => frame.type === "user_message")).toEqual([expect.objectContaining({ text: draft })]));
      expect(document.querySelector(".pwa-message.user")).toBe(bubble);
    } else if (mode === "leave") {
      await screen.getByTestId("chat-new").click();
      await waitForNewTarget(screen);
      readySession(channel, true);
      await expect.element(input).toHaveValue(draft);
      expect(channel.closed).toBe(true);
      expect(messages()).toHaveLength(0);
    } else {
      readySession(channel, mode === "ready");
      await vi.waitFor(() => expect(messages()).toHaveLength(1));
      expect(messages()[0]).toMatchObject({ channel_id: channel.channelId, session_id: SESSION, text: draft });
      replyControl(relay, route, success);
      readySession(channel, true);
      await expect.element(screen.getByPlaceholder("Message your agent…")).toBeVisible();
      expect(messages()).toHaveLength(1);
    }
    const launchCount = 1;
    expect(starts()).toHaveLength(launchCount);
    expect(harness.channels).toHaveLength(mode === "handshake failure" ? 2 : launchCount);
  } finally { await screen.unmount(); }
});

test("starting a new session does not block pinning a different managed session", async () => {
  harness.deferStart = true;
  const screen = await mountNewWorkspace();
  const saved: SlotSummary = { slot_id: OTHER_PROJECT, session_id: NEW_SESSION, project_id: PROJECT, state: "stopped", session_name: "Saved discussion" };
  try {
    harness.slots = [saved];
    await screen.getByRole("button", { name: "Refresh sessions", exact: true }).click();
    await expect.element(screen.getByRole("button", { name: "Saved discussion", exact: true })).toBeVisible();
    await screen.getByTestId("chat-first-input").fill("Start a different session");
    await screen.getByTestId("chat-first-send").click();
    await waitForControl(({ request }) => request.type === "start_slot");
    const row = screen.getByTestId("chat-session-row").filter({ has: page.getByRole("button", { name: "Saved discussion", exact: true }) });
    await row.getByTestId("chat-session-menu").click();
    await screen.getByRole("menuitem", { name: "Pin session", exact: true }).click();
    const { request } = await waitForControl(({ request }) => request.type === "set_session_pin");
    expect(request).toMatchObject({ slot_id: saved.slot_id, session_id: saved.session_id, pinned: true });
    await expect.element(screen.getByRole("region", { name: "Pinned", exact: true }).getByRole("button", { name: "Saved discussion" })).toBeVisible();
    await expect.element(screen.getByText("Start a different session", { exact: true })).toBeVisible();
  } finally { await screen.unmount(); }
});

test("the first send immediately opens the conversation and keeps its bubble mounted through sync and pending handoff", async () => {
  harness.deferStart = true;
  await page.viewport(1600, 900);
  const screen = await mountNewWorkspace();
  const text = "First message from the cold Composer";
  const partialViews: string[] = [];
  const animate = vi.spyOn(HTMLElement.prototype, "animate");
  const main = document.querySelector<HTMLElement>(".pwa-main")!;
  const observer = new MutationObserver(() => {
    if (!main.querySelector(".pwa-chat-target-tray") && main.querySelector(".pwa-message-list")
      && !main.querySelector(".pwa-message.user")?.textContent?.includes(text)) partialViews.push(main.textContent ?? "");
  });
  try {
    const input = screen.getByTestId("chat-first-input");
    const send = screen.getByTestId("chat-first-send");
    await expectLaunchPreset(screen, ALPHA, "medium");
    await input.fill(text);
    const list = main.querySelector(".pwa-message-list");
    observer.observe(main, { childList: true, subtree: true });
    await send.click();
    expect(main.querySelector(".pwa-message-list")).toBe(list);
    const expectLaunching = async () => {
      await expect.element(screen.getByRole("heading", { name: "Demo", exact: true })).toBeVisible();
      await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveValue("");
      await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
      await expectLaunchPreset(screen, ALPHA, "medium");
      await expect.element(screen.getByRole("button", { name: "Starting session and sending message…", exact: true })).toBeDisabled();
      expect(main.querySelector(".pwa-title-bar-project")?.textContent).toBe("test-host · Demo");
      expect(main.querySelector('.pwa-turn-activity[data-working="true"]')).not.toBeNull();
      expect(main.querySelector(".pwa-chat-target-tray, .pwa-chat-empty-slot, .pwa-composer-hint-line")).toBeNull();
      expect(main.textContent).not.toMatch(/Send a message to Pi to begin|Syncing records| · off/);
    };
    await expectLaunching();
    const bubble = main.querySelector(".pwa-message.user");
    const row = screen.getByTestId("chat-session-row");
    await expect.element(row.getByRole("button", { name: "Demo" })).toHaveAttribute("aria-current", "true");
    expect(row.element().querySelector(".pwa-chat-row-menu")).toBeNull();
    const { route, request } = await waitForControl(({ request }) => request.type === "start_slot");
    expect(harness.channels).toHaveLength(0);
    harness.slots = [slot];
    const relay = harness.relays[0];
    relay.emit("control", discovery(true));
    replyControl(relay, route, { type: "start_slot_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "ok", result: { operation: "start_slot", slot } });
    const channel = await waitForHello();
    const hello = channel.frames.find(frame => frame.type === "session_hello")!;
    channel.emit({ protocol_version: 3, type: "session_ready", target_channel_id: channel.channelId, in_reply_to: hello.id,
      session_id: SESSION, leaf_id: null, head_seq: 1, self_sender_ref: "self", tool_details: 1 });
    await vi.waitFor(() => expect(channel.frames.some(frame => frame.type === "session_sync")).toBe(true));
    const sync = channel.frames.find(frame => frame.type === "session_sync")!;
    await expectLaunching();
    expect(channel.frames.filter(frame => frame.type === "user_message")).toHaveLength(0);
    channel.emit({ protocol_version: 3, type: "session_history_chunk", target_channel_id: channel.channelId, in_reply_to: sync.id,
      session_id: SESSION, leaf_id: null, chunk_index: 0, fragments: [], final_chunk: true, eos: true,
      events: [{ event_id: "existing-record", event_seq: 1, session_id: SESSION, leaf_id: null, timestamp: 1, group_id: "existing-run",
        kind: "assistant", status: "complete", blocks: [{ type: "text", text: "Existing record" }] }] });
    const activeComposer = screen.getByPlaceholder(LIVE_INPUT);
    await expect.element(activeComposer).not.toHaveAttribute("readonly");
    await expect.element(activeComposer).toHaveValue("");
    await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    expect(main.querySelector(".pwa-message.user")).toBe(bubble);
    expect(main.querySelector(".pwa-message-list")).toBe(list);
    expect(animate.mock.contexts).not.toContain(list);
    expect(partialViews).toEqual([]);
    expect(main.querySelector('.pwa-turn-activity[data-working="true"]')).not.toBeNull();
    expect(main.querySelector(".pwa-composer-stop")).toBeNull();
    expect(main.hasAttribute("data-chat-status-card")).toBe(true);
    expect(channel.frames.filter(frame => frame.type === "user_message")).toEqual([expect.objectContaining({ text, session_id: SESSION })]);
    const [models] = modelLists(channel);
    replyModels(channel, models.id, ALPHA, "high", ALPHA_LAUNCH.available_thinking_levels);
    await expectLaunchPreset(screen, ALPHA, "high");
  } finally { animate.mockRestore(); observer.disconnect(); await screen.unmount(); }
});

test.each(["ready", "wrong session", "runtime replaced", "disconnect"] as const)("a launch without catalog or overrides never silently loses its first draft (%s)", async mode => {
  harness.launchCatalogFailure = true;
  const screen = await mountNewWorkspace();
  try {
    const text = "你好";
    await screen.getByTestId("chat-first-input").fill(text);
    await screen.getByTestId("chat-first-send").click();
    harness.slots = [slot];
    harness.relays[0].emit("control", discovery(true));
    const channel = await waitForHello();
    if (mode === "disconnect") harness.relays[0].emit("state", "closed");
    else readySession(channel, true, mode === "wrong session" ? crypto.randomUUID() : SESSION);
    if (mode === "runtime replaced") {
      const changed = discovery(true);
      changed.endpoints[0].runtime_instance_id = crypto.randomUUID();
      harness.relays[0].emit("control", changed);
    }
    const messages = () => channel.frames.filter(frame => frame.type === "user_message");
    if (mode === "ready") {
      await vi.waitFor(() => expect(messages()).toHaveLength(1));
      expect(messages()[0]).toMatchObject({ text, ...modelRequestScope(channel) });
      expect(channel.frames.some(frame => frame.type === "ping" || frame.type === "model_set" || frame.type === "thinking_set")).toBe(false);
    } else {
      await expectColdFailure(screen, text, { started: true });
      expect(messages()).toHaveLength(0);
      if (mode === "runtime replaced") {
        await screen.getByRole("button", RETRY_SEND).click();
        await expect.element(screen.getByText("The original target is no longer available", { exact: true })).toBeVisible();
        expect(controlTraffic().filter(({ request }) => request.type === "start_slot")).toHaveLength(1);
      }
    }
    await screen.getByTestId("chat-new").click();
    await expect.element(screen.getByTestId("chat-first-input")).toHaveValue(mode === "ready" ? "" : text);
  } finally { await screen.unmount(); }
});

test.each(["success", "sync failure", "branch reset", "session replaced", "session replaced reset", "conflict reset", "invalid cursor reset", "rehello wrong session", "rehello runtime replaced", "rehello disconnect"] as const)("a first message with no presets waits for history synchronization (%s)", async mode => {
  harness.launchCatalogFailure = true;
  const screen = await mountNewWorkspace();
  try {
    const text = "First message after sync";
    await screen.getByTestId("chat-first-input").fill(text);
    await screen.getByTestId("chat-first-send").click();
    harness.slots = [slot];
    harness.relays[0].emit("control", discovery(true));
    const channel = await waitForHello();
    const hello = channel.frames.find(frame => frame.type === "session_hello")!;
    channel.emit({ protocol_version: 3, type: "session_ready", target_channel_id: channel.channelId, in_reply_to: hello.id,
      session_id: SESSION, leaf_id: null, head_seq: 1, self_sender_ref: "self", tool_details: 1 });
    await vi.waitFor(() => expect(channel.frames.some(frame => frame.type === "session_sync")).toBe(true));
    const sync = channel.frames.find(frame => frame.type === "session_sync")!;
    const messages = () => channel.frames.filter(frame => frame.type === "user_message");
    expect(messages()).toHaveLength(0);
    await expect.element(screen.getByRole("button", { name: "Pi commands", exact: true })).toBeDisabled();
    const models = modelLists(channel).at(-1)!;
    replyModels(channel, models.id, ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels);
    expect(messages()).toHaveLength(0);
    const rehello = mode === "branch reset" || mode.startsWith("rehello");
    const terminalReset = mode === "session replaced reset" ? "session_replaced" : mode === "conflict reset" ? "conflict" : mode === "invalid cursor reset" ? "invalid_cursor" : null;
    if (mode === "session replaced" || terminalReset) {
      if (mode === "session replaced") channel.emit({ protocol_version: 3, type: "bye", session_id: SESSION, leaf_id: null, reason: "session_replaced" });
      else if (terminalReset) channel.emit({ protocol_version: 3, type: "reset", target_channel_id: channel.channelId, session_id: SESSION, leaf_id: null, reason: terminalReset });
      await vi.waitFor(() => expect(channel.closed).toBe(true));
      expect(harness.channels).toHaveLength(1);
    } else if (rehello) {
      resetSession(channel);
      await vi.waitFor(() => expect(harness.channels).toHaveLength(2));
      expect(channel.closed).toBe(true);
      const replacement = harness.channels[1];
      expect(replacement.frames.some(frame => frame.type === "session_hello")).toBe(true);
      if (mode === "rehello disconnect") harness.relays[0].emit("state", "closed");
      else if (mode === "rehello runtime replaced") {
        const changed = discovery(true);
        changed.endpoints[0].runtime_instance_id = crypto.randomUUID();
        harness.relays[0].emit("control", changed);
      } else readySession(replacement, true, mode === "rehello wrong session" ? crypto.randomUUID() : SESSION);
      if (mode === "branch reset") {
        await vi.waitFor(() => expect(replacement.frames.filter(frame => frame.type === "user_message")).toHaveLength(1));
        expect(replacement.frames.find(frame => frame.type === "user_message")).toMatchObject({ text, session_id: SESSION });
        expect(document.body.textContent).not.toContain(LAUNCH_FAILURE);
      }
    } else if (mode === "sync failure") channel.emit({ protocol_version: 3, type: "protocol_error", target_channel_id: channel.channelId,
      in_reply_to: sync.id, code: "internal_error", message: "Could not synchronize" });
    else channel.emit({ protocol_version: 3, type: "session_history_chunk", target_channel_id: channel.channelId, in_reply_to: sync.id,
      session_id: SESSION, leaf_id: null, chunk_index: 0, fragments: [], final_chunk: true, eos: true,
      events: [{ event_id: "existing-record", event_seq: 1, session_id: SESSION, leaf_id: null, timestamp: 1, group_id: "existing-run",
        kind: "assistant", status: "complete", blocks: [{ type: "text", text: "Existing record" }] }] });
    const succeeded = mode === "success" || mode === "branch reset";
    if (mode === "success") {
      await vi.waitFor(() => expect(messages()).toHaveLength(1));
      expect(messages()[0]).toMatchObject({ text });
      await expect.element(screen.getByPlaceholder("Message your agent…")).toHaveValue("");
      replyModels(channel, models.id, ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels);
      expect(messages()).toHaveLength(1);
    } else if (!succeeded) {
      await expectColdFailure(screen, text, { started: true });
      expect(messages()).toHaveLength(0);
    }
    await screen.getByTestId("chat-new").click();
    await expect.element(screen.getByTestId("chat-first-input")).toHaveValue(succeeded ? "" : text);
  } finally { await screen.unmount(); }
});

test("native input keeps the next draft while the previous long send is still shrinking the Composer", async () => {
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(true);
    const channel = await waitForHello();
    readySession(channel, true);
    const input = screen.getByPlaceholder("Message your agent…");
    const send = screen.getByRole("button", { name: "Send message", exact: true });
    for (let index = 0; index < 3; index++) {
      await input.fill(`Previous ${index}: ${"long message ".repeat(400)}`);
      await send.click();
      await expect.element(input).toHaveValue("");
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      expect(document.querySelector(".pwa-chat-footer[data-own-send]")).not.toBeNull();
      const next = `Next draft ${index}`;
      await input.fill(next);
      await expect.element(input).toHaveValue(next);
      await expect.element(send).toBeEnabled();
      await expect.poll(() => document.querySelector(".pwa-chat-footer[data-own-send]")).toBeNull();
      await expect.element(input).toHaveValue(next);
    }
  } finally { await screen.unmount(); }
});

test("a failed startup replaces the delayed static mark without waiting for the minimum duration", async () => {
  const failure = Promise.withResolvers<never>();
  const identity = vi.spyOn(getPwaDatabase().identities, "get").mockReturnValueOnce(Dexie.Promise.resolve(failure.promise));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const screen = await renderPwa(<PwaApp />);
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    const mark = () => document.querySelector(".pwa-loading-mark");
    await act(async () => { vi.advanceTimersByTime(299); });
    expect(mark()).toBeNull();
    await act(async () => { vi.advanceTimersByTime(1); });
    const svg = mark()!;
    expect(svg).toBeVisible();
    expect(svg.getAnimations({ subtree: true })).toHaveLength(0);
    expect(svg.getBoundingClientRect()).toMatchObject({ width: 80, height: 80 });
    expect(svg.closest('[role="status"]')?.querySelector(".pwa-sr-only")).toHaveTextContent("Opening local workspace…");
    await act(async () => { failure.reject(new Error("indexeddb_unavailable")); });
    expect(mark()).toBeNull();
    expect(document.querySelector(".pwa-startup-error")).toBeVisible();
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = previous;
    vi.useRealTimers();
    identity.mockRestore();
    await screen.unmount();
  }
});

test("new-session input is read-only when all paired computers are offline", async () => {
  harness.slots = [];
  const screen = await renderPwa(<PwaApp />);
  try {
    await expect.element(screen.getByRole("heading", { name: "No computers online", exact: true })).toBeVisible();
    await expect.element(screen.getByTestId("chat-first-input")).toHaveAttribute("readonly");
    await expect.element(screen.getByTestId("chat-target-computer")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("chat-first-send")).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Add attachments", exact: true })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Manage paired computers", exact: true })).toBeEnabled();
  } finally { await screen.unmount(); }
});

const OVERRIDE_DRAFT = "  First draft with overrides\n ";

function launchWrites(channel: TestChannel) {
  return channel.frames.filter((frame) => frame.type === "model_set" || frame.type === "thinking_set");
}
function launchHandoffFrames(channel: TestChannel) {
  return channel.frames.filter((frame) => frame.type === "user_message"
    || (frame.type.startsWith("attachment_") && frame.type !== "attachment_capabilities_request"));
}
function expectManualStarts(model: WireModel, thinking: ThinkingLevel, count = 1) {
  const starts = controlTraffic().filter(({ request }) => request.type === "start_slot");
  expect(starts).toHaveLength(count);
  for (const { route, request } of starts) {
    expect(route.device_id).toBe(DEVICE);
    expect(request).toMatchObject({ project_id: PROJECT,
      model_choice: { groupId: null, provider: model.provider, modelId: model.id, thinkingLevel: thinking } });
    expect(request).not.toHaveProperty("expected_default");
    expect(request).not.toHaveProperty("provider_selection");
  }
  return starts;
}
async function prepareOverrideSession(screen: Awaited<ReturnType<typeof renderPwa>>, model: WireModel) {
  const channel = await beginColdLaunch(screen, OVERRIDE_DRAFT);
  expectManualStarts(model, "high");
  readySession(channel, true);
  await vi.waitFor(() => expect(channel.frames.some((frame) => frame.type === "attachment_capabilities_request")).toBe(true));
  replyAttachmentCapabilities(channel);
  await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveAttribute("readonly");
  await expect.element(screen.getByRole("button", { name: "Starting session and sending message…", exact: true })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Add attachments", exact: true })).toBeDisabled();
  await firstModelsRequest(channel);
  expect(launchWrites(channel)).toHaveLength(0);
  expect(launchHandoffFrames(channel)).toHaveLength(0);
  return channel;
}

async function retryOverrideSession(screen: Awaited<ReturnType<typeof renderPwa>>) {
  await screen.getByRole("button", RETRY_SEND).click();
  const channel = await waitForHello(1);
  readySession(channel, true);
  await vi.waitFor(() => expect(channel.frames.some(frame => frame.type === "attachment_capabilities_request")).toBe(true));
  replyAttachmentCapabilities(channel);
  await firstModelsRequest(channel);
  expect(launchWrites(channel)).toEqual([]);
  expect(launchHandoffFrames(channel)).toEqual([]);
  return channel;
}

async function expectOverrideDraftRetained(screen: Awaited<ReturnType<typeof renderPwa>>, channel: TestChannel, expectedWrites: number) {
  await expectColdFailure(screen, OVERRIDE_DRAFT, { started: true });
  expect(launchHandoffFrames(channel)).toHaveLength(0);
  expect(launchWrites(channel)).toHaveLength(expectedWrites);
  await expect.element(screen.getByRole("group", { name: "one.txt", exact: true })).toBeVisible();
  await expect.element(screen.getByRole("group", { name: "two.txt", exact: true })).toBeVisible();
  expect(channel.closed).toBe(false);
}

test("launch override readback failure retries on the started session without another start", async () => {
  const screen = await mountNewWorkspace();
  try {
    await expectLaunchPreset(screen, ALPHA, "medium");
    await chooseHighThinking(screen);
    const channel = await prepareOverrideSession(screen, ALPHA);
    const [readback] = modelLists(channel);
    expect(readback).toMatchObject(modelRequestScope(channel));
    expect(launchWrites(channel)).toHaveLength(0);
    expect(launchHandoffFrames(channel)).toHaveLength(0);
    replyModels(channel, readback.id, { ...ALPHA, provider: "other-provider" }, "high", ALPHA_LAUNCH.available_thinking_levels);
    await expectOverrideDraftRetained(screen, channel, 0);
    const bubble = document.querySelector(".pwa-message.user");
    const restarted = await retryOverrideSession(screen);
    expectManualStarts(ALPHA, "high", 1);
    const retryReadback = modelLists(restarted)[0];
    replyModels(restarted, retryReadback.id, ALPHA, "high", ALPHA_LAUNCH.available_thinking_levels);
    const uploaded = await completeLaunchUploads(restarted);
    expect(uploaded.map(item => item.file_name)).toEqual(["one.txt", "two.txt"]);
    expect(restarted.frames.filter(frame => frame.type === "user_message")).toEqual([expect.objectContaining({ text: OVERRIDE_DRAFT, attachment_ids: uploaded.map(item => item.attachment_id) })]);
    expect(document.querySelector(".pwa-message.user")).toBe(bubble);
    expect(launchWrites(channel)).toHaveLength(0);
  } finally { await screen.unmount(); }
});


test.each(["confirmed", "different"] as const)("branch rehello repeats only the launch configuration readback (%s)", async mode => {
  const screen = await mountNewWorkspace();
  try {
    await expectLaunchPreset(screen, ALPHA, "medium");
    await chooseHighThinking(screen);
    const channel = await prepareOverrideSession(screen, ALPHA);
    expect(launchWrites(channel)).toHaveLength(0);
    resetSession(channel);
    await vi.waitFor(() => expect(harness.channels).toHaveLength(2));
    const replacement = harness.channels[1];
    readySession(replacement, true);
    await vi.waitFor(() => expect(replacement.frames.some(frame => frame.type === "attachment_capabilities_request")).toBe(true));
    replyAttachmentCapabilities(replacement);
    const query = await firstModelsRequest(replacement);
    expect(launchHandoffFrames(replacement)).toEqual([]);
    flushSync(() => replyModels(replacement, modelLists(channel)[0].id, ALPHA, "high", ALPHA_LAUNCH.available_thinking_levels));
    expect(launchHandoffFrames(replacement)).toEqual([]);
    replyModels(replacement, query.id, ALPHA, mode === "confirmed" ? "high" : "medium", ALPHA_LAUNCH.available_thinking_levels);
    if (mode === "confirmed") {
      const uploaded = await completeLaunchUploads(replacement);
      expect(replacement.frames.filter(frame => frame.type === "user_message")).toEqual([expect.objectContaining({
        text: OVERRIDE_DRAFT, attachment_ids: uploaded.map(item => item.attachment_id),
      })]);
      expect(document.body.textContent).not.toContain(LAUNCH_FAILURE);
    } else await expectOverrideDraftRetained(screen, replacement, 0);
    expect(launchWrites(replacement)).toHaveLength(0);
    expect(launchWrites(channel)).toHaveLength(0);
    expectManualStarts(ALPHA, "high", 1);
  } finally { await screen.unmount(); }
});

test.each(["success", "wrong model provider", "wrong thinking level"] as const)("launch override requires a matching model and thinking readback (%s)", async mode => {
  const screen = await mountNewWorkspace();
  try {
    await expectLaunchPreset(screen, ALPHA, "medium");
    await showLaunchModels(screen);
    await modelChoice(screen, GAMMA).click();
    await expectLaunchPreset(screen, GAMMA, "medium");
    await chooseHighThinking(screen);
    await expectLaunchPreset(screen, GAMMA, "high");
    let channel = await prepareOverrideSession(screen, GAMMA);
    const [readback] = modelLists(channel);
    expect(readback).toMatchObject(modelRequestScope(channel));
    expect(launchWrites(channel)).toHaveLength(0);
    expect(launchHandoffFrames(channel)).toHaveLength(0);
    flushSync(() => {
      replyModels(channel, readback.id, GAMMA, "high", GAMMA_LAUNCH.available_thinking_levels, { target_channel_id: "wrong-channel" });
      replyModels(channel, "unrelated-request", GAMMA, "high", GAMMA_LAUNCH.available_thinking_levels);
    });
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveAttribute("readonly");
    expect(launchHandoffFrames(channel)).toHaveLength(0);

    const mismatched = mode === "wrong model provider" ? { ...GAMMA, provider: "other-provider" } : GAMMA;
    const thinking = mode === "wrong thinking level" ? "medium" : "high";
    replyModels(channel, readback.id, mismatched, thinking, GAMMA_LAUNCH.available_thinking_levels);
    if (mode !== "success") {
      await expectOverrideDraftRetained(screen, channel, 0);
      const bubble = document.querySelector(".pwa-message.user");
      channel = await retryOverrideSession(screen);
      replyModels(channel, modelLists(channel)[0].id, GAMMA, "high", GAMMA_LAUNCH.available_thinking_levels);
      expect(document.querySelector(".pwa-message.user")).toBe(bubble);
    }

    await vi.waitFor(() => expect(launchHandoffFrames(channel).map(({ type }) => type)).toEqual(["attachment_status_request", "attachment_status_request"]));
    const liveInput = screen.getByPlaceholder(LIVE_INPUT);
    await expect.element(liveInput).not.toHaveAttribute("readonly");
    await expect.element(liveInput).toHaveValue("");
    await expect.element(screen.getByText(OVERRIDE_DRAFT.trim(), { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Add attachments", exact: true })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Cancel one.txt", exact: true })).toBeEnabled();
    (liveInput.element() as HTMLTextAreaElement).form!.requestSubmit();
    addColdFiles([new File(["unwanted"], "extra.txt", { type: "text/plain" })]);
    expect(launchHandoffFrames(channel).filter(({ type }) => type === "attachment_status_request")).toHaveLength(2);
    const uploaded = await completeLaunchUploads(channel);
    expect(uploaded.map(({ file_name }) => file_name)).toEqual(["one.txt", "two.txt"]);
    expect(channel.frames.find((frame) => frame.type === "user_message")).toMatchObject({ text: OVERRIDE_DRAFT, attachment_ids: uploaded.map(({ attachment_id }) => attachment_id) });
    expect(modelLists(channel)).toHaveLength(1);
    expect(launchWrites(channel)).toHaveLength(0);
    expectManualStarts(GAMMA, "high", 1);
    await expect.element(liveInput).not.toHaveAttribute("readonly");
    await screen.getByTestId("chat-new").click();
    await expect.element(screen.getByTestId("chat-first-input")).toHaveValue("");
    await expect.element(screen.getByRole("button", { name: "Remove one.txt", exact: true })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Remove two.txt", exact: true })).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test.each(['launch', 'configuration', 'changed preset'] as const)('W47 rechecks configuration before resuming an interrupted %s upload', async mode => {
  const kind = mode === 'changed preset' ? 'launch' : mode;
  const screen = kind === 'launch' ? await mountNewWorkspace() : (await enterSession(true)).screen;
  try {
    const model = kind === 'launch' ? ALPHA : BETA_REASONING;
    const levels = ALPHA_LAUNCH.available_thinking_levels;
    const text = kind === 'launch' ? OVERRIDE_DRAFT : 'only after checking';
    let original: TestChannel;
    if (kind === 'launch') {
      await expectLaunchPreset(screen, ALPHA, 'medium');
      await chooseHighThinking(screen);
      original = await prepareOverrideSession(screen, ALPHA);
      replyModels(original, modelLists(original)[0].id, model, 'high', levels);
    } else {
      original = harness.channels[0];
      replyAttachmentCapabilities(original);
      await selectAttachmentBatch(screen, ['first.txt']);
      const read = await firstModelsRequest(original);
      await showLaunchModels(screen);
      replyModels(original, read.id, ALPHA, 'medium', levels, { models: [LISTED_ALPHA, LISTED_BETA_REASONING] });
      await modelChoice(screen, model).click();
      await screen.getByPlaceholder(LIVE_INPUT).fill(text);
      await screen.getByRole('button', { name: 'Send message', exact: true }).click();
      replyModelSet(original, launchWrites(original)[0].id, model, 'medium', levels);
    }
    const ids = (channel: TestChannel) => channel.frames.filter(f => f.type === 'attachment_status_request').map(f => f.upload_id);
    await vi.waitFor(() => expect(ids(original)).toHaveLength(kind === 'launch' ? 2 : 1));
    const relay = harness.relays[0];
    const before = relay.subscriptions.length;
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(relay.subscriptions.length).toBeGreaterThan(before));
    relay.emit('control', discovery(true));
    const replacement = await waitForHello(1);
    expect(replacement.channelId).toBe(original.channelId);
    readySession(replacement, true);
    const query = await firstModelsRequest(replacement);
    expect(ids(replacement)).toEqual([]);
    replyModels(replacement, query.id, model, mode === 'launch' ? 'high' : 'medium', levels);
    if (mode === 'changed preset') {
      await expect.element(screen.getByText(LAUNCH_FAILURE, { exact: false }).first()).toBeVisible();
      expect(launchHandoffFrames(replacement)).toEqual([]);
      return;
    }
    await vi.waitFor(() => expect(replacement.frames.some(f => f.type === 'attachment_capabilities_request')).toBe(true));
    replyAttachmentCapabilities(replacement);
    await vi.waitFor(() => expect(ids(replacement).sort()).toEqual(ids(original).sort()));
    await completeLaunchUploads(replacement);
    expect(launchWrites(replacement)).toEqual([]);
    expect(sentUserMessages(original)).toEqual([]);
    expect(sentUserMessages(replacement)).toMatchObject([{ text }]);
  } finally { await screen.unmount(); }
});

test.each([0, 1_100])("cold uploads outlive the control handshake budget while each upload request stays responsive (chunk read delay: %i ms)", { timeout: DEFAULT_CONTROL_TIMEOUT_MS + 15_000 }, async (chunkReadDelayMs) => {
  const screen = await mountNewWorkspace();
  const historyReads = vi.spyOn(HistoryReadBudget.prototype, "run");
  try {
    // 在首发前接管时钟，让握手和后续每个上传请求使用同一条时间线。
    installLaunchClock();
    const channel = await beginColdLaunch(screen);
    readySession(channel, true);
    await vi.waitFor(() => expect(channel.frames.some((frame) => frame.type === "attachment_capabilities_request")).toBe(true));
    replyAttachmentCapabilities(channel);
    const beforePreparation = Date.now();
    // 空会话也会在后台核对 IndexedDB 历史。等它和文件哈希都完成再快进，避免误触发 5s 历史超时、回滚首发。
    await vi.waitFor(() => {
      expect(channel.frames.filter((frame) => frame.type === "attachment_status_request")).toHaveLength(2);
      expect(historyReads).toHaveBeenCalled();
      expect(historyReads.mock.settledResults.every(result => result.type === "fulfilled")).toBe(true);
    }, { timeout: LAUNCH_UPLOAD_REAL_TIMEOUT_MS, interval: 0 });
    expect(Date.now()).toBe(beforePreparation);
    // 两次均在逐请求 15s 超时内回应，总上传时间跨过控制阶段的 15s；不是假成功回执。
    const delay = Math.ceil(DEFAULT_CONTROL_TIMEOUT_MS / 2) + 250;
    await vi.advanceTimersByTimeAsync(delay);
    for (const request of channel.frames.filter((frame) => frame.type === "attachment_status_request")) {
      channel.emit({ protocol_version: 3, type: "attachment_error", target_channel_id: channel.channelId, session_id: SESSION,
        in_reply_to: request.id, upload_id: request.upload_id, upload_scope: "launch-lease", code: "not_found", retryable: false });
    }
    await vi.waitFor(() => expect(channel.frames.filter((frame) => frame.type === "attachment_begin")).toHaveLength(2),
      { timeout: LAUNCH_UPLOAD_REAL_TIMEOUT_MS, interval: 0 });
    expect(Date.now()).toBe(beforePreparation + delay);
    await vi.advanceTimersByTimeAsync(delay);
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).not.toHaveAttribute("readonly");
    await expect.element(screen.getByRole("button", { name: "Add attachments", exact: true })).toBeDisabled();
    // 此时整文件哈希已完成，只延迟分片的真实读取结果。
    const chunkReadsReady = Promise.withResolvers<void>();
    let pendingReads = 0;
    const read = Blob.prototype.arrayBuffer;
    const slowRead = chunkReadDelayMs ? vi.spyOn(Blob.prototype, "arrayBuffer").mockImplementation(async function (this: Blob) {
      const bytes = await read.call(this);
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, chunkReadDelayMs);
        if (++pendingReads === 2) chunkReadsReady.resolve();
      });
      return bytes;
    }) : undefined;
    try {
      const beforeUpload = Date.now();
      const finish = completeLaunchUploads(channel);
      const [uploaded] = await Promise.all([finish, (async () => {
        if (!slowRead) return;
        await chunkReadsReady.promise;
        expect(channel.frames.filter((frame) => frame.type === "upload")).toHaveLength(0);
        expect(Date.now()).toBe(beforeUpload);
        await vi.advanceTimersByTimeAsync(chunkReadDelayMs);
      })()]);
      expect(Date.now()).toBe(beforeUpload + chunkReadDelayMs);
      if (slowRead) expect(slowRead).toHaveBeenCalledTimes(2);
      expect(channel.frames.find((frame) => frame.type === "user_message")).toMatchObject({ attachment_ids: uploaded.map(({ attachment_id }) => attachment_id) });
    } finally { slowRead?.mockRestore(); }
    await expect.element(screen.getByPlaceholder("Message your agent…")).not.toHaveAttribute("readonly");
    await vi.waitFor(() => expect(readStoredDrafts()[NEW_SESSION_DRAFT_KEY]).toBeUndefined());
  } finally { historyReads.mockRestore(); vi.useRealTimers(); await screen.unmount(); }
});

test("mobile cold draft retains a pasted image and its preview when switching projects", async () => {
  await page.viewport(390, 844);
  harness.extraProject = true;
  const screen = await mountNewWorkspace();
  const create = vi.spyOn(URL, "createObjectURL");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  let previewUrl: string | undefined;
  try {
    const input = screen.getByTestId("chat-first-input");
    const send = screen.getByTestId("chat-first-send");
    await expect.element(send).toBeDisabled();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const png = Uint8Array.from(atob(canvas.toDataURL().split(",")[1]!), char => char.charCodeAt(0));
    const image = new File([png], "sketch.png", { type: "image/png" });
    const clipboardData = new DataTransfer();
    clipboardData.items.add(image);
    const textarea = input.element();
    textarea.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
    await expect.element(send).toBeEnabled();
    const remove = screen.getByRole("button", { name: "Remove sketch.png", exact: true });
    await expect.element(remove).toBeVisible();
    const imageUrls = () => create.mock.calls.flatMap(([blob], index) => blob === image ? [create.mock.results[index].value] : []);
    expect(imageUrls()).toHaveLength(1);
    [previewUrl] = imageUrls();

    await input.fill("Keep the draft for the other project");
    const project = screen.getByTestId("chat-target-project");
    await project.click();
    await screen.getByTestId("chat-project").filter({ hasText: "Other project" }).click();
    await expect.element(project).toHaveTextContent("Other project");
    await expect.element(input).toHaveValue("Keep the draft for the other project");
    expect(input.element()).toBe(textarea);
    await expect.element(remove).toBeVisible();
    await expect.element(send).toBeEnabled();
    expect(imageUrls()).toEqual([previewUrl]);
    expect(revoke).not.toHaveBeenCalledWith(previewUrl);
    expect(harness.channels).toHaveLength(0);
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
  } finally {
    await screen.unmount();
    const revoked = revoke.mock.calls.flat();
    revoke.mockRestore();
    create.mockRestore();
    if (previewUrl) expect(revoked).toContain(previewUrl);
  }
});

test("attachment-only launch keeps distinct same-name local previews and maps progress by receipt until takeover", async () => {
  const screen = await mountNewWorkspace();
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  try {
    const canvas = document.createElement("canvas");
    const files = ["black", "white"].map((color, index) => {
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const png = Uint8Array.from(atob(canvas.toDataURL().split(",")[1]!), c => c.charCodeAt(0));
      return new File([png, new Uint8Array((index + 2) * ATTACHMENT_CHUNK_BYTES - png.length)], "same.png", { type: "image/png" });
    });
    addColdFiles(files);
    const sources = () => Array.from(document.querySelectorAll<HTMLImageElement>(".pwa-attachment-tile-image"), image => image.src);
    await expect.poll(() => new Set(sources()).size).toBe(2);
    const original = sources();
    await screen.getByTestId("chat-first-send").click();
    const bubble = document.querySelector(".pwa-message.user")!;
    expect(bubble.querySelectorAll(".pwa-attachment-tile")).toHaveLength(2);
    expect(sources()).toEqual(original);
    expect(bubble.querySelectorAll('button[aria-label="Remove same.png"]:enabled')).toHaveLength(2);
    harness.slots = [slot]; harness.relays[0].emit("control", discovery(true));
    const channel = await waitForHello();
    readySession(channel, true);
    await vi.waitFor(() => expect(channel.frames.some(frame => frame.type === "attachment_capabilities_request")).toBe(true));
    expect(sources()).toEqual(original);
    replyAttachmentCapabilities(channel);
    const requests = () => channel.frames.filter(frame => frame.type === "attachment_status_request");
    await vi.waitFor(() => expect(requests()).toHaveLength(2));
    for (const request of requests().reverse()) channel.emit({ protocol_version: 3, type: "attachment_error", target_channel_id: channel.channelId, session_id: SESSION,
      in_reply_to: request.id, upload_id: request.upload_id, upload_scope: "launch-lease", code: "not_found", retryable: false });
    const begins = () => channel.frames.filter(frame => frame.type === "attachment_begin");
    await vi.waitFor(() => expect(begins()).toHaveLength(2));
    for (const begin of begins()) channel.emit({ protocol_version: 3, type: "attachment_state", target_channel_id: channel.channelId, session_id: SESSION,
      in_reply_to: begin.id, upload_id: begin.upload_id, upload_scope: "launch-lease", status: "receiving", received_bytes: 0 });
    const chunks = () => channel.frames.filter(frame => frame.type === "upload");
    await vi.waitFor(() => expect(chunks()).toHaveLength(ATTACHMENT_MAX_IN_FLIGHT));
    const firstBlocks = chunks().filter(chunk => chunk.offset === 0);
    expect(new Set(firstBlocks.map(chunk => chunk.upload_id)).size).toBe(2);
    for (const chunk of firstBlocks) channel.emit({ protocol_version: 3, type: "attachment_state", target_channel_id: channel.channelId, session_id: SESSION,
      in_reply_to: chunk.id, upload_id: chunk.upload_id, upload_scope: "launch-lease", status: "receiving", received_bytes: chunk.length });
    await expect.poll(() => Array.from(bubble.querySelectorAll('[role="progressbar"]'), el => el.getAttribute("aria-valuenow"))).toEqual(["50", "33"]);
    expect(sources()).toEqual(original);
    expect(bubble.querySelectorAll('button[aria-label="Cancel same.png"]:enabled')).toHaveLength(2);
    expect(revoke.mock.calls.flat().some(url => original.includes(url))).toBe(false);
    await completeLaunchUploads(channel, true);
    await expect.poll(() => bubble.querySelectorAll(".pwa-attachment-tile").length).toBe(0);
    expect(document.querySelector(".pwa-message.user")).toBe(bubble);
    expect(bubble.textContent).toContain("same.png");
    for (const url of original) expect(revoke).toHaveBeenCalledWith(url);
  } finally { await screen.unmount(); revoke.mockRestore(); }
});

test("cold first-message attachments stay in the same bubble while the empty composer waits for upload capability", async () => {
  await page.viewport(1600, 900);
  harness.launchPreview = { default_model: ALPHA_LAUNCH, thinking_level: "medium", has_commands: true, branch: "upload-branch" };
  const screen = await mountNewWorkspace();
  const surface = screen.getByRole("complementary", { name: "Session status", exact: true });
  try {
    await expect.element(surface).toHaveTextContent("upload-branch");
    const channel = await beginColdLaunch(screen);
    readySession(channel, true);
    await vi.waitFor(() => expect(channel.frames.some((frame) => frame.type === "attachment_capabilities_request")).toBe(true));
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveValue("");
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveAttribute("readonly");
    await expect.element(screen.getByRole("group", { name: "one.txt", exact: true })).toBeVisible();
    expect(channel.frames.some((frame) => frame.type === "user_message" || frame.type === "attachment_begin")).toBe(false);
    await vi.waitFor(() => expect(readStoredDrafts()[NEW_SESSION_DRAFT_KEY]).toBe("  Whole batch\n "));
    const bubble = document.querySelector(".pwa-message.user");
    replyAttachmentCapabilities(channel);
    await vi.waitFor(() => expect(channel.frames.filter((frame) => frame.type === "attachment_status_request")).toHaveLength(2));
    const cancel = screen.getByRole("button", { name: "Cancel one.txt", exact: true });
    await expect.element(cancel).toBeEnabled();
    expect(cancel.element().closest(".pwa-message.user")).toBe(bubble);
    await expect.element(surface.getByText(ALPHA.name, { exact: true })).toBeVisible();
    await expect.element(surface.getByText("medium", { exact: true })).toBeVisible();
    await expect.element(surface).toHaveTextContent("upload-branch");
    // 正式状态早于上传完成，后续气泡交接不能覆盖已确认的分支。
    const lease = channel.frames.findLast(frame => frame.type === "session_status_subscribe")!;
    channel.emit({ protocol_version: 3, type: "session_status", target_channel_id: channel.channelId, session_id: SESSION, leaf_id: null,
      subscription_id: lease.id, in_reply_to: lease.id, status: { context: null, usage: { input: 0, output: 0, cache_read: 0,
        cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null }, branch: "confirmed-branch", extensions: [] } });
    await expect.element(surface).toHaveTextContent("confirmed-branch");
    await expect.element(surface).not.toHaveTextContent("upload-branch");
    const uploaded = await completeLaunchUploads(channel);
    const messages = channel.frames.filter((frame) => frame.type === "user_message");
    expect(uploaded.map(({ file_name }) => file_name)).toEqual(["one.txt", "two.txt"]);
    expect(messages[0]).toMatchObject({ text: "  Whole batch\n ", attachment_ids: uploaded.map(({ attachment_id }) => attachment_id) });
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).not.toHaveAttribute("readonly");
    await expect.element(surface).toHaveTextContent("confirmed-branch");
    expect(document.querySelector(".pwa-message.user")).toBe(bubble);
    await vi.waitFor(() => expect(readStoredDrafts()[NEW_SESSION_DRAFT_KEY]).toBeUndefined());
    readySession(channel, true);
    expect(channel.frames.filter((frame) => frame.type === "user_message")).toHaveLength(1);
    await screen.getByTestId("chat-new").click();
    await expect.element(screen.getByTestId("chat-first-input")).toHaveValue("");
    await expect.element(screen.getByRole("button", { name: "Remove one.txt", exact: true })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Remove two.txt", exact: true })).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test.each(["unsupported", "switch", "capability timeout"] as const)("cold launch preserves its original intent: %s",  { timeout: DEFAULT_CONTROL_TIMEOUT_MS + 10_000 }, async (mode) => {
  const screen = await mountNewWorkspace();
  try {
    if (mode === "capability timeout") installLaunchClock();
    const channel = await beginColdLaunch(screen);
    readySession(channel, mode !== "unsupported");
    if (mode !== "unsupported") {
      await vi.waitFor(() => expect(channel.frames.some((frame) => frame.type === "attachment_capabilities_request")).toBe(true));
      if (mode === "capability timeout") await vi.advanceTimersByTimeAsync(DEFAULT_CONTROL_TIMEOUT_MS);
      else {
        replyAttachmentCapabilities(channel);
        await vi.waitFor(() => expect(channel.frames.filter((frame) => frame.type === "attachment_status_request")).toHaveLength(2));
      }
    }
    if (mode === 'switch') {
      await screen.getByTestId('chat-new').click();
      const input = screen.getByTestId('chat-first-input');
      await expect.element(input).toHaveValue('');
      await input.fill('new draft');
      expect(document.querySelector('.pwa-message.user')).toBeNull();
      await completeLaunchUploads(channel);
      await expect.element(input).toHaveValue('new draft');
      expect(channel.frames.some(frame => frame.type === 'attachment_cancel')).toBe(false);
      return;
    } else {
      await expectColdFailure(screen, "Whole batch", { started: true });
      await expect.element(screen.getByRole("group", { name: "one.txt", exact: true })).toBeVisible();
      await expect.element(screen.getByRole("group", { name: "two.txt", exact: true })).toBeVisible();
    }
    expect(channel.frames.some((frame) => frame.type === "user_message")).toBe(false);
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

const ATTACHMENT_BATCH_FILES = ["a.txt", "b.txt", "c.txt"] as const;
const NEXT_ATTACHMENT_DRAFT = "A different message already being edited";
const attachmentAction = (screen: Awaited<ReturnType<typeof renderPwa>>, action: string, name: string) =>
  screen.getByRole("button", { name: `${action} ${name}`, exact: true });
const sentUserMessages = (channel: TestChannel) => channel.frames.filter((frame) => frame.type === "user_message");

function setAttachmentTestWorking(channel: TestChannel, working: boolean) {
  harness.relays[0].emit("control", { type: "endpoint_upserted", device_id: DEVICE, control_runtime_id: CONTROL,
    endpoint: { endpoint_id: SLOT, runtime_instance_id: RUNTIME, metadata: { name: "Test session", working } } });
  channel.emit({ type: "execution_state", protocol_version: 3, session_id: SESSION, leaf_id: null,
    ...(working ? { group_id: "previous-turn" } : {}), background_active: false });
}

async function selectAttachmentBatch(screen: Awaited<ReturnType<typeof renderPwa>>, names: readonly string[]) {
  await expect.element(screen.getByRole("button", { name: "Add attachments", exact: true })).toBeEnabled();
  addColdFiles(names.map(name => new File([name], name, { type: "text/plain" })));
  for (const name of names) await expect.element(attachmentAction(screen, "Remove", name)).toBeVisible();
}

async function expectNextDraftBlocked(screen: Awaited<ReturnType<typeof renderPwa>>, channel: TestChannel) {
  const input = screen.getByPlaceholder(LIVE_INPUT);
  await expect.element(input).toHaveValue("");
  await expect.element(input).not.toHaveAttribute("readonly");
  await input.fill(NEXT_ATTACHMENT_DRAFT);
  await expect.element(input).toHaveValue(NEXT_ATTACHMENT_DRAFT);
  await expect.poll(() => document.querySelector<HTMLButtonElement>(".pwa-composer-send")?.disabled).toBe(true);
  await expect.element(screen.getByRole("button", { name: "Add attachments", exact: true })).toBeDisabled();
  (input.element() as HTMLTextAreaElement).form!.requestSubmit();
  addColdFiles([new File(["not accepted"], "extra.txt", { type: "text/plain" })]);
  expect(sentUserMessages(channel)).toHaveLength(0);
  await expect.element(attachmentAction(screen, "Remove", "extra.txt")).not.toBeInTheDocument();
}

test.each([
  ["first", "retry B"], ["first", "remove B"],
  ["live", "retry B"], ["live", "remove B"],
  ["queued", "retry B"], ["queued", "remove B after the previous turn ends"],
] as const)("attachment batch %s: %s preserves successful uploads and the next draft", async (mode, action) => {
  const live = mode === "first" ? null : await enterSession(true);
  const screen = live?.screen ?? await mountNewWorkspace();
  const text = `Send the original ${mode} batch`;
  const queued = mode === "queued";
  const target = queued ? ".pwa-queued-messages" : ".pwa-message.user";
  const retry = attachmentAction(screen, "Retry", "b.txt");
  const remove = attachmentAction(screen, "Remove", "b.txt");
  try {
    if (live) {
      replyAttachmentCapabilities(live.channel);
      if (queued) {
        setAttachmentTestWorking(live.channel, true);
        await expect.element(screen.getByRole("button", { name: "Stop current task", exact: true })).toBeEnabled();
      }
    }
    await selectAttachmentBatch(screen, ATTACHMENT_BATCH_FILES);
    await (live ? screen.getByPlaceholder(LIVE_INPUT) : screen.getByTestId("chat-first-input")).fill(text);
    if (live) expect(launchHandoffFrames(live.channel)).toEqual([]);
    else {
      expect(harness.channels).toHaveLength(0);
      expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
    }

    let channel: TestChannel;
    if (live) {
      await screen.getByRole("button", { name: "Send message", exact: true }).click();
      channel = live.channel;
    } else {
      channel = await submitColdAttachmentDraft(screen);
      readySession(channel, true);
      await vi.waitFor(() => expect(channel.frames.some(({ type }) => type === "attachment_capabilities_request")).toBe(true));
      await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
      expect(launchHandoffFrames(channel)).toEqual([]);
      replyAttachmentCapabilities(channel);
    }
    await vi.waitFor(() => expect(channel.frames.filter(({ type }) => type === "attachment_status_request")).toHaveLength(ATTACHMENT_BATCH_FILES.length));
    const initialTile = attachmentAction(screen, "Cancel", "b.txt");
    await expect.element(initialTile).toBeEnabled();
    const surface = initialTile.element().closest(target)!;
    expect(surface).toHaveTextContent(text);
    expect(surface.querySelectorAll(".pwa-attachment-tile")).toHaveLength(ATTACHMENT_BATCH_FILES.length);
    if (queued) expect(document.querySelector(".pwa-message-list")).not.toHaveTextContent(text);
    else expect(document.querySelector(".pwa-queued-messages")).toBeNull();
    await expectNextDraftBlocked(screen, channel);

    const { until, completed } = uploadReplies(channel, { failOnce: "b.txt" });
    await until(() => expect([...completed.keys()].sort()).toEqual(["a.txt", "c.txt"]));
    await expect.element(retry).toBeEnabled();
    await expect.element(remove).toBeEnabled();
    expect(retry.element().closest(".pwa-attachment-tile")).toBe(remove.element().closest(".pwa-attachment-tile"));
    expect(retry.element().closest(target)).toBe(surface);
    await expect.poll(() => surface.querySelectorAll('.pwa-attachment-tile[data-status="complete"]').length).toBe(2);
    expect(sentUserMessages(channel)).toHaveLength(0);
    const begins = () => channel.frames.filter((frame) => frame.type === "attachment_begin");
    const successfulIds = begins().filter(({ file_name }) => completed.has(file_name)).map(({ upload_id }) => upload_id);
    const successfulWrites = () => channel.frames.filter(frame => "upload_id" in frame && successfulIds.includes(frame.upload_id));
    const originalWrites = successfulWrites();

    if (action === "remove B after the previous turn ends") {
      setAttachmentTestWorking(channel, false);
      sendAssistantRecord(channel, SESSION, "The previous turn has ended");
      await expect.element(screen.getByText("The previous turn has ended", { exact: true })).toBeVisible();
      expect(remove.element().closest(target)).toBe(surface);
      expect(sentUserMessages(channel)).toHaveLength(0);
    }
    if (action === "retry B") await retry.click();
    else await remove.click();
    await until(() => expect(sentUserMessages(channel)).toHaveLength(1));
    const filenames = action === "retry B" ? ATTACHMENT_BATCH_FILES : ["a.txt", "c.txt"];
    const [sent] = sentUserMessages(channel);
    expect(sent).toMatchObject({ session_id: SESSION, channel_id: channel.channelId, text,
      attachment_ids: filenames.map(name => completed.get(name)!.attachment_id) });
    expect(begins().map(({ file_name }) => file_name).sort()).toEqual(action === "retry B" ? ["a.txt", "b.txt", "b.txt", "c.txt"] : ATTACHMENT_BATCH_FILES);
    expect(successfulWrites()).toEqual(originalWrites);
    await expect.element(retry).not.toBeInTheDocument();
    if (mode === "live" && action === "retry B") {
      channel.emit({ protocol_version: 3, type: "user_message_status", target_channel_id: channel.channelId, in_reply_to: sent.id,
        session_id: SESSION, leaf_id: null, client_request_id: sent.client_request_id, status: "unknown_delivery" });
      await expect.element(screen.getByText("Not confirmed", { exact: true })).toBeVisible();
      await expect.element(screen.getByRole("button", RETRY_SEND)).not.toBeInTheDocument();
    }
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveValue(NEXT_ATTACHMENT_DRAFT);
    await expect.poll(() => readStoredDrafts()[JSON.stringify([DEVICE, "resume", SLOT, SESSION])]).toBe(NEXT_ATTACHMENT_DRAFT);
    await expect.element(screen.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
    await expect.element(attachmentAction(screen, "Remove", "extra.txt")).not.toBeInTheDocument();
    expect(sentUserMessages(channel)).toHaveLength(1);
    expect(harness.channels).toEqual([channel]);
  } finally { await screen.unmount(); }
});

test.each([false, true])("reopening during attachment upload restores only unsent text without resending (queued=%s)", async queued => {
  const { screen, channel } = await enterSession(true);
  const text = "  Preserve unsent text\n ";
  try {
    replyAttachmentCapabilities(channel);
    if (queued) setAttachmentTestWorking(channel, true);
    await selectAttachmentBatch(screen, ["a.txt"]);
    const input = screen.getByPlaceholder(LIVE_INPUT);
    await input.fill(text);
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    await vi.waitFor(() => expect(channel.frames.some(frame => frame.type === "attachment_status_request")).toBe(true));
    await expect.element(input).toHaveValue("");
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
    expect(sentUserMessages(channel)).toHaveLength(0);
  } finally { await screen.unmount(); }
  // 等待已发起的本地写入，不清浏览器存储，按原配对重新进入同一会话。
  await navigator.locks.request(DRAFT_STORAGE_KEY, () => {});
  harness.channels.length = 0; harness.relays.length = 0;
  const reopened = await enterSession(true);
  try {
    replyAttachmentCapabilities(reopened.channel);
    await expect.element(reopened.screen.getByPlaceholder(LIVE_INPUT)).toHaveValue(text);
    await expect.element(attachmentAction(reopened.screen, "Remove", "a.txt")).not.toBeInTheDocument();
    expect(launchHandoffFrames(reopened.channel)).toHaveLength(0);
  } finally { await reopened.screen.unmount(); }
});

test.each(["another window", "same text again", "edited then cleared"] as const)("attachment handoff preserves newer drafts: %s", async mode => {
  const { screen, channel } = await enterSession(true);
  const key = JSON.stringify([DEVICE, "resume", SLOT, SESSION]);
  const text = "Send this with the file";
  try {
    replyAttachmentCapabilities(channel);
    await selectAttachmentBatch(screen, ["a.txt"]);
    const input = screen.getByPlaceholder(LIVE_INPUT);
    await input.fill(text);
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    await vi.waitFor(() => expect(channel.frames.some(frame => frame.type === "attachment_status_request")).toBe(true));
    await expect.element(input).toHaveValue("");
    if (mode === "another window") await writeDraftChanges([{ key, text: NEXT_ATTACHMENT_DRAFT }], draftEditTime(), "edit");
    else {
      await input.fill(text);
      if (mode === "edited then cleared") await input.fill("");
    }
    await uploadReplies(channel).until(() => expect(sentUserMessages(channel)).toHaveLength(1));
    await navigator.locks.request(DRAFT_STORAGE_KEY, () => {});
    expect(readStoredDrafts()[key]).toBe(mode === "another window" ? NEXT_ATTACHMENT_DRAFT : mode === "same text again" ? text : undefined);
    await expect.element(input).toHaveValue(mode === "same text again" ? text : "");
  } finally { await screen.unmount(); }
});

test.each(["hidden", "closed", "queued then closed"] as const)("attachment batch page lifecycle: %s", async mode => {
  const { screen, channel } = await enterSession(true);
  try {
    replyAttachmentCapabilities(channel);
    if (mode === "queued then closed") setAttachmentTestWorking(channel, true);
    await selectAttachmentBatch(screen, ["a.txt"]);
    const key = JSON.stringify([DEVICE, "resume", SLOT, SESSION]);
    await screen.getByPlaceholder(LIVE_INPUT).fill("Keep until handoff");
    await expect.poll(() => readStoredDrafts()[key]).toBe("Keep until handoff");
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    await vi.waitFor(() => expect(channel.frames.some(frame => frame.type === "attachment_status_request")).toBe(true));
    const { until } = uploadReplies(channel);
    if (mode === "hidden") {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(sentUserMessages(channel)).toHaveLength(0);
      Reflect.deleteProperty(document, "hidden");
      Reflect.deleteProperty(document, "visibilityState");
      document.dispatchEvent(new Event("visibilitychange"));
      await discoverDevice(true);
      await until(() => expect(sentUserMessages(channel)).toHaveLength(1));
      expect(harness.channels).toEqual([channel]);
      expect(channel.frames.filter(frame => frame.type === "attachment_begin")).toHaveLength(1);
      await expect.poll(() => readStoredDrafts()[key]).toBeUndefined();
      return;
    }
    if (mode === "queued then closed") {
      await until(() => expect(sentUserMessages(channel)).toHaveLength(1));
      const [sent] = sentUserMessages(channel);
      channel.emit({ protocol_version: 3, type: "queued_message_state", session_id: SESSION, leaf_id: null,
        snapshot_id: "1", chunk_index: 0, final: true, items: [{ id: "computer-before-close", client_request_id: sent.client_request_id, text: sent.text,
          sender_ref: "self", attachment_count: 1, created_at: Date.now(), editable: true, insertable: false }] });
      await expect.poll(() => document.querySelector(".pwa-queued-message-cancel")).not.toBeNull();
    }
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
    await until(() => expect(channel.frames.some(frame => frame.type === "attachment_cancel")).toBe(mode === "closed"));
    expect(channel.frames.some(frame => frame.type === "attachment_discard" || frame.type === "queued_message_clear")).toBe(false);
    expect(sentUserMessages(channel)).toHaveLength(mode === "closed" ? 0 : 1);
    await navigator.locks.request(DRAFT_STORAGE_KEY, () => {});
    expect(readStoredDrafts()[key]).toBe(mode === "closed" ? "Keep until handoff" : undefined);
  } finally {
    Reflect.deleteProperty(document, "hidden");
    Reflect.deleteProperty(document, "visibilityState");
    await screen.unmount();
  }
});

const sharedQueuedId = "computer-shared-queue-id";
const sharedQueuedText = "Queued by another device\nThe full second line";
function showSharedQueue(channel: TestChannel, attachmentCount = 0, text = sharedQueuedText) {
  channel.emit({ protocol_version: 3, type: "queued_message_state", session_id: SESSION, leaf_id: null,
    snapshot_id: "1", chunk_index: 0, final: true, items: [{ id: sharedQueuedId, sender_ref: "peer-owner", text,
      attachment_count: attachmentCount, created_at: 1, editable: true, insertable: attachmentCount === 0 }] });
}
function clearSharedQueue(channel: TestChannel) {
  channel.emit({ protocol_version: 3, type: "queued_message_state", session_id: SESSION, leaf_id: null,
    snapshot_id: "2", chunk_index: 0, final: true, items: [] });
}
const queuedWithdrawals = (channel: TestChannel) => channel.frames.filter(frame => frame.type === "queued_message_clear");
function confirmQueueWithdrawal(channel: TestChannel, request: ReturnType<typeof queuedWithdrawals>[number],
  overrides: Partial<Extract<ServerFrame, { type: "queued_message_result"; status: "cancelled" }>> = {}) {
  channel.emit({ protocol_version: 3, type: "queued_message_result", status: "cancelled", target_channel_id: channel.channelId,
    in_reply_to: request.id, target_id: request.target_id, session_id: SESSION, leaf_id: null, ...overrides });
}

test.each(["text", "attachments", "both"] as const)("shared queue sends no withdraw request over a %s draft", async draftKind => {
  const { screen, channel } = await enterSession(true);
  try {
    replyAttachmentCapabilities(channel);
    showSharedQueue(channel);
    if (draftKind !== "attachments") await screen.getByPlaceholder(LIVE_INPUT).fill("Do not overwrite this draft");
    if (draftKind !== "text") await selectAttachmentBatch(screen, ["next-draft.txt"]);
    await screen.getByRole("button", { name: /^Edit queued message/ }).click();
    expect(queuedWithdrawals(channel)).toHaveLength(0);
    await expect.element(screen.getByText("Finish or clear the current draft first.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /^Edit queued message/ })).toBeEnabled();
  } finally { await screen.unmount(); }
});

test('shared queue editing restores a skill from its raw invocation with the current catalog', async () => {
  const { screen, channel } = await enterSession(true);
  try {
    await screen.getByRole('button', { name: 'Pi commands', exact: true }).click();
    const request = channel.frames.find(frame => frame.type === 'list_commands')!;
    replyCommands(channel, request.id, 'skill:review');
    await expect.element(screen.getByRole('button', { name: '/skill:review', exact: true })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    const original = '/skill:review 再检查一次';
    showSharedQueue(channel, 0, original);
    await screen.getByRole('button', { name: /^Edit queued message/ }).click();
    confirmQueueWithdrawal(channel, queuedWithdrawals(channel)[0]);
    clearSharedQueue(channel);
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveValue(original);
    await expect.poll(() => document.querySelector('.pwa-draft-reference')?.textContent).toBe('review');
    expect(sentUserMessages(channel)).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test("shared queue restores the correct targeted confirmation with its attachments and can send them again", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    replyAttachmentCapabilities(channel);
    showSharedQueue(channel, 1);
    const input = screen.getByPlaceholder(LIVE_INPUT);
    await screen.getByRole("button", { name: /^Edit queued message/ }).click();
    const [request] = queuedWithdrawals(channel);
    expect(request).toMatchObject({ target_id: sharedQueuedId });
    const descriptor = { attachment_id: "restored-file", file_name: "restored.txt", mime_type: "text/plain", byte_length: 3, sha256: "a".repeat(64) };
    const attachments = { upload_scope: "launch-lease", items: [descriptor] };
    confirmQueueWithdrawal(channel, request, { target_channel_id: "another-window", attachments });
    confirmQueueWithdrawal(channel, request, { target_id: "different-queue-item", attachments });
    clearSharedQueue(channel);
    await expect.element(input).toHaveValue("");
    confirmQueueWithdrawal(channel, request, { attachments });
    await expect.element(input).toHaveValue(sharedQueuedText);
    await expect.element(attachmentAction(screen, "Remove", "restored.txt")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Restore to composer" })).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    await vi.waitFor(() => expect(sentUserMessages(channel)).toEqual([expect.objectContaining({ text: sharedQueuedText, attachment_ids: ["restored-file"] })]));
    expect(channel.frames.some(frame => frame.type === "attachment_begin")).toBe(false);
  } finally { await screen.unmount(); }
});

test.each(["leave new text", "edit then clear"] as const)("shared queue offers manual recovery after %s", async duringRequest => {
  const { screen, channel } = await enterSession(true);
  try {
    showSharedQueue(channel);
    const input = screen.getByPlaceholder(LIVE_INPUT);
    await screen.getByRole("button", { name: /^Edit queued message/ }).click();
    const [request] = queuedWithdrawals(channel);
    await input.fill("A new draft");
    if (duringRequest === "edit then clear") await input.fill("");
    confirmQueueWithdrawal(channel, request);
    clearSharedQueue(channel);
    const restore = screen.getByRole("button", { name: "Restore to composer" });
    await expect.element(restore).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Withdrawn messages to review" })).toBeVisible();
    if (duringRequest === "leave new text") {
      await expect.element(input).toHaveValue("A new draft");
      await restore.click();
      await expect.element(input).toHaveValue("A new draft");
      await input.fill("");
    }
    await expect.element(input).toHaveValue("");
    await restore.click();
    await expect.element(input).toHaveValue(sharedQueuedText);
    await expect.element(restore).not.toBeInTheDocument();
    expect(queuedWithdrawals(channel)).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("shared queue original sender's cancelled status never refills its composer", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const input = screen.getByPlaceholder(LIVE_INPUT);
    await input.fill("Sent from this window");
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    const [sent] = sentUserMessages(channel);
    channel.emit({ protocol_version: 3, type: "queued_message_state", session_id: SESSION, leaf_id: null,
      snapshot_id: "1", chunk_index: 0, final: true, items: [{ id: sharedQueuedId, client_request_id: sent.client_request_id,
        sender_ref: "self", text: sent.text, attachment_count: 0, created_at: 1, editable: true, insertable: true }] });
    await expect.element(screen.getByRole("button", { name: /^Edit queued message/ })).toBeVisible();
    channel.emit({ protocol_version: 3, type: "user_message_status", status: "cancelled", target_channel_id: channel.channelId,
      in_reply_to: sent.id, session_id: SESSION, leaf_id: null, client_request_id: sent.client_request_id });
    clearSharedQueue(channel);
    await expect.element(screen.getByRole("button", { name: /^Edit queued message/ })).not.toBeInTheDocument();
    await expect.element(input).toHaveValue("");
    await expect.element(screen.getByRole("button", { name: "Restore to composer" })).not.toBeInTheDocument();
    expect(queuedWithdrawals(channel)).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test.each(["with text", "without text", "with only whitespace"] as const)("attachment batch: removing the last failed file %s only submits nonempty content", async (mode) => {
  const { screen, channel } = await enterSession(true);
  const text = mode === "with text" ? "Send just this original text" : mode === "with only whitespace" ? "  \n " : "";
  const remove = attachmentAction(screen, "Remove", "b.txt");
  try {
    replyAttachmentCapabilities(channel);
    await selectAttachmentBatch(screen, ["b.txt"]);
    if (text) await screen.getByPlaceholder(LIVE_INPUT).fill(text);
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    await vi.waitFor(() => expect(channel.frames.some(({ type }) => type === "attachment_status_request")).toBe(true));
    if (mode !== "with only whitespace") await expectNextDraftBlocked(screen, channel);
    const { until } = uploadReplies(channel, { failOnce: "b.txt" });
    await until(() => expect(attachmentAction(screen, "Retry", "b.txt").query()).not.toBeNull());
    expect(sentUserMessages(channel)).toHaveLength(0);
    await remove.click();
    await expect.element(remove).not.toBeInTheDocument();
    const next = mode === "with only whitespace" ? "" : NEXT_ATTACHMENT_DRAFT;
    if (next) await expect.element(screen.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
    await expect.element(screen.getByPlaceholder(LIVE_INPUT)).toHaveValue(next);
    await navigator.locks.request(DRAFT_STORAGE_KEY, () => {});
    expect(readStoredDrafts()[JSON.stringify([DEVICE, "resume", SLOT, SESSION])]).toBe(next || undefined);
    const messages = sentUserMessages(channel);
    if (text.trim()) {
      expect(messages).toEqual([expect.objectContaining({ session_id: SESSION, text })]);
      expect(messages[0]).not.toHaveProperty("attachment_ids");
    } else {
      expect(messages).toEqual([]);
      expect(document.querySelector(".pwa-message.user")).toBeNull();
    }
  } finally { await screen.unmount(); }
});

test("shared legacy-source metadata survives reload and is deleted together only on explicit clear", async () => {
  const source = JSON.stringify([DEVICE, "new", PROJECT]);
  const other = JSON.stringify(["other-device", "new", "other-project"]);
  window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ [source]: { text: "legacy original", at: Date.now() }, [other]: { text: "other", at: Date.now() } }));
  let screen = await mountNewWorkspace();
  try {
    await expect.element(screen.getByTestId("chat-first-input")).toHaveValue("legacy original");
    await screen.getByTestId("chat-first-input").fill("edited shared");
    // 迁移旧稿时已有来源标记；重挂载前还须确认本次编辑已写入同一份快照。
    await expect.poll(readStoredDraftSnapshot).toMatchObject({
      drafts: { [NEW_SESSION_DRAFT_KEY]: "edited shared", [source]: "legacy original", [other]: "other" },
      metadata: { [NEW_SESSION_DRAFT_KEY]: { sourceLegacyKey: source } },
    });
    await screen.unmount();
    harness.channels.length = 0; harness.relays.length = 0;
    screen = await mountNewWorkspace();
    await expect.element(screen.getByTestId("chat-first-input")).toHaveValue("edited shared");
    await screen.getByTestId("chat-first-input").fill("");
    await vi.waitFor(() => {
      expect(readStoredDrafts()[source]).toBeUndefined();
      expect(readStoredDrafts()[NEW_SESSION_DRAFT_KEY]).toBeUndefined();
      expect(readStoredDrafts()[other]).toBe("other");
    });
  } finally { await screen.unmount(); }
});

test.each([1280, 390])("a stopped session selection blocks the outgoing new composer before recovery takes over at %ipx", async (width) => {
  await page.viewport(width, 844);
  harness.deferResume = true;
  harness.slots = [{ slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped" }];
  const screen = await renderPwa(<PwaApp />);
  const input = screen.getByTestId("chat-first-input");
  const send = screen.getByTestId("chat-first-send");
  const target = screen.getByTestId("chat-session-row").getByRole("button", { name: "Demo", exact: true });
  const requests = () => controlTraffic().map(({ request }) => request).filter(({ type }) => type === "start_slot" || type === "resume_slot");
  try {
    await discoverDevice(false);
    await waitForNewTarget(screen);
    await input.fill("Keep this in the new draft");
    await expect.element(send).toBeEnabled();
    const oldInput = input.element();
    const oldSend = send.element() as HTMLButtonElement;
    const sourceList = document.querySelector(".pwa-message-list")!;
    if (width === 390) {
      // 缺少 WAAPI 时抽屉仍然会先退出，旧表单一样不能提交。
      Object.defineProperty(sourceList, "animate", { value: undefined });
      (document.querySelector(".pwa-session-trigger") as HTMLButtonElement).click();
    }
    await expect.element(target).toBeVisible();
    const targetButton = target.element() as HTMLButtonElement;
    let outgoing: Animation | undefined;
    flushSync(() => {
      targetButton.click();
      if (width === 1280) {
        outgoing = sourceList.getAnimations().at(-1)!;
        outgoing.pause();
      }
      // 同一个 React 提交前，旧发送按钮还没被禁用。
      oldSend.click();
    });
    expect(requests()).toEqual([]);
    expect(input.element()).toBe(oldInput);
    expect(targetButton.getAttribute("aria-current")).not.toBe("true");
    expect(oldSend.disabled).toBe(true);
    outgoing?.finish();
    await expect.element(input).not.toBeInTheDocument();
    if (width === 1280) await expect.element(target).toHaveAttribute("aria-current", "true");
    const current = screen.getByPlaceholder(LIVE_INPUT);
    await expect.element(current).toHaveValue("");
    await current.fill("Send to the stopped session");
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    await waitForControl(({ request }) => request.type === "resume_slot");
    expect(requests()).toEqual([expect.objectContaining({ type: "resume_slot", slot_id: SLOT, session_id: SESSION })]);
  } finally { await screen.unmount(); }
});

test.each(["stay", "leave target"] as const)("recovery failure stays in A and only restores to an empty draft (%s)", async mode => {
  const secondSlotId = "11111111-1111-4111-8111-111111111111";
  harness.extraProject = true;
  harness.deferResume = true;
  harness.slots = [
    { slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped" },
    { slot_id: secondSlotId, session_id: NEW_SESSION, project_id: OTHER_PROJECT, state: "stopped" },
  ];
  const screen = await renderPwa(<PwaApp />);
  const row = (title: string) => screen.getByTestId("chat-session-row").filter({ has: page.getByRole("button", { name: title, exact: true }) });
  const target = row("Demo");
  const other = row("Other project");
  const resume = screen.getByTestId("chat-resume");
  const input = screen.getByPlaceholder(LIVE_INPUT);
  const send = screen.getByRole("button", { name: "Send message", exact: true });
  const restore = screen.getByRole("button", RESTORE_SEND);
  const topResume = () => document.querySelector('.pwa-chat-top-menu[aria-label="Resume session"]');
  const badge = () => document.querySelector(".pwa-title-bar-heading .pwa-chat-title-status");
  const draft = "Keep the text for this stopped session";
  try {
    await discoverDevice(false);
    const targetButton = target.getByRole("button", { name: "Demo", exact: true });
    await targetButton.click();
    await expect.element(targetButton).toHaveAttribute("aria-current", "true");
    await input.fill(draft);
    await expect.element(resume).not.toBeInTheDocument();
    expect(badge()).toBeNull();
    expect(topResume()).toBeNull();
    flushSync(() => (send.element() as HTMLButtonElement).click());
    const bubble = document.querySelector(".pwa-message.user");
    expect(bubble).toHaveTextContent(draft);
    expect(workingActivity()).toHaveTextContent("Working…");
    const { route, request } = await waitForControl(({ request }) => request.type === "resume_slot");
    expect(request).toMatchObject({ slot_id: SLOT });
    await expect.element(targetButton).toHaveAttribute("aria-current", "true");
    await expect.element(input).toHaveValue("");
    await expect.element(input).not.toHaveAttribute("readonly");
    await expect.element(screen.getByText("Resuming session…", { exact: true })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Stop current task", exact: true })).not.toBeInTheDocument();
    await input.fill("A's next draft");
    await expect.element(send).toBeDisabled();
    await expect.element(resume).not.toBeInTheDocument();
    expect(topResume()).toBeNull();
    expect(badge()).toBeNull();
    await other.getByTestId("chat-session-menu").click();
    await screen.getByRole("menuitem", { name: "Pin session", exact: true }).click();
    const pin = await waitForControl(({ request }) => request.type === "set_session_pin");
    expect(pin.request).toMatchObject({ slot_id: secondSlotId, session_id: NEW_SESSION, pinned: true });
    await expect.element(screen.getByRole("region", { name: "Pinned", exact: true }).getByRole("button", { name: "Other project" })).toBeVisible();
    expect(workingActivity()).not.toBeNull();
    const otherButton = other.getByRole("button", { name: "Other project", exact: true });
    if (mode === "leave target") {
      await otherButton.click();
      await expect.element(otherButton).toHaveAttribute("aria-current", "true");
      await expect.element(input).not.toHaveAttribute("readonly");
      await expect.element(input).toHaveValue("");
      await input.fill("Only in B");
      await expect.element(send).toBeEnabled();
      expect(workingActivity()).toBeNull();
      expect(badge()).toBeNull();
    }
    replyControl(harness.relays[0], route, { type: "resume_slot_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "error", error: { code: "runtime_error" } });
    if (mode === "leave target") {
      await expect.element(otherButton).toHaveAttribute("aria-current", "true");
      await expect.element(input).toHaveValue("Only in B");
      await expect.element(restore).not.toBeInTheDocument();
      await targetButton.click();
    }
    await expect.element(targetButton).toHaveAttribute("aria-current", "true");
    await expect.element(screen.getByRole("button", RETRY_SEND)).toBeEnabled();
    await expect.poll(workingActivity).toBeNull();
    await expect.element(screen.getByText(draft, { exact: true })).toBeVisible();
    if (mode === "stay") expect(document.querySelector(".pwa-message.user")).toBe(bubble);
    await expect.element(input).not.toHaveAttribute("readonly");
    await restore.click();
    await expect.element(input).toHaveValue("A's next draft");
    await expect.element(screen.getByText(draft, { exact: true })).toBeVisible();
    await input.fill("");
    await restore.click();
    await expect.element(input).toHaveValue(draft);
    await expect.element(restore).not.toBeInTheDocument();
    expect(harness.channels.flatMap(sentUserMessages)).toHaveLength(0);
    expect(badge()).toBeNull();
  } finally { await screen.unmount(); }
});

test.each(["/com", "/rel"])("rejected resume keeps the menu query %s editable", async prefix => {
  harness.deferResume = true;
  harness.slots = [{ ...SEND_SOURCE, state: "stopped", runtime_instance_id: undefined }];
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(false);
    await screen.getByRole("button", { name: "First", exact: true }).click();
    const input = screen.getByPlaceholder(LIVE_INPUT);
    await input.click();
    await userEvent.keyboard(prefix);
    await screen.getByRole("button", { name: new RegExp(`^${prefix}`) }).click();
    const { route, request } = await waitForControl(({ request }) => request.type === "resume_slot");
    replyControl(harness.relays[0], route, { type: "resume_slot_result", control_version: CONTROL_VERSION, status: "error", error: { code: "runtime_error" },
      target_channel_id: request.channel_id, in_reply_to: request.request_id });
    await expect.element(input).not.toHaveAttribute("readonly");
    await expect.element(input).toHaveValue(prefix);
    expect(harness.channels).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test.each(["/name Review", "/reload", "/compact Keep context", "reload menu", "compact menu", "model_set", "thinking_set", "thinking_set already High", "thinking_set model changed"] as const)("a stopped session resumes for %s only after the action, without sending a chat message", async action => {
  const isThinking = action.startsWith("thinking_set");
  harness.slots = [{ slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped", session_name: "Offline Alpha" }];
  harness.modelPage = { items: [ALPHA_LAUNCH, BETA_LAUNCH] };
  const scope = { deviceId: DEVICE, endpointId: SLOT, sessionId: SESSION, leafId: null };
  const reply = { session_id: SESSION, leaf_id: null, event_id: "existing", event_seq: 1, group_id: "previous",
    timestamp: 1, kind: "assistant" as const, status: "complete" as const, blocks: [{ type: "text" as const, text: "Earlier answer" }] };
  await mergeTimelineEvents(scope, [reply]);
  await saveTimelineSessionDetails(scope, { model: ALPHA.name, thinking: "medium" });
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(false);
    await screen.getByRole("button", { name: "Offline Alpha", exact: true }).click();
    await expectModelChip(screen, ALPHA.name, "medium");
    const input = screen.getByPlaceholder(LIVE_INPUT);
    if (action.endsWith(" menu")) {
      await input.click();
      await userEvent.keyboard(action === "reload menu" ? "/rel" : "/com");
    } else await input.fill(action.startsWith("/") ? action : "Preserve my text");
    if (action === "model_set") await showLaunchModels(screen);
    if (isThinking) await showThinking(screen);
    const resumes = () => controlTraffic().filter(({ request }) => request.type === "resume_slot");
    expect(resumes()).toHaveLength(0);
    expect(harness.channels).toHaveLength(0);
    if (action === "model_set") await modelChoice(screen, BETA).click();
    else if (isThinking) await stepThinking(screen, "ArrowRight");
    else if (action.endsWith(" menu")) await screen.getByRole("button", { name: new RegExp(`^/${action.split(" ")[0]}`) }).click();
    else await screen.getByRole("button", { name: "Send message", exact: true }).click();
    await waitForControl(({ request }) => request.type === "resume_slot");
    expect(document.querySelector(".pwa-message.user")).toBeNull();
    harness.slots = [slot];
    harness.relays[0].emit("control", discovery(true));
    const channel = await waitForHello();
    expect(channel.frames).toHaveLength(1);
    readySession(channel, true, SESSION, undefined, 1);
    await vi.waitFor(() => expect(channel.frames.some(frame => frame.type === "session_sync")).toBe(true));
    const sync = channel.frames.find(frame => frame.type === "session_sync")!;
    if (isThinking) expect(launchWrites(channel)).toEqual([]);
    channel.emit({ protocol_version: 3, type: "session_history_chunk", session_id: SESSION, leaf_id: null, target_channel_id: channel.channelId,
      in_reply_to: sync.id, chunk_index: 0, final_chunk: true, eos: true, fragments: [], events: [reply] });
    if (action === "/name Review") {
      const naming = await waitForHello(1);
      readySession(naming, true);
      const requests = naming.frames.filter(frame => frame.type === "session_name_set");
      expect(requests).toMatchObject([{ session_id: SESSION, session_name: "Review" }]);
      naming.emit({ protocol_version: 3, type: "action_ok", target_channel_id: naming.channelId, in_reply_to: requests[0].id,
        action: "session_name_set", session_id: SESSION, session_name: "Review" });
      await expect.element(input).toHaveValue("");
    } else if (action === "/reload" || action === "reload menu") {
      await expect.poll(() => reloadRequests(channel)).toMatchObject([{ session_id: SESSION }]);
      replyReload(channel, reloadRequests(channel)[0].id, "completed");
      await expect.element(input).toHaveValue("");
    } else if (action === "/compact Keep context" || action === "compact menu") {
      const requests = () => channel.frames.filter(frame => frame.type === "session_compact");
      await expect.poll(requests).toMatchObject([{ session_id: SESSION }]);
      expect(requests()[0].instructions).toBe(action === "compact menu" ? undefined : "Keep context");
      replyCompact(channel, requests()[0].id, "completed");
      await expect.element(input).toHaveValue("");
    } else if (action === "model_set") {
      await expect.poll(() => launchWrites(channel)).toMatchObject([{ ...modelRequestScope(channel), type: "model_set", model_id: BETA.id, provider: BETA.provider }]);
      await expect.element(input).toHaveValue("Preserve my text");
    } else {
      const query = await firstModelsRequest(channel);
      expect(launchWrites(channel)).toEqual([]);
      flushSync(() => {
        replyModels(channel, query.id, ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels, { target_channel_id: "wrong-channel" });
        replyModels(channel, "unrelated-request", ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels);
      });
      expect(launchWrites(channel)).toEqual([]);
      const changed = action === "thinking_set model changed";
      const actual = changed ? { ...ALPHA, provider: "other-provider", name: "Other Alpha" } : ALPHA;
      const level = changed ? "off" : action === "thinking_set already High" ? "high" : "medium";
      if (changed) replyModels(channel, query.id, actual, level, ["off"], { models: [LISTED_ALPHA, { ...actual, available_thinking_levels: ["off"] }] });
      else replyModels(channel, query.id, actual, level, ALPHA_LAUNCH.available_thinking_levels);
      const expectedWrites = action === "thinking_set" ? [{ ...modelRequestScope(channel), type: "thinking_set", model_id: ALPHA.id, provider: ALPHA.provider, level: "high" }] : [];
      if (action === "thinking_set") {
        await expect.poll(() => launchWrites(channel)).toMatchObject(expectedWrites);
        replyThinkingSet(channel, launchWrites(channel)[0].id, "high");
      }
      await expectModelChip(screen, actual.name, changed ? "off" : "high");
      await expect.element(modelSettings(screen)).not.toHaveAttribute("aria-busy");
      flushSync(() => replyModels(channel, query.id, ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels));
      await expectModelChip(screen, actual.name, changed ? "off" : "high");
      await expect.element(input).toHaveValue("Preserve my text");
      expect(launchWrites(channel)).toMatchObject(expectedWrites);
      expect(modelLists(channel)).toEqual([query]);
    }
    expect(resumes()).toHaveLength(1);
    expect(harness.channels.flatMap(sentUserMessages)).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test.each(["stay in B", "return during sync", "branch changed before upload"] as const)("recovery sends exactly once despite switching views unless invalidated (%s)", async mode => {
  harness.deferResume = true;
  const stopped: SlotSummary = { ...SEND_SOURCE, state: "stopped", runtime_instance_id: undefined };
  harness.slots = [stopped];
  const screen = await renderPwa(<PwaApp />);
  const firstRow = screen.getByRole("button", { name: "First", exact: true });
  const secondRow = screen.getByRole("button", { name: "Second", exact: true });
  const input = screen.getByPlaceholder(LIVE_INPUT);
  const send = screen.getByRole("button", { name: "Send message", exact: true });
  const text = "Continue in A even when I leave";
  try {
    await discoverDevice(false);
    await firstRow.click();
    await input.fill(text);
    if (mode === "branch changed before upload") {
      addColdFiles([new File(["original"], "branch.txt", { type: "text/plain" })]);
      await expect.element(attachmentAction(screen, "Remove", "branch.txt")).toBeVisible();
    }
    await send.click();
    const { route, request } = await waitForControl(({ request }) => request.type === "resume_slot");
    await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    await input.fill("A's unsent next turn");
    await expect.element(send).toBeDisabled();

    announceSendSessions(false, stopped);
    await secondRow.click();
    const second = await waitForSendPeer(CURSOR);
    readySendSession(second, SEND_DESTINATION);
    await expect.element(secondRow).toHaveAttribute("aria-current", "true");
    await expect.element(input).toHaveValue("");
    await input.fill("Leave B's draft alone");
    await expect.element(send).toBeEnabled();
    expect(harness.channels.some(channel => channel.endpointId === SLOT)).toBe(false);
    expect(workingActivity()).toBeNull();

    // 即使目录先出现原端点，也要等对应的恢复回包才可自动交接。
    announceSendSessions(true);
    await expect.element(screen.getByTestId("chat-session-row").filter({ has: page.getByRole("button", { name: "First", exact: true }) }))
      .toHaveAttribute("data-liveness", "online");
    expect(harness.channels.some(channel => channel.endpointId === SLOT)).toBe(false);
    replyControl(harness.relays[0], route, { type: "resume_slot_result", control_version: CONTROL_VERSION, status: "ok", result: { operation: "resume_slot", slot: SEND_SOURCE },
      target_channel_id: request.channel_id, in_reply_to: request.request_id });
    const first = await waitForSendPeer(SLOT);
    if (mode === "branch changed before upload") {
      readySendSession(first, SEND_SOURCE);
      await expect.poll(() => first.frames.some(frame => frame.type === "attachment_capabilities_request")).toBe(true);
      first.emit({ protocol_version: 3, type: "reset", target_channel_id: first.channelId, session_id: SESSION, leaf_id: null, reason: "branch_changed" });
      const nextHello = first.frames.filter(frame => frame.type === "session_hello")[1];
      readySession(first, true, SESSION, nextHello.id);
      replyAttachmentCapabilities(first);
      await expect.element(input).toHaveValue("Leave B's draft alone");
      await firstRow.click();
      await expect.element(screen.getByRole("button", RESTORE_SEND)).toBeEnabled();
      await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
      await expect.element(input).toHaveValue("A's unsent next turn");
      expect(harness.channels.flatMap(sentUserMessages)).toHaveLength(0);
      expect(first.frames.some(frame => frame.type === "attachment_begin")).toBe(false);
      return;
    }
    readySendSession(first, SEND_SOURCE, 1);
    await expect.poll(() => first.frames.some(frame => frame.type === "session_sync")).toBe(true);
    expect(sentUserMessages(first)).toHaveLength(0);
    if (mode === "return during sync") {
      await firstRow.click();
      await expect.element(firstRow).toHaveAttribute("aria-current", "true");
      await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
      expect(workingActivity()).toHaveTextContent("Working…");
    }
    const sync = singleRecordSyncs(first, { session_id: SESSION, leaf_id: null, event_id: "existing-a", event_seq: 1, group_id: "old-turn",
      timestamp: 1, kind: "assistant", status: "complete", blocks: [{ type: "text", text: "Existing history in A" }] });
    await sync.until(() => expect(sentUserMessages(first)).toEqual([expect.objectContaining({ session_id: SESSION, text })]));
    acknowledgeSend(first, sentUserMessages(first)[0], 2);
    if (mode === "stay in B") {
      await expect.element(secondRow).toHaveAttribute("aria-current", "true");
      await expect.element(input).toHaveValue("Leave B's draft alone");
      await expect.element(input).toHaveFocus();
      await expect.element(screen.getByText(text, { exact: true })).not.toBeInTheDocument();
      await firstRow.click();
    }
    await expect.element(firstRow).toHaveAttribute("aria-current", "true");
    await expect.element(input).toHaveValue("A's unsent next turn");
    await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    expect(harness.channels.flatMap(sentUserMessages)).toEqual(sentUserMessages(first));
    expect(controlTraffic().filter(({ request }) => request.type === "resume_slot")).toHaveLength(1);
    await secondRow.click();
    await expect.element(input).toHaveValue("Leave B's draft alone");
  } finally { await screen.unmount(); }
});

test("slot_active and an exact lookup only reconnect to the already resumed session, never submit the draft", async () => {
  harness.deferResume = true;
  const other: SlotSummary = { slot_id: CURSOR, session_id: NEW_SESSION, project_id: PROJECT, state: "stopped", session_name: "Other session" };
  harness.slots = [{ slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped", workspace: { ...treeWorkspace, busy: true } }, other];
  const screen = await renderPwa(<PwaApp />);
  const draft = "Keep until I send again";
  try {
    await discoverDevice(false);
    const firstRow = screen.getByTestId("chat-session-row").getByRole("button", { name: "Demo", exact: true });
    const otherRow = screen.getByTestId("chat-session-row").getByRole("button", { name: "Other session", exact: true });
    await firstRow.click();
    const input = screen.getByPlaceholder(LIVE_INPUT);
    await input.fill(draft);
    const send = screen.getByRole("button", { name: "Send message", exact: true });
    await send.click();
    const { route, request } = await waitForControl(({ request }) => request.type === "resume_slot");
    await otherRow.click();
    await expect.element(otherRow).toHaveAttribute("aria-current", "true");
    await input.fill("Keep the other draft");
    harness.slots = [{ ...slot, workspace: treeWorkspace }, other];
    const previousRequests = new Set(controlTraffic().map(({ request }) => request.request_id));
    replyControl(harness.relays[0], route, { type: "resume_slot_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "error", error: { code: "slot_active" } });
    const exact = await waitForControl(({ request }) => request.type === "list_slots"
      && request.slot_ids?.includes(SLOT) === true && !previousRequests.has(request.request_id));
    expect(exact.request).toMatchObject({ slot_ids: [SLOT] });
    harness.relays[0].emit("control", discovery(true));
    const retry = screen.getByRole("button", RETRY_SEND);
    await expect.element(otherRow).toHaveAttribute("aria-current", "true");
    await expect.element(input).toHaveValue("Keep the other draft");
    await expect.element(retry).not.toBeInTheDocument();
    expect(harness.channels.flatMap(sentUserMessages)).toHaveLength(0);
    await firstRow.click();
    const channel = await waitForHello();
    readySession(channel, true);
    await expect.element(input).toHaveValue("");
    await expect.element(screen.getByText(draft, { exact: true })).toBeVisible();
    await expect.element(retry).toBeEnabled();
    expect(sentUserMessages(channel)).toHaveLength(0);
    await retry.click();
    await expect.poll(() => sentUserMessages(channel)).toEqual([expect.objectContaining({ session_id: SESSION, text: draft })]);
    expect(controlTraffic().filter(({ request }) => request.type === "resume_slot")).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test.each([false, true])("a stopped message waits for withdrawal confirmation and a matching branch (replaced=%s)", async replaced => {
  harness.slots = [{ slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped" }];
  const event = { session_id: SESSION, leaf_id: null, event_id: "before", message_id: "before", group_id: "question", event_seq: 1,
    timestamp: 1, kind: "user" as const, status: "committed" as const, delivery: "normal" as const, origin: "extension" as const,
    blocks: [{ type: "text" as const, text: "Question on the old branch" }] };
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(false);
    await screen.getByTestId("chat-session-row").getByRole("button").first().click();
    const { route, request } = await waitForControl(({ request }) => request.type === "read_session_history");
    replyControl(harness.relays[0], route, { type: "read_session_history_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "ok", result: { slot_id: SLOT, session_id: SESSION, leaf_id: null, snapshot_id: "question-snapshot",
        head_seq: 1, start_seq: 1, end_seq: 1, fragments: [], events: [event] } });
    await expect.poll(() => document.querySelector(".pwa-user-row article")?.textContent).toContain(event.blocks[0].text);
    await userEvent.hover(document.querySelector(".pwa-user-row article")!);
    await screen.getByRole("button", { name: WITHDRAW_LABEL, exact: true }).click();
    const dialog = screen.getByRole("dialog", { name: "Withdraw this message and edit it?" });
    await expect.element(dialog).toBeVisible();
    expect(harness.channels).toHaveLength(0);
    expect(controlTraffic().some(({ request }) => request.type === "resume_slot")).toBe(false);
    await dialog.getByRole("button", { name: WITHDRAW_LABEL, exact: true }).click();
    await waitForControl(({ request }) => request.type === "resume_slot");
    harness.slots = [slot];
    harness.relays[0].emit("control", discovery(true));
    const channel = await waitForHello();
    readySession(channel, true, SESSION, undefined, 1);
    const requests = () => channel.frames.filter(frame => frame.type === "session_message_withdraw");
    const sync = await vi.waitFor(() => {
      const sync = channel.frames.find(frame => frame.type === "session_sync");
      expect(sync).toBeDefined();
      return sync!;
    });
    expect(requests()).toHaveLength(0);
    channel.emit({ protocol_version: 3, type: "session_history_chunk", session_id: SESSION, leaf_id: null, target_channel_id: channel.channelId,
      in_reply_to: sync.id, chunk_index: 0, final_chunk: true, eos: true, fragments: [],
      events: [replaced ? { ...event, event_id: "after", message_id: "after" } : event] });
    if (replaced) {
      await vi.waitFor(() => expect(channel.closed).toBe(true));
      expect(requests()).toHaveLength(0);
    } else await expect.poll(requests).toEqual([expect.objectContaining({ message_id: "before", session_id: SESSION })]);
    expect(sentUserMessages(channel)).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test.each([false, true])("stopped history shares the local entry budget and renews only on explicit retry (%s)", async retry => {
  harness.slots = [{ slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped", session_name: "Budget history" }];
  const scope = { deviceId: DEVICE, endpointId: SLOT, sessionId: SESSION, leafId: null };
  const records = Array.from({ length: 50 }, (_, index) => ({
    session_id: SESSION, leaf_id: null, event_id: `budget-${index + 1}`, event_seq: index + 1,
    group_id: `budget-group-${index + 1}`, timestamp: index + 1, kind: "assistant" as const, status: "complete" as const,
    blocks: [{ type: "text" as const, text: `Budget record ${index + 1}\n\n${"Readable budget output. ".repeat(30)}` }],
  }));
  await mergeTimelineEvents(scope, records);
  await saveTimelineSessionDetails(scope, { name: "Budget history" });
  const opens = vi.spyOn(ManagedHistorySource.prototype, "open");
  const consumes = vi.spyOn(HistoryReadBudget.prototype, "consumeEvents");
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(false);
    if (retry) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    await screen.getByRole("button", { name: "Budget history", exact: true }).click();
    const first = await waitForControl(({ request }) => request.type === "read_session_history");
    await expect.element(screen.getByText("Budget record 50", { exact: true })).toBeInTheDocument();
    await expect.poll(() => opens.mock.calls.length).toBe(1);
    await expect.poll(() => consumes.mock.calls.reduce((sum, [count]) => sum + count, 0)).toBe(31);
    const initial = opens.mock.calls[0][0]!;
    expect(initial).toBeInstanceOf(HistoryReadBudget);
    expect(consumes.mock.contexts[0]).toBe(initial);
    expect(initial.remainingEvents).toBe(289);
    expect(initial.requests).toBe(1);
    const respond = ({ route, request }: typeof first) => replyControl(harness.relays[0], route, {
      type: "read_session_history_result", control_version: CONTROL_VERSION, target_channel_id: request.channel_id,
      in_reply_to: request.request_id, status: "ok", result: {
        slot_id: SLOT, session_id: SESSION, leaf_id: null, snapshot_id: "budget-snapshot", head_seq: 50,
        start_seq: 19, end_seq: 50, earlier_cursor: "budget-earlier", checkpoint_match: true,
        fragments: [], events: records.slice(-32),
      },
    });
    let expected = initial;
    if (retry) {
      await vi.advanceTimersByTimeAsync(5000);
      vi.useRealTimers();
      const retryButton = screen.getByRole("button", { name: "Try again", exact: true });
      await expect.element(retryButton).toBeVisible();
      await retryButton.click();
      await expect.poll(() => opens.mock.calls.length).toBe(2);
      expected = opens.mock.calls[1][0]!;
      expect(expected).not.toBe(initial);
      expect(expected.remainingEvents).toBe(320);
      const second = await waitForControl(({ request }) => request.type === "read_session_history" && request.request_id !== first.request.request_id);
      // 旧通道请求已超时，迟到回包不能扣新预算或接管当前正文。
      respond(first);
      expect(expected.remainingEvents).toBe(320);
      respond(second);
    } else respond(first);
    await expect.poll(() => expected.remainingEvents).toBe(retry ? 288 : 257);
    expect(expected.requests).toBe(1);
    await expect.element(screen.getByText("Budget record 50", { exact: true })).toBeVisible();
    expect(opens).toHaveBeenCalledTimes(retry ? 2 : 1);
  } finally {
    vi.useRealTimers();
    await screen.unmount();
    opens.mockRestore();
    consumes.mockRestore();
  }
});

test("resume shows the exact cached model and thinking only on the button until a matching reply", async () => {
  harness.slots = [{ slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped", session_name: "Prior recovery" }];
  const event = { session_id: SESSION, leaf_id: null, event_id: "cached-reply", event_seq: 1, group_id: "cached-turn",
    timestamp: Date.now(), kind: "assistant" as const, status: "complete" as const, blocks: [{ type: "text" as const, text: "Earlier answer" }] };
  for (const [sessionId, name, model, thinking] of [[SESSION, "Prior recovery", "Historic Alpha", "high"], [NEW_SESSION, "Another history", "Unrelated model", "max"]]) {
    const scope = { deviceId: DEVICE, endpointId: SLOT, sessionId, leafId: null };
    await mergeTimelineEvents(scope, [sessionId === SESSION ? event : { ...event, session_id: sessionId, blocks: [{ type: "text", text: name }] }]);
    await saveTimelineSessionDetails(scope, { name, model, thinking });
  }
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(false);
    await screen.getByRole("button", { name: "Prior recovery", exact: true }).click();
    await screen.getByPlaceholder(LIVE_INPUT).fill("Continue after recovery");
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    await waitForControl(({ request }) => request.type === "resume_slot");
    harness.slots = [slot];
    harness.relays[0].emit("control", discovery(true));
    const channel = await waitForHello();
    await expectModelChip(screen, "Historic Alpha", "high");
    readySession(channel, true, SESSION, undefined, event.event_seq);
    const sync = singleRecordSyncs(channel, event);
    await sync.until(() => expect(sentUserMessages(channel)).toEqual([expect.objectContaining({ text: "Continue after recovery" })]));
    expect(sync.answered.size).toBeGreaterThan(0);
    await expectModelChip(screen, "Historic Alpha", "high");
    await showThinking(screen);
    await expect.element(modelPanel(screen).getByRole("button", { name: "Change model · Current model unavailable", exact: true })).toBeVisible();
    await expect.element(thinkingSlider(screen)).not.toBeInTheDocument();
    const query = modelLists(channel).at(-1)!;
    replyModels(channel, "wrong-request", ALPHA, "medium", ALPHA_LAUNCH.available_thinking_levels);
    await expectModelChip(screen, "Historic Alpha", "high");
    replyModels(channel, query.id, BETA, "off", ["off"]);
    await expectModelChip(screen, "Beta", "off");
  } finally { await screen.unmount(); }
});

test.each(["fast", "slow", "failed"] as const)("live catchup delays only the visible feedback and never the send guard (%s)", async mode => {
  const screen = await renderPwa(<PwaApp />);
  const syncing = screen.getByText("Syncing records. Sending is unavailable.", { exact: true });
  const failed = screen.getByText("Record sync failed. Retry to send messages.", { exact: true });
  const send = screen.getByRole("button", { name: "Send message", exact: true });
  try {
    await discoverDevice(true);
    const channel = await waitForHello();
    // 只让同步本身消耗提示延迟，不让浏览器调度或 Vitest 轮询推进这 300 ms。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const advance = (ms: number) => flushSync(() => vi.advanceTimersByTime(ms));
    flushSync(() => readySession(channel, true, SESSION, undefined, 1));
    const getSync = () => channel.frames.find(frame => frame.type === "session_sync");
    await vi.waitFor(() => expect(getSync()).toBeDefined(), { interval: 0 });
    const sync = getSync()!;
    const list = document.querySelector(".pwa-message-list")!;
    expect(list.getAttribute("data-scroll-hold")).toBe("true");
    expect(list.querySelector(".pwa-earlier")).toBeNull();
    expect(syncing.query()).toBeNull();
    await screen.getByPlaceholder("Message your agent…").fill("Wait for verified data");
    expect(send.element()).toBeDisabled();
    advance(299);
    expect(syncing.query()).toBeNull();
    if (mode === "slow") {
      advance(1);
      expect(syncing.element()).toBeVisible();
      expect(send.element()).toBeDisabled();
      await expect.poll(() => list.querySelector(".pwa-earlier-loading")?.textContent).toBe("Loading records…");
    }
    const envelope = { protocol_version: 3 as const, target_channel_id: channel.channelId, in_reply_to: sync.id };
    if (mode === "failed") {
      channel.emit({ ...envelope, type: "protocol_error", code: "internal_error", message: "Could not synchronize" });
      await expect.element(failed).toBeVisible();
      expect(syncing.query()).toBeNull();
      expect(send.element().hasAttribute("disabled")).toBe(true);
      return;
    }
    channel.emit({ ...envelope, type: "session_history_chunk", session_id: SESSION, leaf_id: null, chunk_index: 0, fragments: [], final_chunk: true, eos: true,
      events: [{ event_id: "existing-record", event_seq: 1, session_id: SESSION, leaf_id: null, timestamp: 1, group_id: "existing-run",
        kind: "assistant", status: "complete", blocks: [{ type: "text", text: "Existing record" }] }] });
    await expect.element(send, { interval: 0 }).toBeEnabled();
    if (mode === "fast") advance(1);
    expect(syncing.query()).toBeNull();
    expect(list.querySelector(".pwa-earlier")).toBeNull();
    expect(list.hasAttribute("data-scroll-hold")).toBe(false);
    await expect.element(screen.getByText("Existing record", { exact: true })).toBeVisible();
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test.each(["worker late", "different session", "runtime changed", "ready"] as const)("a resumed draft is handed off only to its intended, ready session (%s)", async mode => {
  harness.slots = [{ slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped" }];
  const screen = await renderPwa(<PwaApp />);
  try {
    await discoverDevice(false);
    const targetButton = screen.getByTestId("chat-session-row").getByRole("button", { name: "Demo", exact: true });
    await targetButton.click();
    await expect.element(targetButton).toHaveAttribute("aria-current", "true");
    const draft = "Keep the original recovery draft\nWith a second line";
    const sourceKey = JSON.stringify([DEVICE, "resume", SLOT, SESSION]);
    const restore = screen.getByRole("button", RESTORE_SEND);
    const input = screen.getByPlaceholder(LIVE_INPUT);
    await input.fill(draft);
    await vi.waitFor(() => expect(readStoredDrafts()[sourceKey]).toBe(draft));
    if (mode === "worker late") installLaunchClock();
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    await waitForControl(({ request }) => request.type === "resume_slot");
    harness.slots = [slot];
    const relay = harness.relays[0];
    relay.emit("control", discovery(true));
    const channel = await waitForHello();
    const messages = () => harness.channels.flatMap(sentUserMessages);
    await expect.element(input).toHaveValue("");
    await expect.element(restore).not.toBeInTheDocument();
    expect(readStoredDrafts()[sourceKey]).toBe(draft);
    expect(messages()).toHaveLength(0);

    if (mode === "worker late") {
      await vi.advanceTimersByTimeAsync(DEFAULT_CONTROL_TIMEOUT_MS);
      await expect.element(restore).toBeEnabled();
    } else if (mode === "runtime changed") {
      const changed = discovery(true);
      changed.endpoints[0].runtime_instance_id = OTHER_PROJECT;
      harness.slots = [{ ...slot, runtime_instance_id: OTHER_PROJECT }];
      relay.emit("control", changed);
      const replacement = await waitForHello(1);
      readySession(replacement, true);
    }
    readySession(channel, true, mode === "different session" ? NEW_SESSION : SESSION);

    if (mode === "ready") {
      await expect.poll(messages).toEqual([expect.objectContaining({ channel_id: channel.channelId, session_id: SESSION, text: draft })]);
      await expect.poll(() => readStoredDrafts()[sourceKey]).toBeUndefined();
      await expect.element(restore).not.toBeInTheDocument();
    } else {
      await expect.element(restore).toBeEnabled();
      await expect.element(input).toHaveValue("");
      await expect.poll(workingActivity).toBeNull();
      expect(messages()).toHaveLength(0);
      expect(readStoredDrafts()[sourceKey]).toBe(draft);
      await restore.click();
      await expect.element(input).toHaveValue(draft);
      const edited = `${draft}\n\nEdited explicitly after failure`;
      await input.fill(edited);
      await expect.poll(() => readStoredDrafts()[sourceKey]).toBe(edited);
      expect(messages()).toHaveLength(0);
    }
    expect(controlTraffic().filter(({ request }) => request.type === "resume_slot")).toHaveLength(1);
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test("a direct resume timeout only checks the original request; reconciliation never sends the draft", async () => {
  harness.deferResume = true;
  harness.deferOperationQuery = true;
  harness.slots = [{ slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped" }];
  const screen = await renderPwa(<PwaApp />);
  const text = "Keep this draft through an unknown resume";
  const sourceKey = JSON.stringify([DEVICE, "resume", SLOT, SESSION]);
  const check = screen.getByRole("button", { name: "Check status", exact: true });
  const retry = screen.getByRole("button", RETRY_SEND);
  const restore = screen.getByRole("button", RESTORE_SEND);
  const unconfirmed = screen.getByText("Send preparation not confirmed", { exact: true });
  const input = screen.getByPlaceholder(LIVE_INPUT);
  try {
    await discoverDevice(false);
    await screen.getByTestId("chat-session-row").getByRole("button", { name: "Demo", exact: true }).click();
    await input.fill(text);
    await expect.poll(() => readStoredDrafts()[sourceKey]).toBe(text);
    installLaunchClock();
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    const original = await waitForControl(({ request }) => request.type === "resume_slot");
    await vi.advanceTimersByTimeAsync(SLOT_LAUNCH_TIMEOUT_MS);
    const auto = await waitForControl(({ request }) => request.type === "get_operation_result");
    expect(auto.request).toMatchObject({ target_request_id: original.request.request_id });
    await expect.element(unconfirmed).toBeVisible();
    await expect.element(retry).not.toBeInTheDocument();
    await expect.element(restore).not.toBeInTheDocument();
    expect(harness.channels).toHaveLength(0);

    const relay = harness.relays[0];
    replyControl(relay, auto.route, { type: "get_operation_result_result", control_version: CONTROL_VERSION, status: "error", error: { code: "not_found" },
      target_channel_id: auto.request.channel_id, in_reply_to: auto.request.request_id });
    await expect.element(check).toBeEnabled();
    await expect.element(unconfirmed).toBeVisible();
    await check.click();
    const manual = await waitForControl(({ request }) => request.type === "get_operation_result" && request.request_id !== auto.request.request_id);
    expect(manual.request).toMatchObject({ target_request_id: original.request.request_id });
    harness.slots = [slot];
    replyControl(relay, manual.route, { type: "get_operation_result_result", control_version: CONTROL_VERSION, status: "ok", result: { operation: "resume_slot", slot },
      target_channel_id: manual.request.channel_id, in_reply_to: manual.request.request_id });
    await expect.element(unconfirmed).not.toBeInTheDocument();
    await expect.element(check).not.toBeInTheDocument();
    relay.emit("control", discovery(true));
    await expect.element(retry).toBeEnabled();
    await expect.element(restore).toBeEnabled();
    await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    await expect.element(input).toHaveValue("");
    expect(readStoredDrafts()[sourceKey]).toBe(text);
    expect(harness.channels).toHaveLength(0);
    await retry.click();
    const channel = await waitForHello();
    readySession(channel, true);
    await expect.poll(() => harness.channels.flatMap(sentUserMessages)).toEqual([expect.objectContaining({ text })]);
    expect(controlTraffic().filter(({ request }) => request.type === "resume_slot")).toHaveLength(1);
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test.each(["shell_init_timeout", "slot_unknown", "unknown state"] as const)("resume reconciliation shows %s in the original bubble without sending", async (outcome) => {
  harness.deferResume = true;
  harness.deferOperationQuery = true;
  const stopped = { slot_id: SLOT, session_id: SESSION, project_id: PROJECT, state: "stopped" } as const;
  harness.slots = [stopped];
  const screen = await renderPwa(<PwaApp />);
  const text = "Waiting for the original resume";
  const input = screen.getByPlaceholder(LIVE_INPUT);
  const check = screen.getByRole("button", { name: "Check status", exact: true });
  const retry = screen.getByRole("button", RETRY_SEND);
  const restore = screen.getByRole("button", RESTORE_SEND);
  try {
    await discoverDevice(false);
    await screen.getByTestId("chat-session-row").getByRole("button", { name: "Demo", exact: true }).click();
    await input.fill(text);
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    const original = await waitForControl(({ request }) => request.type === "resume_slot");
    const relay = harness.relays[0];
    const bubble = document.querySelector(".pwa-message.user");
    replyControl(relay, original.route, { type: "resume_slot_result", control_version: CONTROL_VERSION, status: "ok",
      result: { operation: "resume_slot", slot: { ...slot, state: "starting" } }, target_channel_id: original.request.channel_id, in_reply_to: original.request.request_id });
    const auto = await waitForControl(({ request }) => request.type === "get_operation_result");
    expect(auto.request).toMatchObject({ target_request_id: original.request.request_id });
    replyControl(relay, auto.route, { type: "get_operation_result_result", control_version: CONTROL_VERSION, status: "ok",
      result: { operation: "resume_slot", slot: { ...slot, state: "stopping" } }, target_channel_id: auto.request.channel_id, in_reply_to: auto.request.request_id });
    await expect.element(check).toBeEnabled();
    await expect.element(retry).not.toBeInTheDocument();
    await input.fill("Next draft stays here");
    await check.click();
    const manual = await waitForControl(({ request }) => request.type === "get_operation_result" && request.request_id !== auto.request.request_id);
    expect(manual.request).toMatchObject({ target_request_id: original.request.request_id });
    const header = { type: "get_operation_result_result", control_version: CONTROL_VERSION, target_channel_id: manual.request.channel_id, in_reply_to: manual.request.request_id } as const;
    replyControl(relay, manual.route, outcome === "unknown state"
      ? { ...header, status: "ok", result: { operation: "resume_slot", slot: { ...stopped, state: "unknown" } } }
      : { ...header, status: "error", error: { code: outcome } });
    await expect.element(screen.getByText(outcome === "shell_init_timeout" ? /Login shell initialization timed out/ : /Tracking stopped; refresh and check on the computer/)).toBeVisible();
    await expect.element(check).not.toBeInTheDocument();
    await expect.element(input).toHaveValue("Next draft stays here");
    expect(document.querySelector(".pwa-message.user")).toBe(bubble);
    if (outcome === "shell_init_timeout") {
      await expect.element(retry).toBeEnabled();
      await expect.element(restore).toBeEnabled();
    } else {
      // 即便之后发现实例已上线，这条消息也不能自动接管或从原气泡重试。
      harness.slots = [slot];
      relay.emit("control", discovery(true));
      await expect.element(screen.getByTestId("chat-session-row")).toHaveAttribute("data-liveness", "online");
      await expect.element(retry).not.toBeInTheDocument();
      await expect.element(restore).not.toBeInTheDocument();
    }
    expect(harness.channels).toHaveLength(0);
    expect(controlTraffic().filter(({ request }) => request.type === "resume_slot")).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("device pairing leaves the unpaired view for a new draft without starting or opening a worker", async () => {
  const db = await openPwaDatabase(); await db.devices.clear();
  const screen = await renderPwa(<PwaApp />);
  try {
    await vi.waitFor(() => expect(harness.relays[0]?.state).toBe("open"));
    await expect.element(screen.getByRole("heading", { name: "No computers paired yet", exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Start pairing", exact: true }).click();
    await screen.getByRole("textbox", { name: "Pairing code", exact: true }).fill("ABCD1234");
    await vi.waitFor(async () => expect(await db.devices.count()).toBe(1));
    expect(await db.settings.get(activeEndpointSettingKey(makePwaDeviceId(DEVICE)))).toBeUndefined();
    await discoverDevice(true);
    await waitForNewTarget(screen);
    await expect.element(screen.getByRole("heading", { name: "Start a new session", exact: true })).toHaveClass("pwa-sr-only");
    await expect.element(screen.getByTestId("chat-session-row")).toHaveAttribute("data-liveness", "online");
    expect(harness.channels).toHaveLength(0);
    expect(controlTraffic().some(({ request }) => request.type === "start_slot")).toBe(false);
    expect(harness.relays[0].routes[0].purpose).toBe("pairing");
  } finally { await screen.unmount(); }
});

async function openAppSettings(screen: Awaited<ReturnType<typeof renderPwa>>, mobile = false) {
  if (mobile) await screen.getByRole("button", { name: "Open navigation" }).click();
  await screen.getByRole("button", { name: "Open settings", exact: true }).click();
  const settings = screen.getByRole("main", { name: "Settings", exact: true });
  await expect.element(settings.getByRole("heading", { name: "Settings", level: 1 })).toHaveFocus();
  await expect.poll(() => document.querySelector(".pwa-root[data-view-transition]")).toBeNull();
  return settings;
}

test.each([1280, 390])("reset settings cancels or restores real preferences without clearing data or the workspace at %ipx", async width => {
  const mobile = width === 390;
  await page.viewport(width, 844);
  const preferences = [APPEARANCE_STORAGE_KEY, TEXT_SIZE_STORAGE_KEY, ENTER_SENDS_STORAGE_KEY, SESSION_STATUS_CARD_STORAGE_KEY];
  const previous = preferences.map(key => localStorage.getItem(key));
  const db = await openPwaDatabase();
  await db.settings.put({ key: RELAY_SETTING, value: metadata.content });
  const screen = await mountNewWorkspace();
  const input = screen.getByTestId("chat-first-input");
  try {
    await input.fill("Keep my workspace draft");
    const textarea = input.element();
    const settings = await openAppSettings(screen, mobile);
    const settingsElement = settings.element();
    expect(textarea.closest("[inert]")).not.toBeNull();
    textarea.focus();
    expect(settingsElement.contains(document.activeElement)).toBe(true);
    const dark = settings.getByRole("radio", { name: /^Dark/ });
    const large = settings.getByRole("radio", { name: /^Extra large/ });
    const enter = settings.getByRole("switch", { name: /Enter sends messages/ });
    const status = settings.getByRole("switch", { name: /Show session status on desktop/ });
    await dark.click();
    await large.click();
    if ((enter.element() as HTMLInputElement).checked) await enter.click();
    if ((status.element() as HTMLInputElement).checked) await status.click();
    const relay = settings.getByRole("textbox", { name: "Relay URL", exact: true });
    await relay.fill("http://127.0.0.1:8788");

    const reset = settings.getByRole("button", { name: "Reset settings", exact: true });
    const dialog = screen.getByRole("dialog", { name: "Reset settings?", exact: true });
    await reset.click();
    await expect.element(dialog).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(reset).toHaveFocus();
    await expect.element(dark).toBeChecked();
    await expect.element(large).toBeChecked();
    await expect.element(enter).not.toBeChecked();
    await expect.element(status).not.toBeChecked();

    await reset.click();
    await dialog.getByRole("button", { name: "Reset settings", exact: true }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(reset).toHaveFocus();
    expect(settings.element()).toBe(settingsElement);
    await expect.element(settings.getByRole("region", { name: "Appearance" }).getByRole("radio", { name: /^System/ })).toBeChecked();
    await expect.element(large).not.toBeChecked();
    await expect.element(settings.getByRole("radio", { name: /^Follow browser/ })).toBeChecked();
    await expect.element(enter).toBeChecked();
    await expect.element(status).toBeChecked();
    await expect.element(relay).toHaveValue("http://127.0.0.1:8788");
    await expect.element(screen.getByText("Default settings restored.", { exact: true })).toBeVisible();
    expect((await db.settings.get(RELAY_SETTING))?.value).toBe(metadata.content);
    expect(await db.devices.get(makePwaDeviceId(DEVICE))).toBeDefined();
    expect(harness.relays).toHaveLength(1);

    await settings.getByRole("button", { name: mobile ? "Back to navigation" : "Back to workspace" }).click();
    await expect.element(settings).not.toBeInTheDocument();
    if (mobile) {
      const navigation = screen.getByRole("dialog", { name: /Workspace/ });
      await expect.element(navigation.getByRole("button", { name: "Open settings" })).toHaveFocus();
      await userEvent.keyboard("{Escape}");
      await expect.element(navigation).not.toBeInTheDocument();
      await expect.element(screen.getByRole("button", { name: "Open navigation" })).toHaveFocus();
    }
    expect(input.element()).toBe(textarea);
    await expect.element(input).toHaveValue("Keep my workspace draft");
  } finally {
    await screen.unmount();
    preferences.forEach((key, index) => {
      const value = previous[index];
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    });
    resetTextSizeStateForTest();
    window.history.replaceState(null, "");
  }
});

test("a pending clear-data transaction rejects duplicates and keeps its error in the same settings dialog", async () => {
  const db = await openPwaDatabase();
  const screen = await mountNewWorkspace();
  const failure = Promise.withResolvers<void>();
  // 在真实事务内延迟一个表的请求；失败后其余清除也必须回滚。
  const clearIdentity = vi.spyOn(db.identities, "clear").mockImplementation(() => Dexie.Promise.resolve(Dexie.waitFor(failure.promise)));
  try {
    const settings = await openAppSettings(screen);
    const settingsElement = settings.element();
    const clear = settings.getByRole("button", { name: "Clear local data", exact: true });
    await clear.click();
    const dialog = screen.getByRole("dialog", { name: /^Clear this browser's/ });
    const confirm = dialog.getByRole("button", { name: "Clear local data", exact: true });
    const dialogElement = dialog.element();
    const button = confirm.element();
    // 同一事件循环内重复提交，不能只靠渲染后的 disabled 防重。
    for (let click = 0; click < 2; click++) button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await expect.poll(() => clearIdentity.mock.calls.length).toBe(1);
    await expect.element(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    expect(dialog.element()).toBe(dialogElement);
    failure.reject(new Error("test-only storage failure"));
    await expect.element(dialog.getByRole("alert")).toHaveTextContent("Could not clear local data. Try again.");
    await expect.element(confirm).toBeEnabled();
    expect(dialog.element()).toBe(dialogElement);
    expect(clearIdentity).toHaveBeenCalledTimes(1);
    expect(await db.devices.get(makePwaDeviceId(DEVICE))).toBeDefined();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(clear).toHaveFocus();
    expect(settings.element()).toBe(settingsElement);
  } finally {
    failure.resolve();
    clearIdentity.mockRestore();
    await screen.unmount();
    window.history.replaceState(null, "");
  }
});

test("stored Relay selection is used verbatim without legacy default migration", async () => {
  await (await openPwaDatabase()).settings.put({ key: RELAY_SETTING, value: "https://relay-pi.example.test" });
  const screen = await mountNewWorkspace();
  try { expect(harness.relays[0].relayUrl).toBe("https://relay-pi.example.test"); }
  finally { await screen.unmount(); }
});
