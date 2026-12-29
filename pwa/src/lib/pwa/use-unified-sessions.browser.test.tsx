import { useCallback, useLayoutEffect, useState } from "react";
import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { CONTROL_VERSION, decodeControlRequest, encodeControlEvent, encodeControlResponse, type ControlRequest, type ControlResponse, type SlotSummary } from "@pi-air/protocol/control";
import type { OwnerRoute, RouteToOwner } from "@pi-air/protocol/outer";
import { DEFAULT_CONTROL_TIMEOUT_MS } from "../control/control-client";
import type { DiscoveredDevice } from "../pi-air/device-discovery";
import { getPwaDatabase, makePwaDeviceId } from "./db";
import { listTimelineSessions, mergeTimelineEvents, type TimelineSessionSummary } from "./timeline-store";
import { useUnifiedSessions, type UnifiedSessions } from "./use-unified-sessions";

const identity = (n: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(n)));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const a = identity(1), b = identity(2), owner = identity(3);
const first = uuid(1), second = uuid(2), third = uuid(3), project = uuid(4);
const devices = [{ deviceId: a }, { deviceId: b }];
const stopped = (n: number): SlotSummary => ({ slot_id: uuid(n), session_id: uuid(n + 100), project_id: project, state: "stopped" });
const discovery = (id: string, runtime: string): DiscoveredDevice => ({ deviceId: id, controlRuntimeId: runtime, endpoints: [] });
const liveSlot = (n: number) => ({ ...stopped(n), state: "running" as const, runtime_instance_id: uuid(n + 200), created_at: 1_700_000_000_000 - n });
type LiveSlot = ReturnType<typeof liveSlot>;
const liveCursor = (slot: LiveSlot) => `${slot.created_at}:${slot.slot_id}`;
const discoverSlots = (slots: readonly LiveSlot[]): DiscoveredDevice => ({
  ...discovery(a, first),
  endpoints: slots.map((slot) => ({ endpoint_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id, metadata: { name: "Session" } })),
});
const cached = (slot: SlotSummary, sessionId = slot.session_id): TimelineSessionSummary => ({
  id: `${a}:${slot.slot_id}:${sessionId}`, deviceId: a, endpointId: slot.slot_id, sessionId,
  leafId: null, startedAt: 1, updatedAt: 2, eventCount: 1, preview: "Cached session",
});

class LoopbackControl {
  readonly ownerId = owner;
  readonly state = "open";
  readonly requests: { route: OwnerRoute; request: ControlRequest }[] = [];
  refusePin = false;
  private readonly routes = new Set<(route: RouteToOwner) => void>();
  on(event: "route", listener: (route: RouteToOwner) => void): () => void;
  on(event: "state", listener: (state: string) => void): () => void;
  on(event: string, listener: ((route: RouteToOwner) => void) | ((state: string) => void)) {
    if (event !== "route") return () => {};
    const routeListener = listener as (route: RouteToOwner) => void;
    this.routes.add(routeListener);
    return () => { this.routes.delete(routeListener); };
  }
  sendRoute(route: OwnerRoute) {
    const request = decodeControlRequest(route.ct);
    this.requests.push({ route, request });
    return !(this.refusePin && request.type === "set_session_pin");
  }
  pinsChanged({ route }: LoopbackControl["requests"][number]) {
    const ct = encodeControlEvent({ type: "session_pins_changed", control_version: CONTROL_VERSION });
    for (const callback of this.routes) callback({ ...route, target_owner_id: owner, delivery_id: crypto.randomUUID(), ct });
  }
  reply(sent: LoopbackControl["requests"][number], result: { items: SlotSummary[]; next_cursor?: string } | "failure" | "invalid_cursor" | "unauthorized" | "project_failure" = { items: [] }) {
    const { route, request } = sent;
    const head = { control_version: CONTROL_VERSION, in_reply_to: request.request_id, target_channel_id: request.channel_id };
    let response: ControlResponse;
    if (request.type === "list_projects") response = result === "unauthorized" || result === "project_failure"
      ? { ...head, type: "list_projects_result", status: "error", error: { code: result === "unauthorized" ? result : "capacity" } }
      : { ...head, type: "list_projects_result", status: "ok", result: { items: [{ project_id: project, name: "Project" }] } };
    else if (request.type === "list_slots") response = typeof result === "string"
      ? { ...head, type: "list_slots_result", status: "error", error: { code: result === "failure" || result === "project_failure" ? "capacity" : result } }
      : { ...head, type: "list_slots_result", status: "ok", result };
    else if (request.type === "set_session_pin") response = result === "failure" || result === "unauthorized"
      ? { ...head, type: "set_session_pin_result", status: "error", error: { code: result === "failure" ? "stale" : result } }
      : { ...head, type: "set_session_pin_result", status: "ok", result: {
        slot_id: request.slot_id, session_id: request.session_id, ...(request.pinned ? { pinned_at: 10 } : {}),
      } };
    else throw new Error("Unexpected mutation");
    for (const callback of this.routes) callback({ ...route, target_owner_id: owner, delivery_id: crypto.randomUUID(), ct: encodeControlResponse(response) });
  }
}

async function mount(relay: LoopbackControl, deviceList: readonly DiscoveredDevice[], initialHistories: readonly TimelineSessionSummary[] = [], persistent = false) {
  let state!: UnifiedSessions;
  function Harness({ discovered, selectedKey, pairedAt }: { discovered: ReadonlyMap<string, DiscoveredDevice>; selectedKey?: string; pairedAt?: string }) {
    const [histories, setHistories] = useState(initialHistories);
    const refreshHistory = useCallback(async () => { setHistories(await listTimelineSessions()); }, []);
    const result = useUnifiedSessions({ relay, devices: pairedAt ? [{ deviceId: a, pairedAt }, devices[1]] : devices, onlineDevices: discovered, histories, selectedKey,
      onHistoryOrderSaved: persistent ? refreshHistory : undefined });
    useLayoutEffect(() => { state = result; }, [result]);
    return null;
  }
  const element = (list: readonly DiscoveredDevice[], selectedKey?: string, pairedAt?: string) =>
    <Harness discovered={new Map(list.map((device) => [device.deviceId, device]))} selectedKey={selectedKey} pairedAt={pairedAt} />;
  const screen = await render(element(deviceList));
  return { state: () => state, update: (list: readonly DiscoveredDevice[], selectedKey?: string, pairedAt?: string) => screen.rerender(element(list, selectedKey, pairedAt)), unmount: () => screen.unmount() };
}

