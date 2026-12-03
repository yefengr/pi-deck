import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { decodeControlRequest, decodePairRequest, encodeControlResponse, encodePairOk, type ControlResponse, type SlotSummary } from "@pi-deck/protocol/control";
import type { OwnerRoute, RouteToOwner } from "@pi-deck/protocol/outer";
import type { ClientFrame, ServerFrame } from "@/lib/pi-deck/protocol-v2/frames";
import { generateOwnerKeyPair } from "@/lib/pi-deck/crypto";
import { setLanguagePreference } from "@/lib/i18n";
import { toStoredKey } from "@/lib/pwa/runtime";
import { makePwaDeviceId, openPwaDatabase, RELAY_SETTING } from "@/lib/pwa/db";
import { activeEndpointSettingKey } from "@/lib/pwa/active-selection-keys";
import { DRAFT_STORAGE_KEY } from "@/lib/pwa/draft-storage";
import { renderPwa } from "@/test/browser/render";
import { PwaApp } from "./pwa-app";

const DEVICE = btoa(String.fromCharCode(...new Uint8Array(32).fill(1)));
const CONTROL = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const CURSOR = "44444444-4444-4444-8444-444444444444";
const SLOT = "55555555-5555-4555-8555-555555555555";
const SESSION = "66666666-6666-4666-8666-666666666666";
const RUNTIME = "77777777-7777-4777-8777-777777777777";
const slot: SlotSummary = { slot_id: SLOT, project_id: PROJECT, session_id: SESSION, state: "ready", runtime_instance_id: RUNTIME };
type Listener = (value: unknown) => void;
type TestRelay = {
  state: string; ownerId: string; relayUrl: string;
  subscriptions: string[][]; routes: OwnerRoute[]; controls: Array<{ type: string; request_id?: string }>;
  emit: (event: string, value: unknown) => void;
};
type TestChannel = { channelId: string; frames: ClientFrame[]; closed: boolean; emit: (frame: ServerFrame) => void };
const harness = vi.hoisted(() => ({ relays: [] as TestRelay[], channels: [] as TestChannel[], paginate: false }));

vi.mock("@/lib/pi-deck/relay-client", () => ({
  RelayClient: class implements TestRelay {
    state = "idle";
    ownerId = "test-owner";
    relayUrl: string;
    subscriptions: string[][] = [];
    routes: OwnerRoute[] = [];
    controls: Array<{ type: string; request_id?: string }> = [];
    listeners = new Map<string, Set<Listener>>();
    constructor(options: { relayUrl: string }) { this.relayUrl = options.relayUrl; harness.relays.push(this); }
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
      }));
      return true;
    }
    sendRoute(route: OwnerRoute) {
      this.routes.push(route);
      queueMicrotask(() => {
        if (route.purpose === "pairing") {
          const request = decodePairRequest(route.ct);
          this.emit("route", { ...route, target_owner_id: this.ownerId, delivery_id: "pair_delivery", ct: encodePairOk({ type: "pair_ok", control_version: 1, in_reply_to: request.request_id, device_id: DEVICE, hostname: "test-host" }) });
          return;
        }
        if (route.purpose !== "control") return;
        const request = decodeControlRequest(route.ct);
        const head = { control_version: 1 as const, in_reply_to: request.request_id, target_channel_id: request.channel_id, status: "ok" as const };
        let response: ControlResponse;
        if (request.type === "list_projects") response = { ...head, type: "list_projects_result", result: { items: [{ project_id: PROJECT, name: "Demo" }], ...(harness.paginate && !request.cursor ? { next_cursor: CURSOR } : {}) } };
        else if (request.type === "list_slots") response = { ...head, type: "list_slots_result", result: { items: [slot] } };
        else if (request.type === "stop_slot") response = { ...head, type: "stop_slot_result", result: { ...slot, state: "stopped" } };
        else response = { ...head, type: `${request.type}_result`, result: { operation: request.type === "resume_slot" ? "resume_slot" : "start_slot", slot } } as ControlResponse;
        const reply: RouteToOwner = { ...route, target_owner_id: this.ownerId, delivery_id: `delivery_${crypto.randomUUID()}`, ct: encodeControlResponse(response) };
        this.emit("route", reply);
      });
      return true;
    }
    close() { this.state = "closed"; this.emit("state", "closed"); }
  },
}));

vi.mock("@/lib/pi-deck/peer-channel", () => ({
  PeerChannel: class implements TestChannel {
    channelId: string;
    frames: ClientFrame[] = [];
    closed = false;
    private receive: (frame: ServerFrame) => void;
    constructor(options: { channelId: string; onFrame: (frame: ServerFrame) => void }) {
      this.channelId = options.channelId; this.receive = options.onFrame; harness.channels.push(this);
    }
    send(frame: ClientFrame) { if (this.closed) return false; this.frames.push(frame); return true; }
    emit(frame: ServerFrame) { this.receive(frame); }
    close() { this.closed = true; }
  },
}));