test("pin invalidation refreshes that Host; unpinning returns an old session to its natural page", async () => {
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first)]);
  const old = { ...stopped(90), created_at: 1 }, fresh = { ...stopped(10), created_at: 2 };
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  const sent = relay.requests.find(s => s.request.type === "list_slots")!;
  relay.pinsChanged(sent);
  for (const entry of relay.requests.slice()) relay.reply(entry, { items: [fresh], next_cursor: "next" });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  relay.reply(relay.requests[2], { items: [{ ...old, pinned_at: 10 }], next_cursor: "old" });
  await vi.waitFor(() => expect(app.state().sessions[0]?.pinnedAt).toBe(10));
  const change = app.state().setSessionPin(app.state().sessions[0], false);
  expect(relay.requests[3].request).toMatchObject({ type: "set_session_pin", slot_id: old.slot_id, session_id: old.session_id, pinned: false });
  relay.reply(relay.requests[3]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
  relay.reply(relay.requests[4], { items: [fresh], next_cursor: "normal" });
  await change;
  await vi.waitFor(() => expect(app.state().sessions.map(row => row.slotId)).toEqual([fresh.slot_id]));
  expect(relay.requests).toHaveLength(5);
  expect(app.state().deviceReads.get(a)?.slotCursor).toBe("normal");
  const more = app.state().loadMoreSlots(a);
  await vi.waitFor(() => expect(relay.requests[5]?.request).toMatchObject({ type: "list_slots", cursor: "normal" }));
  relay.reply(relay.requests[5], { items: [old] });
  await more;
  await vi.waitFor(() => expect(app.state().sessions.map(row => [row.slotId, row.pinnedAt])).toEqual([[fresh.slot_id, undefined], [old.slot_id, undefined]]));
  const retry = app.state().setSessionPin(app.state().sessions[1], true);
  const rejected = expect(retry).rejects.toMatchObject({ code: "stale" });
  relay.reply(relay.requests[6], "failure");
  await rejected;
  await vi.waitFor(() => expect(relay.requests[7]?.request.type).toBe("list_slots"));
  relay.reply(relay.requests[7], { items: [fresh, old] });
  expect(relay.requests.filter(s => s.request.type === "set_session_pin")).toHaveLength(2);
  expect(app.state().sessions.some(row => row.pinnedAt !== undefined)).toBe(false);
});

test("a direct confirmation survives an old read and a failed refresh; later Host reads take over", async () => {
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first)]);
  const row = stopped(10);
  try {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
    for (const sent of relay.requests) relay.reply(sent, { items: [row] });
    await vi.waitFor(() => expect(app.state().sessions[0]?.slot).toEqual(row));
    relay.pinsChanged(relay.requests[0]);
    await vi.waitFor(() => expect(relay.requests[2]?.request.type).toBe("list_slots"));
    const write = app.state().setSessionPin(app.state().sessions[0], true);
    relay.reply(relay.requests[3]);
    await write;
    await vi.waitFor(() => expect(app.state().sessions[0]?.pinnedAt).toBe(10));
    relay.reply(relay.requests[2], { items: [] });
    await vi.waitFor(() => expect(relay.requests[4]?.request.type).toBe("list_slots"));
    expect(app.state().sessions[0]?.pinnedAt).toBe(10);
    relay.reply(relay.requests[4], "failure");
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.slotError).toBe("capacity"));
    expect(app.state().sessions[0]?.pinnedAt).toBe(10);
    relay.pinsChanged(relay.requests[4]);
    await vi.waitFor(() => expect(relay.requests[5]?.request.type).toBe("list_slots"));
    relay.reply(relay.requests[5], { items: [row] });
    await vi.waitFor(() => expect(app.state().sessions[0]?.pinnedAt).toBeUndefined());
    expect(relay.requests.filter(sent => sent.request.type === "set_session_pin")).toHaveLength(1);
  } finally { await app.unmount(); }
});

test.each(["transport", "timeout"] as const)("a %s pin is checked by reading, not resending, and a failed read leaves it unknown", async (mode) => {
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first)]);
  const row = stopped(10);
  let settled = false;
  const unknown = vi.fn();
  try {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
    for (const sent of relay.requests) relay.reply(sent, { items: [row] });
    await vi.waitFor(() => expect(app.state().sessions[0]?.slot).toEqual(row));
    relay.refusePin = mode === "transport";
    if (mode === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const write = app.state().setSessionPin(app.state().sessions[0], true, unknown).then(() => { settled = true; });
    if (mode === "timeout") {
      await vi.advanceTimersByTimeAsync(DEFAULT_CONTROL_TIMEOUT_MS);
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(relay.requests[3]?.request.type).toBe("list_slots"));
    expect(unknown).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    relay.reply(relay.requests[3], "failure");
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.slotError).toBe("capacity"));
    expect(settled).toBe(false);
    expect(relay.requests).toHaveLength(4);
    relay.pinsChanged(relay.requests[3]);
    await vi.waitFor(() => expect(relay.requests[4]?.request.type).toBe("list_slots"));
    relay.reply(relay.requests[4], { items: [{ ...row, pinned_at: 22 }] });
    await write;
    await vi.waitFor(() => expect(app.state().sessions[0]?.pinnedAt).toBe(22));
    expect(relay.requests.filter(sent => sent.request.type === "set_session_pin")).toHaveLength(1);
  } finally { vi.useRealTimers(); await app.unmount(); }
});

test("control generation and slot session turnover cannot reuse an old pin target or its reply", async () => {
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first)]);
  const row = stopped(10);
  const replacement = { ...row, session_id: uuid(990) };
  const unknown = vi.fn();
  try {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
    for (const sent of relay.requests) relay.reply(sent, { items: [row] });
    await vi.waitFor(() => expect(app.state().sessions[0]?.slot).toEqual(row));
    const original = app.state().sessions[0];
    const write = app.state().setSessionPin(original, true, unknown);
    const sent = relay.requests[2];
    await app.update([discovery(a, second)]);
    await write;
    expect(unknown).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
    for (const entry of relay.requests.slice(3)) relay.reply(entry, { items: [replacement] });
    await vi.waitFor(() => expect(app.state().sessions[0]?.slot).toEqual(replacement));
    relay.reply(sent);
    await expect(app.state().setSessionPin(original, true)).rejects.toMatchObject({ code: "stale" });
    expect(relay.requests.filter(entry => entry.request.type === "set_session_pin")).toEqual([sent]);
    expect(app.state().sessions[0]?.pinnedAt).toBeUndefined();
  } finally { await app.unmount(); }
});

test("updates existing offline entries only and distinguishes a page of pins from a completed group", async () => {
  const db = getPwaDatabase();
  const old = { ...stopped(33), deviceId: a, id: "offline", pinned_at: 4, updatedAt: 1 };
  await db.slots.put(old);
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first)]);
  try {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
    for (const sent of relay.requests.slice()) relay.reply(sent, { items: [{ ...stopped(1), pinned_at: 10 }], next_cursor: "pins" });
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.controlReady).toBe(true));
    expect(await db.slots.get(old.id)).toEqual(old);
    const more = app.state().loadMoreSlots(a);
    await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
    relay.reply(relay.requests[2], { items: [{ ...stopped(33), pinned_at: 7 }, stopped(2)] });
    await more;
    await vi.waitFor(async () => expect(await db.slots.get(old.id)).toEqual({ ...old, pinned_at: 7 }));
    relay.pinsChanged(relay.requests[2]);
    await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
    relay.reply(relay.requests[3], { items: [stopped(2)] });
    await vi.waitFor(async () => expect(await db.slots.get(old.id)).not.toHaveProperty("pinned_at"));
    expect(await db.slots.count()).toBe(1);
  } finally {
    await app.unmount();
    await db.slots.clear();
  }
});

test("pages independently and refreshes just the requested computer", async () => {
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first), discovery(b, second)]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
  const page = Array.from({ length: 32 }, (_, i) => stopped(i + 10));
  for (const sent of relay.requests) relay.reply(sent, sent.route.device_id === a ? { items: page, next_cursor: page.at(-1)!.slot_id } : { items: [stopped(50)] });
  await vi.waitFor(() => expect(app.state().offline).toHaveLength(33));
  const reading = app.state().loadMoreSlots(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
  expect(relay.requests[4].request).toMatchObject({ type: "list_slots", cursor: page.at(-1)!.slot_id });
  relay.reply(relay.requests[4], { items: [stopped(42)] });
  await reading;
  await vi.waitFor(() => expect(app.state().offline.filter((row) => row.deviceId === a)).toHaveLength(33));

  const refreshing = app.state().refresh(b);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(7));
  expect(relay.requests.slice(5).map((sent) => sent.route.device_id)).toEqual([b, b]);
  await vi.waitFor(() => expect(app.state().deviceReads.get(b)).toMatchObject({ controlReady: true, slotsLoading: true, projectsLoading: true }));
  for (const sent of relay.requests.slice(5)) relay.reply(sent, "failure");
  await refreshing;
  await vi.waitFor(() => {
    expect(app.state().deviceReads.get(b)?.error).toBe("capacity");
    expect(app.state().offline.find((row) => row.deviceId === b)?.canResume).toBe(false);
    expect(app.state().offline.find((row) => row.deviceId === a)?.canResume).toBe(true);
  });
});

test("refresh keeps the opened page depth and resumes from its fresh cursor, not from live supplements", async () => {
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first)]);
  const page = Array.from({ length: 32 }, (_, i) => stopped(i + 10));
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: page, next_cursor: "page2" });
  await vi.waitFor(() => expect(app.state().sessions).toHaveLength(32));
  const more = app.state().loadMoreSlots(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  relay.reply(relay.requests[2], { items: [stopped(42)], next_cursor: "page3" });
  await more;
  const refresh = app.state().refresh(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
  for (const sent of relay.requests.slice(3)) relay.reply(sent, { items: page, next_cursor: "fresh2" });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(6));
  expect(relay.requests[5].request).toMatchObject({ type: "list_slots", cursor: "fresh2" });
  relay.reply(relay.requests[5], { items: [{ ...stopped(42), session_name: "Updated" }], next_cursor: "fresh3" });
  await refresh;
  await vi.waitFor(() => expect(app.state().sessions.at(-1)).toMatchObject({ slotId: uuid(42), title: "Updated", canResume: true }));
  expect(app.state().deviceReads.get(a)?.slotCursor).toBe("fresh3");
  expect(relay.requests).toHaveLength(6);
});

test("a fourth-page refresh failure commits the verified prefix with active supplements, then retries only page four", async () => {
  const relay = new LoopbackControl();
  const live = liveSlot(90);
  const app = await mount(relay, [discoverSlots([live])]);
  const page = (n: number) => ({ items: [{ ...stopped(n), created_at: live.created_at + 10 - n }], next_cursor: `page${n + 1}` });
  try {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
    for (const sent of relay.requests.slice()) relay.reply(sent, page(1));
    await vi.waitFor(() => expect(relay.requests[2]?.request).toMatchObject({ slot_ids: [live.slot_id] }));
    relay.reply(relay.requests[2], { items: [live] });
    await vi.waitFor(() => expect(app.state().online[0]?.liveReady).toBe(true));
    for (const n of [2, 3, 4]) {
      const pending = app.state().loadMoreSlots(a);
      await vi.waitFor(() => expect(relay.requests[n + 1]?.request).toMatchObject({ cursor: `page${n}` }));
      relay.reply(relay.requests[n + 1], page(n));
      await pending;
    }
    await vi.waitFor(() => expect(app.state().offline).toHaveLength(4));
    app.state().setNavigationDepth(new Map([[a, 4]]));
    const refreshing = app.state().refresh(a);
    await vi.waitFor(() => expect(relay.requests).toHaveLength(8));
    for (const sent of relay.requests.slice(6)) relay.reply(sent, { items: [{ ...page(1).items[0], session_name: "fresh" }], next_cursor: "fresh2" });
    for (const n of [2, 3, 4]) {
      await vi.waitFor(() => expect(relay.requests[n + 6]?.request).toMatchObject({ cursor: `fresh${n}` }));
      expect(app.state().offline).toHaveLength(4);
      expect(app.state().offline[0].title).not.toBe("fresh");
      relay.reply(relay.requests[n + 6], n === 4 ? "failure" : { items: [stopped(n)], next_cursor: `fresh${n + 1}` });
    }
    await vi.waitFor(() => expect(relay.requests[11]?.request).toMatchObject({ slot_ids: [live.slot_id] }));
    relay.reply(relay.requests[11], { items: [live] });
    await refreshing;
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)).toMatchObject({
      slotError: null, slotAppendError: "capacity", controlReady: true, slotsLoaded: true, pinsComplete: true,
      slotCursor: "fresh4", slotBoundary: { slot_id: uuid(1) }, slotsLoading: false,
    }));
    expect([...app.state().deviceReads.get(a)!.slotPages]).toEqual([[uuid(1), 1], [uuid(2), 2], [uuid(3), 3]]);
    expect(app.state().offline.map(row => [row.slotId, row.createdAt, row.canResume])).toEqual([1, 2, 3].map(n => [uuid(n), page(n).items[0].created_at, true]));
    expect(app.state().offline[0].title).toBe("fresh");
    expect(app.state().online[0]?.liveReady).toBe(true);
    const retry = app.state().retrySlots(a);
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)).toMatchObject({ slotAppending: true, slotsLoading: false, controlReady: true, pinsComplete: true }));
    expect(relay.requests[12]?.request).toMatchObject({ cursor: "fresh4" });
    relay.reply(relay.requests[12], page(4));
    await retry;
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)).toMatchObject({ slotAppendError: null, slotCursor: "page5", slotBoundary: page(4).items[0] }));
    expect(relay.requests).toHaveLength(13);
  } finally { await app.unmount(); }
});