const metadata = document.createElement("meta");
metadata.name = "pi-deck-default-relay-url";
beforeEach(async () => {
  metadata.content = "http://127.0.0.1:8787"; document.head.append(metadata);
  setLanguagePreference("en");
  window.localStorage.removeItem("pi-deck-sidebar-collapsed");
  window.localStorage.removeItem(DRAFT_STORAGE_KEY);
  window.sessionStorage.clear();
  harness.relays.length = 0; harness.channels.length = 0; harness.paginate = false;
  await page.viewport(1280, 900);
  const db = await openPwaDatabase();
  await Promise.all(db.tables.map((table) => table.clear()));
  const identity = await generateOwnerKeyPair();
  await db.identities.put({ id: "owner", publicKey: toStoredKey(identity.publicKey), secretKey: toStoredKey(identity.privateKey), createdAt: Date.now() });
  await db.devices.put({ id: makePwaDeviceId(DEVICE), deviceId: DEVICE, hostname: "test-host", relayUrl: metadata.content, pairedAt: new Date().toISOString() });
});
afterEach(() => { metadata.remove(); });

function discovery(endpoints = false, control = CONTROL) {
  return { type: "device_state", device_id: DEVICE, online: true, control_runtime_id: control,
    endpoints: endpoints ? [{ endpoint_id: SLOT, runtime_instance_id: RUNTIME, metadata: { name: "Test session" } }] : [] };
}
async function mountConsole(endpoints = false) {
  const screen = await renderPwa(<PwaApp />);
  await vi.waitFor(() => expect(harness.relays[0]?.state).toBe("open"));
  harness.relays[0].emit("control", discovery(endpoints));
  await expect.element(screen.getByText("Device control online", { exact: true }).last()).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start Demo", exact: true })).toBeVisible();
  return screen;
}
function readySession(channel: TestChannel, advanced: boolean) {
  const hello = channel.frames.find((frame) => frame.type === "session_hello")!;
  channel.emit({ protocol_version: 2, type: "session_ready", target_channel_id: channel.channelId, in_reply_to: hello.id, session_id: SESSION, leaf_id: null, head_seq: 0, self_sender_ref: "self", ...(advanced ? { tool_details: 1 as const } : {}) });
}
async function enterSession(advanced = false) {
  const screen = await mountConsole(true);
  await screen.getByRole("button", { name: "Open session for Demo 55555555", exact: true }).click();
  await vi.waitFor(() => expect(harness.channels).toHaveLength(1));
  const channel = harness.channels[0];
  readySession(channel, advanced);
  await expect.element(screen.getByPlaceholder("Message your agent…")).toBeVisible();
  return { screen, channel };
}
function resetSession(channel: TestChannel) {
  channel.emit({ protocol_version: 2, type: "reset", target_channel_id: channel.channelId, session_id: SESSION, leaf_id: null, reason: "branch_changed" });
}
function replyCommands(channel: TestChannel, requestId: string, name: string, target = channel.channelId) {
  channel.emit({ protocol_version: 2, type: "commands_list", target_channel_id: target, in_reply_to: requestId, commands: [{ name, source: "skill" }], truncated: false });
}
function replyCompact(channel: TestChannel, requestId: string, phase: "accepted" | "completed" | "cancelled") {
  channel.emit({ protocol_version: 2, type: "action_ok", target_channel_id: channel.channelId, in_reply_to: requestId, action: "session_compact", phase });
}