test("a pin notice spans the queued refresh and later pages; reducing depth does not erase known times or prove a raw boundary", async () => {
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first)]);
  const old = { ...stopped(31), created_at: 0 };
  const fresh = { ...stopped(30), created_at: 1 };
  try {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
    for (const sent of relay.requests.slice()) relay.reply(sent, { items: [fresh], next_cursor: "old" });
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.slotsLoaded).toBe(true));
    const more = app.state().loadMoreSlots(a);
    await vi.waitFor(() => expect(relay.requests[2]?.request).toMatchObject({ cursor: "old" }));
    app.state().setNavigationDepth(new Map());
    relay.pinsChanged(relay.requests[2]);
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.pinNotice).toBeTypeOf("symbol"));
    const notice = app.state().deviceReads.get(a)!.pinNotice;
    relay.reply(relay.requests[2], { items: [old] });
    await more;
    await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
    relay.reply(relay.requests[3], { items: [fresh], next_cursor: "fresh" });
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)).toMatchObject({ slotsLoading: false, pinNotice: notice, slots: [fresh] }));
    expect(relay.requests).toHaveLength(4);
    const continuation = app.state().loadMoreSlots(a);
    await vi.waitFor(() => expect(relay.requests[4]?.request).toMatchObject({ cursor: "fresh" }));
    relay.reply(relay.requests[4], { items: [stopped(31)], next_cursor: "next" });
    await continuation;
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)).toMatchObject({ pinNotice: notice, slots: [fresh, old], slotBoundary: fresh }));
    const failing = app.state().loadMoreSlots(a);
    await vi.waitFor(() => expect(relay.requests[5]?.request).toMatchObject({ cursor: "next" }));
    relay.reply(relay.requests[5], "failure");
    await failing;
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)).toMatchObject({ pinNotice: undefined, slotAppendError: "capacity", slotError: null }));
  } finally { await app.unmount(); }
});

test.each(["repeated", "empty", "reverse", "invalid_cursor"] as const)("a %s cursor chain gets one clean restart, then stops for manual retry", async problem => {
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first)]);
  const firstPage = { items: [{ ...stopped(31), created_at: 0 }], next_cursor: "again" };
  const invalid = problem === "invalid_cursor" ? problem : problem === "empty" ? { items: [], next_cursor: "new" }
    : problem === "reverse" ? { items: [{ ...stopped(32), created_at: 1 }] } : firstPage;
  try {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
    for (const sent of relay.requests.slice()) relay.reply(sent, firstPage);
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.slotsLoaded).toBe(true));
    const more = app.state().loadMoreSlots(a);
    await vi.waitFor(() => expect(relay.requests[2]?.request).toMatchObject({ cursor: "again" }));
    relay.reply(relay.requests[2], invalid);
    await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
    expect(relay.requests[3].request).not.toHaveProperty("cursor");
    relay.reply(relay.requests[3], firstPage);
    await more;
    const next = app.state().loadMoreSlots(a);
    await vi.waitFor(() => expect(relay.requests[4]?.request).toMatchObject({ cursor: "again" }));
    relay.reply(relay.requests[4], invalid);
    await next;
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)).toMatchObject({ slotAppendError: "invalid_cursor", slotError: null, controlReady: true }));
    await app.state().loadMoreSlots(a);
    expect(relay.requests).toHaveLength(5);
    const retry = app.state().retrySlots(a);
    await vi.waitFor(() => expect(relay.requests).toHaveLength(6));
    expect(relay.requests[5].request).not.toHaveProperty("cursor");
    relay.reply(relay.requests[5], { items: [stopped(35)] });
    await retry;
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)).toMatchObject({ slotAppendError: null, slots: [stopped(35)] }));
  } finally { await app.unmount(); }
});

test.each(["selected", "active", "other"])("an unknown %s pin needs a committed lookup or a later verified page", async source => {
  const relay = new LoopbackControl();
  const live = liveSlot(50);
  const device = source === "active" ? discoverSlots([live]) : discovery(a, first);
  const app = await mount(relay, [device]);
  const item = source === "active" ? live : stopped(50), pinned = { ...item, pinned_at: 1 };
  try {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
    for (const sent of relay.requests.slice()) relay.reply(sent, { items: [item] });
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.slotsLoaded).toBe(true));
    if (source === "selected") await app.update([device], app.state().sessions[0].key);
    relay.refusePin = true;
    let settled = false;
    const write = app.state().setSessionPin(app.state().sessions[0], true).then(() => {
      settled = true;
      expect(app.state().sessions.find(row => row.slotId === item.slot_id)?.pinnedAt).toBe(1);
    });
    await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
    relay.reply(relay.requests[3], { items: [{ ...stopped(49), pinned_at: 2 }], next_cursor: "pins" });
    await vi.waitFor(() => expect(relay.requests[4]?.request).toMatchObject({ slot_ids: [item.slot_id] }));
    expect(settled).toBe(false);
    relay.reply(relay.requests[4], "failure");
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)).toMatchObject({ slotsLoading: false, pinsComplete: false }));
    expect(settled).toBe(false);
    const more = app.state().loadMoreSlots(a);
    await vi.waitFor(() => expect(relay.requests[5]?.request).toMatchObject({ cursor: "pins" }));
    relay.reply(relay.requests[5], { items: [pinned], next_cursor: "later" });
    await Promise.all([more, write]);
    expect(relay.requests).toHaveLength(6);
  } finally { await app.unmount(); }
});

test("a cursor lost while refreshing multiple pages restarts from one clean first page", async () => {
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first)]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: [stopped(10)], next_cursor: "page2" });
  await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.controlReady).toBe(true));
  const more = app.state().loadMoreSlots(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  relay.reply(relay.requests[2], { items: [stopped(11)] });
  await more;
  const refresh = app.state().refresh(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
  for (const sent of relay.requests.slice(3)) relay.reply(sent, { items: [stopped(12)], next_cursor: "expired" });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(6));
  relay.reply(relay.requests[5], "invalid_cursor");
  await vi.waitFor(() => expect(relay.requests).toHaveLength(7));
  expect(relay.requests[6].request).not.toHaveProperty("cursor");
  relay.reply(relay.requests[6], { items: [stopped(13)], next_cursor: "fresh" });
  await refresh;
  await vi.waitFor(() => expect(app.state().deviceReads.get(a)).toMatchObject({ controlReady: true, slotCursor: "fresh" }));
  expect(app.state().sessions.map(row => row.slotId)).toEqual([uuid(13)]);
});

test.each([true, false])("rechecks only the selected off-page slot after its Worker exits (same session: %s)", async sameSession => {
  const relay = new LoopbackControl();
  const active = liveSlot(42);
  const app = await mount(relay, [discoverSlots([active])], [cached(active), cached(stopped(43))]);
  const page = Array.from({ length: 32 }, (_, i) => stopped(i + 10));
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: page, next_cursor: "page2" });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  relay.reply(relay.requests[2], { items: [active] });
  await vi.waitFor(() => expect(app.state().online[0]?.liveReady).toBe(true));
  const key = app.state().online[0].key;
  await app.update([discovery(a, first)], key);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
  for (const sent of relay.requests.slice(3)) relay.reply(sent, { items: page, next_cursor: "page2" });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(6));
  expect(relay.requests[5].request).toMatchObject({ type: "list_slots", slot_ids: [active.slot_id] });
  relay.reply(relay.requests[5], { items: [{ ...stopped(42), session_id: sameSession ? active.session_id : uuid(900) }] });
  await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.slotsLoading).toBe(false));
  expect(app.state().sessions.find(row => row.key === key)).toMatchObject({
    liveness: sameSession ? "stopped" : "history_only", canResume: sameSession, liveReady: false,
  });
  expect(app.state().deviceReads.get(a)?.slotCursor).toBe("page2");
  expect(relay.requests).toHaveLength(6);
});

test("selecting a cached history queries only its slot; a late reply after switching cannot enable it", async () => {
  const relay = new LoopbackControl();
  const device = discovery(a, first);
  const app = await mount(relay, [device], [cached(stopped(42)), cached(stopped(43))]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: [stopped(10)], next_cursor: "page2" });
  await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.controlReady).toBe(true));
  const targets = app.state().sessions.filter(row => row.liveness === "history_only");
  expect(targets).toHaveLength(2);
  for (const [index, row] of targets.entries()) {
    await app.update([device], row.key);
    await vi.waitFor(() => expect(relay.requests).toHaveLength(3 + index));
    expect(relay.requests[2 + index].request).toMatchObject({ type: "list_slots", slot_ids: [row.endpointId] });
  }
  relay.reply(relay.requests[2], { items: [stopped(42)] });
  relay.reply(relay.requests[3], { items: [stopped(43)] });
  await vi.waitFor(() => expect(app.state().sessions.find(row => row.key === targets[1].key)?.canResume).toBe(true));
  expect(app.state().sessions.find(row => row.key === targets[0].key)?.canResume).toBe(false);
  expect(app.state().deviceReads.get(a)?.slotCursor).toBe("page2");
  expect(relay.requests).toHaveLength(4);
});

async function selectOffPageHistory() {
  const relay = new LoopbackControl();
  const device = discovery(a, first);
  const app = await mount(relay, [device], [cached(stopped(42))]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: [stopped(10)], next_cursor: "page2" });
  await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.controlReady).toBe(true));
  const key = app.state().sessions.find(row => row.liveness === "history_only")!.key;
  await app.update([device], key);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  return { app, relay, key };
}

test("an older lookup cannot restore permission after refresh found a replacement session", async () => {
  const { app, relay, key } = await selectOffPageHistory();
  const refresh = app.state().refresh(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
  for (const sent of relay.requests.slice(3)) relay.reply(sent, { items: [stopped(10)], next_cursor: "fresh" });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(6));
  relay.reply(relay.requests[5], { items: [{ ...stopped(42), session_id: uuid(900) }] });
  await refresh;
  relay.reply(relay.requests[2], { items: [stopped(42)] });
  // 等另一页落定，确保旧补查已有机会发布结果。
  const more = app.state().loadMoreSlots(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(7));
  relay.reply(relay.requests[6], { items: [stopped(11)], next_cursor: "next" });
  await more;
  await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.slotCursor).toBe("next"));
  expect(app.state().sessions.find(row => row.key === key)).toMatchObject({ liveness: "history_only", canResume: false });
});