test("matches command discovery to the ready session and ignores stale requests after reset", async () => {
  const { screen, channel } = await enterSession(true);
  try {
    const query = channel.frames.find((frame) => frame.type === "list_commands")!;
    expect(query).toMatchObject({ channel_id: channel.channelId, session_id: SESSION, leaf_id: null });
    const trigger = screen.getByRole("button", { name: "Pi commands", exact: true });
    const item = (name: string) => screen.getByRole("menuitem", { name, exact: true });
    replyCommands(channel, "unrelated-request", "skill:unrelated");
    replyCommands(channel, query.id, "skill:wrong-channel", "wrong-channel");
    await trigger.click();
    await expect.element(item("/new New session")).toBeVisible();
    await expect.element(item("/skill:unrelated")).not.toBeInTheDocument();
    await expect.element(item("/skill:wrong-channel")).not.toBeInTheDocument();

    const leaf = "user-leaf";
    channel.emit({ protocol_version: 2, type: "timeline_event", session_id: SESSION, leaf_id: leaf, event: {
      kind: "user", event_id: "user-event", event_seq: 1, message_id: "user-event", group_id: "group", session_id: SESSION, leaf_id: leaf, timestamp: 2,
      blocks: [{ type: "text", text: "A new live event" }], origin: "extension", delivery: "normal", status: "committed",
    } });
    await expect.element(screen.getByText("A new live event", { exact: true })).toBeVisible();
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
    replacement.emit({ protocol_version: 2, type: "protocol_error", target_channel_id: replacement.channelId, in_reply_to: newQuery.id, code: "invalid_leaf", message: "private query failure" });
    replyCommands(replacement, newQuery.id, "skill:after-error");
    await expect.element(item("/new New session")).toBeVisible();
    await expect.element(item("/skill:after-error")).not.toBeInTheDocument();
    expect(document.querySelector(".pwa-status-error")).toBeNull();
    expect(harness.channels).toHaveLength(2);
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
    channel.emit({ protocol_version: 2, type: "compaction_activity", session_id: SESSION, leaf_id: null, reason: "manual", status: "completed" });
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

test.each([1280, 390])("zero-worker device opens a live control console, not a session at %ipx", async (width) => {
  await page.viewport(width, 844);
  const screen = await mountConsole();
  try {
    expect(harness.relays[0].subscriptions).toContainEqual([DEVICE]);
    expect(harness.channels).toHaveLength(0);
    await expect.element(screen.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  } finally { await screen.unmount(); }
});

test("does not auto-enter the only worker, and returns to console through navigation", async () => {
  const { screen, channel } = await enterSession();
  try {
    expect(channel.frames.map((frame) => frame.type)).toEqual(["session_hello"]);
    await screen.getByRole("button", { name: /^Projects & instances/ }).click();
    await expect.element(screen.getByText("Device control online", { exact: true }).last()).toBeVisible();
    expect(channel.closed).toBe(true);
  } finally { await screen.unmount(); }
});

test("removing the selected slot never opens the other online slot implicitly", async () => {
  const { screen, channel } = await enterSession();
  try {
    const otherSlot = "88888888-8888-4888-8888-888888888888";
    const otherRuntime = "99999999-9999-4999-8999-999999999999";
    harness.relays[0].emit("control", { type: "endpoint_upserted", device_id: DEVICE, control_runtime_id: CONTROL, endpoint: { endpoint_id: otherSlot, runtime_instance_id: otherRuntime, metadata: { name: "Other session" } } });
    harness.relays[0].emit("control", { type: "endpoint_removed", device_id: DEVICE, control_runtime_id: CONTROL, endpoint_id: SLOT, runtime_instance_id: RUNTIME });
    await vi.waitFor(() => expect(channel.closed).toBe(true));
    await expect.element(screen.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
    expect(harness.channels).toHaveLength(1);
    expect(channel.frames.filter((frame) => frame.type === "session_hello")).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("head-zero session sends normal text without queue snapshots, retaining unknown delivery", async () => {
  const { screen, channel } = await enterSession();
  try {
    await screen.getByPlaceholder("Message your agent…").fill("hello minimal worker");
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    const sent = channel.frames.find((frame) => frame.type === "user_message");
    expect(sent?.type).toBe("user_message");
    if (!sent || sent.type !== "user_message") throw new Error("missing user_message");
    expect(sent).not.toHaveProperty("streaming_behavior");
    channel.emit({ protocol_version: 2, type: "user_message_status", target_channel_id: channel.channelId, in_reply_to: sent.id, session_id: SESSION, leaf_id: null, client_request_id: sent.client_request_id, status: "unknown_delivery" });
    await expect.element(screen.getByText("Not confirmed", { exact: true })).toBeVisible();
    expect(channel.frames.some((frame) => ["list_models", "session_status_request", "attachment_capabilities_request", "user_message_status_request"].includes(frame.type))).toBe(false);
    const db = await openPwaDatabase();
    expect(await db.events.count()).toBe(0);
  } finally { await screen.unmount(); }
});

test("model input reflects only correlated action_ok and reports protocol failure", async () => {
  const { screen, channel } = await enterSession();
  try {
    await screen.getByLabelText("Provider", { exact: true }).fill("local");
    await screen.getByLabelText("Model ID", { exact: true }).fill("demo");
    await screen.getByRole("button", { name: "Set model", exact: true }).click();
    const request = channel.frames.find((frame) => frame.type === "model_set")!;
    channel.emit({ protocol_version: 2, type: "action_ok", target_channel_id: channel.channelId, in_reply_to: "unrelated", action: "model_set", thinking_level: "off", model: { provider: "local", id: "wrong", name: "Wrong", reasoning: false, context_window: 1000, vision: false } });
    await expect.element(screen.getByText("Waiting for the model result…", { exact: true })).toBeVisible();
    channel.emit({ protocol_version: 2, type: "action_ok", target_channel_id: channel.channelId, in_reply_to: request.id, action: "model_set", thinking_level: "off", model: { provider: "local", id: "demo", name: "Demo", reasoning: false, context_window: 1000, vision: false } });
    await expect.element(screen.getByText("Model updated: local / demo", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Set model", exact: true }).click();
    const failed = channel.frames.filter((frame) => frame.type === "model_set").at(-1)!;
    channel.emit({ protocol_version: 2, type: "protocol_error", target_channel_id: channel.channelId, in_reply_to: failed.id, code: "invalid_message", message: "private host error" });
    await expect.element(screen.getByText("Model setting failed. Check provider and model_id.", { exact: true })).toBeVisible();
    expect(document.body.textContent).not.toContain("private host error");
  } finally { await screen.unmount(); }
});

test("ping requires matching channel and request and releases on device offline", async () => {
  const { screen, channel } = await enterSession();
  try {
    await screen.getByRole("button", { name: "Check connection", exact: true }).click();
    const ping = channel.frames.find((frame) => frame.type === "ping")!;
    channel.emit({ protocol_version: 2, type: "pong", target_channel_id: "wrong_channel", in_reply_to: ping.id });
    channel.emit({ protocol_version: 2, type: "pong", target_channel_id: channel.channelId, in_reply_to: "wrong_request" });
    await expect.element(screen.getByText("Waiting for Pong…", { exact: true })).toBeVisible();
    channel.emit({ protocol_version: 2, type: "pong", target_channel_id: channel.channelId, in_reply_to: ping.id });
    await expect.element(screen.getByText("Pong received from this session.", { exact: true })).toBeVisible();
    harness.relays[0].emit("control", { type: "device_offline", device_id: DEVICE, control_runtime_id: CONTROL });
    await vi.waitFor(() => expect(channel.closed).toBe(true));
    await expect.element(screen.getByText("Device control offline", { exact: true }).last()).toBeVisible();
    expect(await (await openPwaDatabase()).devices.count()).toBe(1);
  } finally { await screen.unmount(); }
});

test("control runtime replacement rebuilds the client and ignores stale offline", async () => {
  const screen = await mountConsole();
  try {
    const relay = harness.relays[0];
    const replacement = "88888888-8888-4888-8888-888888888888";
    relay.emit("control", discovery(false, replacement));
    await vi.waitFor(() => expect(relay.routes.some((route) => route.target.kind === "control" && route.target.control_runtime_id === replacement)).toBe(true));
    relay.emit("control", { type: "device_offline", device_id: DEVICE, control_runtime_id: CONTROL });
    await expect.element(screen.getByText("Device control online", { exact: true }).last()).toBeVisible();
  } finally { await screen.unmount(); }
});

test("console wires pagination and start to control routes without entering a session", async () => {
  harness.paginate = true;
  const screen = await mountConsole();
  try {
    await screen.getByRole("button", { name: "Load more projects", exact: true }).click();
    await vi.waitFor(() => expect(harness.relays[0].routes.map((route) => decodeControlRequest(route.ct)).some((request) => request.type === "list_projects" && request.cursor === CURSOR)).toBe(true));
    await screen.getByRole("button", { name: "Start Demo", exact: true }).click();
    await vi.waitFor(() => expect(harness.relays[0].routes.map((route) => decodeControlRequest(route.ct)).filter((request) => request.type === "start_slot")).toHaveLength(1));
    expect(harness.channels).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test("device pairing persists only device selection and enters console with no worker hello", async () => {
  const db = await openPwaDatabase(); await db.devices.clear();
  const screen = await renderPwa(<PwaApp />);
  try {
    await vi.waitFor(() => expect(harness.relays[0]?.state).toBe("open"));
    await screen.getByRole("button", { name: "Pair a computer", exact: true }).first().click();
    await screen.getByRole("textbox", { name: "Pairing code", exact: true }).fill("ABCD1234");
    await vi.waitFor(async () => expect(await db.devices.count()).toBe(1));
    expect(await db.settings.get(activeEndpointSettingKey(makePwaDeviceId(DEVICE)))).toBeUndefined();
    expect(harness.channels).toHaveLength(0);
    harness.relays[0].emit("control", discovery());
    await expect.element(screen.getByText("Device control online", { exact: true }).last()).toBeVisible();
    expect(harness.relays[0].routes[0].purpose).toBe("pairing");
  } finally { await screen.unmount(); }
});

test("stored Relay selection is used verbatim without legacy default migration", async () => {
  await (await openPwaDatabase()).settings.put({ key: RELAY_SETTING, value: "https://relay-pi.example.test" });
  const screen = await mountConsole();
  try { expect(harness.relays[0].relayUrl).toBe("https://relay-pi.example.test"); }
  finally { await screen.unmount(); }
});