test.each([true, false])("a selected history lookup merges with concurrent pagination without replacing fresher rows (included: %s)", async included => {
  const { app, relay, key } = await selectOffPageHistory();
  const more = app.state().loadMoreSlots(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
  relay.reply(relay.requests[3], { items: included ? [stopped(11), { ...stopped(42), state: "unknown" }] : [stopped(11)], next_cursor: "page3" });
  await more;
  relay.reply(relay.requests[2], { items: [stopped(42)] });
  await vi.waitFor(() => expect(app.state().sessions.find(row => row.key === key)?.liveness).toBe(included ? "unknown" : "stopped"));
  expect(app.state().sessions.find(row => row.key === key)?.canResume).toBe(!included);
  expect(app.state().deviceReads.get(a)?.slots.map(slot => slot.slot_id)).toEqual([uuid(10), uuid(11), uuid(42)]);
  expect(app.state().deviceReads.get(a)?.slotCursor).toBe("page3");
});

test("looks up live slots missing from the first page in bounded batches without consuming the history cursor", async () => {
  const relay = new LoopbackControl();
  const firstPage = Array.from({ length: 32 }, (_, i) => liveSlot(i + 10));
  const missing = Array.from({ length: 33 }, (_, i) => liveSlot(i + 42));
  const later = missing.at(-1)!;
  const current = cached(later);
  const older = cached(later, uuid(901));
  const app = await mount(relay, [discoverSlots([...firstPage, ...missing])], [current, older]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  const cursor = liveCursor(firstPage.at(-1)!);
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: firstPage, next_cursor: cursor });
  const batches = [missing.slice(0, 32), [later]];
  for (const [index, batch] of batches.entries()) {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(3 + index));
    const sent = relay.requests[2 + index];
    expect(sent.request).toMatchObject({ type: "list_slots", slot_ids: batch.map((slot) => slot.slot_id) });
    expect(sent.request).not.toHaveProperty("cursor");
    expect(app.state().deviceReads.get(a)?.slotsLoading).toBe(true);
    relay.reply(sent, { items: batch });
  }
  await vi.waitFor(() => {
    expect(app.state().deviceReads.get(a)).toMatchObject({ slotsLoading: false, controlReady: true, slotCursor: cursor });
    expect(app.state().online).toHaveLength(65);
    expect(app.state().online.filter((row) => row.endpointId === later.slot_id)).toEqual([
      expect.objectContaining({ sessionId: later.session_id, history: current, liveness: "online", liveReady: true }),
    ]);
    expect(app.state().offline.map((row) => row.history)).toEqual([older]);
  });
  expect(relay.requests).toHaveLength(4);
  const more = app.state().loadMoreSlots(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
  expect(relay.requests[4].request).toMatchObject({ type: "list_slots", cursor });
  expect(relay.requests[4].request).not.toHaveProperty("slot_ids");
  relay.reply(relay.requests[4], { items: [stopped(75)] });
  await more;
  await vi.waitFor(() => expect(app.state().offline.map((row) => row.slotId ?? row.endpointId)).toEqual([older.endpointId, uuid(75)]));
});

test("ignores lookup rows for unrequested slots, inactive slots and mismatched runtimes", async () => {
  const relay = new LoopbackControl();
  const known = liveSlot(50);
  const mismatched = liveSlot(51);
  const inactive = liveSlot(52);
  const app = await mount(relay, [discoverSlots([known, mismatched, inactive])]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: [known] });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  expect(relay.requests[2].request).toMatchObject({ type: "list_slots", slot_ids: [mismatched.slot_id, inactive.slot_id] });
  relay.reply(relay.requests[2], { items: [{ ...known, session_id: uuid(900) }, { ...mismatched, runtime_instance_id: second }, stopped(52)] });
  await vi.waitFor(() => {
    expect(app.state().deviceReads.get(a)?.slots.map((slot) => slot.session_id)).toEqual([known.session_id]);
    expect(app.state().online.find((row) => row.endpointId === inactive.slot_id)).toMatchObject({ liveness: "unverified", liveReady: false });
    expect(app.state().offline).toEqual([]);
  });
  expect(relay.requests).toHaveLength(3);
});

test("retains verified first-page controls and the history cursor if lookup fails", async () => {
  const relay = new LoopbackControl();
  const known = liveSlot(80);
  const missing = liveSlot(81);
  const resumable = stopped(82);
  const local = cached(missing);
  const app = await mount(relay, [discoverSlots([known, missing])], [local]);
  const cursor = `0:${resumable.slot_id}`;
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: [known, resumable], next_cursor: cursor });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  relay.reply(relay.requests[2], "failure");
  await vi.waitFor(() => {
    expect(app.state().deviceReads.get(a)).toMatchObject({ slotsLoading: false, slotCursor: cursor, slotError: null, controlReady: true });
    expect(app.state().online.find((row) => row.endpointId === known.slot_id)).toMatchObject({ sessionId: known.session_id, liveReady: true });
    expect(app.state().online.find((row) => row.endpointId === missing.slot_id)).toMatchObject({ liveness: "unverified", liveReady: false });
    expect(app.state().offline.find((row) => row.sessionId === missing.session_id)).toMatchObject({ history: local, canResume: false });
    expect(app.state().offline.find((row) => row.sessionId === resumable.session_id)?.canResume).toBe(true);
  });
  expect(relay.requests).toHaveLength(3);
});

test("rechecks discovered slots after a manual cursor expires and the reader reloads the first page", async () => {
  const relay = new LoopbackControl();
  const known = liveSlot(65);
  const app = await mount(relay, [discoverSlots([known])]);
  const oldCursor = liveCursor(known);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: [known], next_cursor: oldCursor });
  await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.slotsLoading).toBe(false));
  const more = app.state().loadMoreSlots(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  expect(relay.requests[2].request).toMatchObject({ type: "list_slots", cursor: oldCursor });
  relay.reply(relay.requests[2], "invalid_cursor");
  await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
  expect(relay.requests[3].request).not.toHaveProperty("cursor");
  expect(relay.requests[3].request).not.toHaveProperty("slot_ids");
  const newCursor = `0:${uuid(66)}`;
  relay.reply(relay.requests[3], { items: [stopped(66)], next_cursor: newCursor });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
  expect(relay.requests[4].request).toMatchObject({ type: "list_slots", slot_ids: [known.slot_id] });
  relay.reply(relay.requests[4], { items: [known] });
  await more;
  await vi.waitFor(() => {
    expect(app.state().deviceReads.get(a)).toMatchObject({ slotsLoading: false, slotCursor: newCursor, slotError: null });
    expect(app.state().online.map((row) => row.sessionId)).toEqual([known.session_id]);
    expect(app.state().offline.map((row) => row.slotId)).toEqual([uuid(66)]);
  });
});

test("keeps one follow-up refresh and honors continuation during an in-flight first page", async () => {
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first)]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  const firstRefresh = app.state().refresh(a);
  const nextRefresh = app.state().refresh(a);
  const more = app.state().loadMoreSlots(a);
  const duplicateMore = app.state().loadMoreSlots(a);
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: [stopped(70)] });

  await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
  for (const sent of relay.requests.slice(2)) relay.reply(sent, { items: [stopped(71)], next_cursor: uuid(71) });
  await Promise.all([firstRefresh, nextRefresh]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
  expect(relay.requests[4].request).toMatchObject({ type: "list_slots", cursor: uuid(71) });
  relay.reply(relay.requests[4], { items: [stopped(72)] });
  await Promise.all([more, duplicateMore]);
  await vi.waitFor(() => {
    expect(app.state().deviceReads.get(a)?.loading).toBe(false);
    expect(app.state().offline.map((row) => row.slotId)).toEqual([uuid(71), uuid(72)]);
  });
});

test("discovery refresh retains paged sessions and known creation order through Worker reclamation", async () => {
  const relay = new LoopbackControl();
  const running = liveSlot(50);
  const newer = { ...stopped(40), created_at: running.created_at + 1 };
  const app = await mount(relay, [discoverSlots([running])]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: [newer], next_cursor: "page2" });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  expect(relay.requests[2].request).toMatchObject({ type: "list_slots", slot_ids: [running.slot_id] });
  relay.reply(relay.requests[2], { items: [running] });
  await vi.waitFor(() => expect(app.state().online[0]?.liveReady).toBe(true));
  const more = app.state().loadMoreSlots(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
  relay.reply(relay.requests[3], { items: [running] });
  await more;
  const keys = app.state().sessions.map(row => row.key);
  await app.update([discovery(a, first)]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(6));
  for (const sent of relay.requests.slice(4)) relay.reply(sent, { items: [newer], next_cursor: "fresh2" });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(7));
  expect(relay.requests[6].request).toMatchObject({ type: "list_slots", cursor: "fresh2" });
  relay.reply(relay.requests[6], { items: [stopped(50)], next_cursor: "fresh3" });
  await vi.waitFor(() => {
    expect(app.state().online).toEqual([]);
    expect(app.state().offline[1]).toMatchObject({ slotId: running.slot_id, liveness: "stopped", canResume: true, liveReady: false, createdAt: running.created_at });
    expect(app.state().sessions.map(row => row.key)).toEqual(keys);
    expect(app.state().deviceReads.get(a)?.slotCursor).toBe("fresh3");
  });

  const replacement = app.state().refresh(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(9));
  for (const sent of relay.requests.slice(7)) relay.reply(sent, { items: [newer, { ...stopped(50), session_id: uuid(900) }] });
  await replacement;
  await vi.waitFor(() => expect(app.state().offline.map(row => [row.sessionId, row.createdAt])).toEqual([[newer.session_id, newer.created_at], [uuid(900), undefined]]));
});

test("retains Host creation times on disconnected history without copying them to another session or computer", async () => {
  const relay = new LoopbackControl();
  const newer = liveSlot(20);
  const older = liveSlot(21);
  const db = getPwaDatabase();
  await Promise.all([db.devices.clear(), db.events.clear(), db.sessions.clear()]);
  for (const deviceId of [a, b]) await db.devices.put({ id: makePwaDeviceId(deviceId), deviceId, relayUrl: "ws://127.0.0.1", pairedAt: "2026-01-01" });
  const saved = [cached(newer), cached(older), cached(newer, uuid(901)), { ...cached(newer), deviceId: b }];
  for (const [index, record] of saved.entries()) {
    await mergeTimelineEvents(record, [{ kind: "run_end", event_id: `end-${index}`, event_seq: 1, session_id: record.sessionId,
      leaf_id: null, timestamp: index + 1, group_id: "group", status: "complete" }]);
  }
  const app = await mount(relay, [discoverSlots([newer, older])], await listTimelineSessions(), true);
  try {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
    for (const sent of relay.requests.slice()) relay.reply(sent, { items: [older, newer] });
    // 首次返回顺序倒退，须用干净首页校准后才能同步创建时间。
    await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
    expect(relay.requests[2].request).toMatchObject({ type: "list_slots" });
    expect(relay.requests[2].request).not.toHaveProperty("cursor");
    relay.reply(relay.requests[2], { items: [newer, older] });
    await vi.waitFor(() => expect(app.state().online.map(row => [row.sessionId, row.history?.createdAt, row.liveReady])).toEqual([
      [newer.session_id, newer.created_at, true], [older.session_id, older.created_at, true],
    ]));
    await app.update([]);
    expect(app.state().online).toEqual([]);
    expect(app.state().offline.map(row => [row.deviceId, row.sessionId, row.createdAt])).toEqual([
      [a, newer.session_id, newer.created_at], [a, older.session_id, older.created_at], [a, uuid(901), undefined], [b, newer.session_id, undefined],
    ]);
    expect(app.state().offline.every(row => row.liveness === "device_offline" && row.hasLocalHistory && !row.liveReady && !row.canResume)).toBe(true);
    expect(relay.requests).toHaveLength(3);
    await app.update([discoverSlots([newer, older])]);
    await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
    for (const sent of relay.requests.slice(3)) relay.reply(sent, { items: [{ ...older, pinned_at: 12 }, newer] });
    await vi.waitFor(() => expect(app.state().sessions[0].history?.pinnedAt).toBe(12));
    await app.update([]);
    expect(app.state().sessions.map(row => row.pinnedAt)).toEqual([12, undefined, undefined, undefined]);
    expect(app.state().sessions[0]).toMatchObject({ sessionId: older.session_id, liveness: "device_offline", canResume: false });
    await app.update([discovery(a, third)]);
    await vi.waitFor(() => expect(relay.requests).toHaveLength(7));
    for (const sent of relay.requests.slice(5)) relay.reply(sent, { items: [newer], next_cursor: "old" });
    await vi.waitFor(() => expect(app.state().sessions.find(row => row.sessionId === older.session_id)?.history).not.toHaveProperty("pinnedAt"));
    await app.update([]);
    expect(app.state().sessions.every(row => row.pinnedAt === undefined)).toBe(true);
  } finally {
    await app.unmount();
    await Promise.all([db.devices.clear(), db.events.clear(), db.sessions.clear()]);
  }
});

test.each(["slots", "projects", "lookup", "pin"] as const)("unauthorized %s closes the reader, drops discovery and blocks automatic retries", async source => {
  const relay = new LoopbackControl();
  const live = liveSlot(80);
  const local = cached(live);
  const device = discoverSlots([live]);
  const app = await mount(relay, [device], [local]);
  try {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
    for (const request of relay.requests.slice()) relay.reply(request, { items: [live], next_cursor: "next" });
    await vi.waitFor(() => expect(app.state().online[0]?.liveReady).toBe(true));
    const original = app.state().getControlClient(a)!;
    if (source === "slots") {
      const reading = app.state().loadMoreSlots(a);
      await vi.waitFor(() => expect(relay.requests[2]?.request).toMatchObject({ cursor: "next" }));
      // 旧续页被写入确认作废后，明确未授权仍然优先于已排队的刷新。
      const write = app.state().setSessionPin(app.state().online[0], true);
      relay.reply(relay.requests[3]);
      await write;
      relay.reply(relay.requests[2], "unauthorized");
      await reading;
      expect(relay.requests).toHaveLength(4);
    } else if (source === "projects") {
      const refreshing = app.state().refresh(a);
      await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
      const sent = relay.requests.slice(2);
      relay.reply(sent.find(s => s.request.type === "list_projects")!, "unauthorized");
      await refreshing;
      relay.reply(sent.find(s => s.request.type === "list_slots")!, { items: [live] });
    } else if (source === "lookup") {
      await app.update([discoverSlots([live, liveSlot(81)])]);
      await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
      for (const request of relay.requests.slice(2)) relay.reply(request, { items: [live] });
      await vi.waitFor(() => expect(relay.requests[4]?.request).toMatchObject({ slot_ids: [uuid(81)] }));
      relay.reply(relay.requests[4], "unauthorized");
    } else {
      const denied = expect(app.state().setSessionPin(app.state().online[0], true)).rejects.toMatchObject({ code: "unauthorized" });
      relay.reply(relay.requests[2], "unauthorized");
      await denied;
      expect(relay.requests).toHaveLength(3);
    }
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)).toMatchObject({
      slotError: "unauthorized", projectError: "unauthorized", controlReady: false, slotsLoaded: false, slots: [], projects: [],
      slotCursor: undefined, slotAppendError: null, slotBoundary: undefined, pinNotice: undefined,
    }));
    expect(app.state().deviceReads.get(a)?.slotPages.size).toBe(0);
    expect(app.state().getControlClient(a)).toBeNull();
    await expect(original.listSlots()).rejects.toMatchObject({ code: "closed" });
    expect(app.state().sessions).toHaveLength(1);
    expect(app.state().sessions[0]).toMatchObject({ history: local, liveness: "device_offline", liveReady: false, canResume: false });
    const count = relay.requests.length;
    relay.pinsChanged(relay.requests[0]);
    await app.update([discoverSlots([live, liveSlot(82)])]);
    await Promise.all([app.state().refresh(), app.state().retrySlots(a), app.state().loadMoreSlots(a), app.state().loadMoreProjects(a)]);
    expect(relay.requests).toHaveLength(count);
  } finally { await app.unmount(); }
});

test("manual reauthorization is atomic and a partial result or ordinary read error cannot lift the gate", async () => {
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first)]);
  const item = stopped(22);
  try {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
    relay.reply(relay.requests.find(s => s.request.type === "list_slots")!, "unauthorized");
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.slotError).toBe("unauthorized"));
    for (const failed of ["slots", "projects", null]) {
      const count = relay.requests.length;
      const attempt = Promise.all([app.state().manualRefresh(), app.state().manualRefresh()]);
      await vi.waitFor(() => expect(relay.requests).toHaveLength(count + 2));
      const requests = relay.requests.slice(count);
      const slots = requests.find(s => s.request.type === "list_slots")!;
      const projects = requests.find(s => s.request.type === "list_projects")!;
      relay.reply(slots, failed === "slots" ? "failure" : { items: [item] });
      await app.update([discovery(a, first)]);
      expect(app.state().getControlClient(a)).toBeNull();
      expect(app.state().sessions).toEqual([]);
      await app.state().refresh();
      expect(relay.requests).toHaveLength(count + 2);
      relay.reply(projects, failed === "projects" ? "project_failure" : undefined);
      await attempt;
      if (!failed) break;
      expect(app.state().getControlClient(a)).toBeNull();
      expect(app.state().deviceReads.get(a)).toMatchObject({ slotError: "unauthorized", projectError: "unauthorized", controlReady: false });
    }
    await vi.waitFor(() => expect(app.state().sessions[0]).toMatchObject({ slot: item, canResume: true }));
    expect(app.state().getControlClient(a)?.channelId).toBe(relay.requests.at(-1)?.request.channel_id);
  } finally { await app.unmount(); }
});

test("re-pairing the same id retires the reader, cursor, notification and remembered creation times", async () => {
  const relay = new LoopbackControl();
  const device = discovery(a, first);
  const app = await mount(relay, [device]);
  try {
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
    for (const request of relay.requests.slice()) relay.reply(request, { items: [{ ...stopped(20), created_at: 0 }], next_cursor: "old" });
    await vi.waitFor(() => expect(app.state().sessions[0]?.createdAt).toBe(0));
    const prior = app.state().deviceReads.get(a)!;
    relay.pinsChanged(relay.requests[0]);
    await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
    await app.update([device], undefined, "new-pair");
    await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
    expect(app.state().deviceReads.get(a)?.readerId).not.toBe(prior.readerId);
    expect(app.state().deviceReads.get(a)).toMatchObject({ slots: [], pinNotice: undefined, slotsLoaded: false, slotCursor: undefined });
    expect(app.state().getControlClient(a)?.channelId).not.toBe(relay.requests[0].request.channel_id);
    relay.reply(relay.requests[2], { items: [stopped(21)], next_cursor: "stale" });
    for (const request of relay.requests.slice(3)) relay.reply(request, { items: [stopped(20)] });
    await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.controlReady).toBe(true));
    expect(app.state().sessions.map(row => [row.slotId, row.createdAt])).toEqual([[uuid(20), undefined]]);
    expect(relay.requests).toHaveLength(5);
  } finally { await app.unmount(); }
});

test("drops late lookup replies from a replaced control generation", async () => {
  const relay = new LoopbackControl();
  const known = liveSlot(61);
  const app = await mount(relay, [discoverSlots([known])]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: [] });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  expect(relay.requests[2].request).toMatchObject({ type: "list_slots", slot_ids: [known.slot_id] });
  await app.update([discovery(a, third)]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
  for (const sent of relay.requests.slice(3)) relay.reply(sent, { items: [stopped(62)] });
  relay.reply(relay.requests[2], { items: [known] });
  await vi.waitFor(() => {
    expect(app.state().deviceReads.get(a)?.controlRuntimeId).toBe(third);
    expect(app.state().online).toEqual([]);
    expect(app.state().offline.map((row) => row.sessionId)).toEqual([uuid(162)]);
  });
});
