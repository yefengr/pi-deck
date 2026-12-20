import { useCallback, useLayoutEffect, useState } from "react";
import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { decodeControlRequest, encodeControlResponse, type ControlRequest, type ControlResponse, type SlotSummary } from "@pi-deck/protocol/control";
import type { OwnerRoute, RouteToOwner } from "@pi-deck/protocol/outer";
import type { DiscoveredDevice } from "../pi-deck/device-discovery";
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
const liveCursor = (slot: LiveSlot) => `0:${slot.created_at}:${slot.slot_id}`;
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
    this.requests.push({ route, request: decodeControlRequest(route.ct) });
    return true;
  }
  reply(sent: LoopbackControl["requests"][number], result: { items: SlotSummary[]; next_cursor?: string } | "failure" | "invalid_cursor" = { items: [] }) {
    const { route, request } = sent;
    const head = { control_version: 1 as const, in_reply_to: request.request_id, target_channel_id: request.channel_id };
    let response: ControlResponse;
    if (request.type === "list_projects") response = { ...head, type: "list_projects_result", status: "ok", result: { items: [{ project_id: project, name: "Project" }] } };
    else if (request.type === "list_slots") response = typeof result === "string"
      ? { ...head, type: "list_slots_result", status: "error", error: { code: result === "failure" ? "capacity" : result } }
      : { ...head, type: "list_slots_result", status: "ok", result };
    else throw new Error("Unexpected mutation");
    for (const callback of this.routes) callback({ ...route, target_owner_id: owner, delivery_id: crypto.randomUUID(), ct: encodeControlResponse(response) });
  }
}

async function mount(relay: LoopbackControl, deviceList: readonly DiscoveredDevice[], initialHistories: readonly TimelineSessionSummary[] = [], persistent = false) {
  let state!: UnifiedSessions;
  function Harness({ discovered }: { discovered: ReadonlyMap<string, DiscoveredDevice> }) {
    const [histories, setHistories] = useState(initialHistories);
    const refreshHistory = useCallback(async () => { setHistories(await listTimelineSessions()); }, []);
    const result = useUnifiedSessions({ relay, devices, onlineDevices: discovered, histories,
      onHistoryCreatedAtSaved: persistent ? refreshHistory : undefined });
    useLayoutEffect(() => { state = result; }, [result]);
    return null;
  }
  const element = (list: readonly DiscoveredDevice[]) => <Harness discovered={new Map(list.map((device) => [device.deviceId, device]))} />;
  const screen = await render(element(deviceList));
  return { state: () => state, update: (list: readonly DiscoveredDevice[]) => screen.rerender(element(list)), unmount: () => screen.unmount() };
}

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
      expect.objectContaining({ sessionId: later.session_id, history: current, liveness: "online", canStop: true }),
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
    expect(app.state().online.find((row) => row.endpointId === inactive.slot_id)).toMatchObject({ liveness: "unverified", canStop: false });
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
  const cursor = `1:0:${resumable.slot_id}`;
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: [known, resumable], next_cursor: cursor });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  relay.reply(relay.requests[2], "failure");
  await vi.waitFor(() => {
    expect(app.state().deviceReads.get(a)).toMatchObject({ slotsLoading: false, slotCursor: cursor, slotError: null, controlReady: true });
    expect(app.state().online.find((row) => row.endpointId === known.slot_id)).toMatchObject({ sessionId: known.session_id, canStop: true });
    expect(app.state().online.find((row) => row.endpointId === missing.slot_id)).toMatchObject({ liveness: "unverified", canStop: false });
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
  const newCursor = `1:0:${uuid(66)}`;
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

test("a paged optimistic stop is not removed by a first-page refresh or reversed by a pre-ack read", async () => {
  const relay = new LoopbackControl();
  const running: SlotSummary = { ...stopped(50), state: "running", runtime_instance_id: second, created_at: 100 };
  const device = { ...discovery(a, first), endpoints: [{ endpoint_id: running.slot_id, runtime_instance_id: second, metadata: { name: "Session" } }] };
  const app = await mount(relay, [device]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests.slice()) relay.reply(sent, { items: [stopped(40)], next_cursor: uuid(40) });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  expect(relay.requests[2].request).toMatchObject({ type: "list_slots", slot_ids: [running.slot_id] });
  relay.reply(relay.requests[2], { items: [] });
  await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.controlReady).toBe(true));
  const more = app.state().loadMoreSlots(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
  relay.reply(relay.requests[3], { items: [running] });
  await more;
  const pending = app.state().beginStop(a, app.state().getControlClient(a)!, running)!;
  expect(pending).not.toBeNull();
  const refresh = app.state().refresh(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(6));
  for (const sent of relay.requests.slice(4)) relay.reply(sent, { items: [stopped(40)] });
  await vi.waitFor(() => expect(relay.requests).toHaveLength(7));
  expect(relay.requests[6].request).toMatchObject({ type: "list_slots", slot_ids: [running.slot_id] });
  relay.reply(relay.requests[6], { items: [] });
  await refresh;
  const read = app.state().refresh(a);
  await vi.waitFor(() => {
    expect(relay.requests).toHaveLength(9);
    expect(app.state().offline.find((row) => row.slotId === running.slot_id)).toMatchObject({ liveness: "stopped", stopPending: true, canResume: false, createdAt: 100 });
  });
  pending(stopped(50));
  for (const sent of relay.requests.slice(7)) relay.reply(sent, { items: [running] });
  await read;
  await vi.waitFor(() => {
    expect(app.state().online).toEqual([]);
    expect(app.state().offline.find((row) => row.slotId === running.slot_id)).toMatchObject({ liveness: "stopped", canResume: true, createdAt: 100 });
  });
  const sameSession = app.state().refresh(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(11));
  for (const sent of relay.requests.slice(9)) relay.reply(sent, { items: [stopped(40), stopped(50)] });
  await sameSession;
  await vi.waitFor(() => expect(app.state().offline.map(row => [row.slotId, row.createdAt])).toEqual([[running.slot_id, 100], [uuid(40), undefined]]));

  const replacement = app.state().refresh(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(13));
  for (const sent of relay.requests.slice(11)) relay.reply(sent, { items: [stopped(40), { ...stopped(50), session_id: uuid(900) }] });
  await replacement;
  await vi.waitFor(() => expect(app.state().offline.map(row => [row.sessionId, row.createdAt])).toEqual([[uuid(140), undefined], [uuid(900), undefined]]));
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
    await vi.waitFor(() => expect(app.state().online.map(row => [row.sessionId, row.history?.createdAt, row.canStop])).toEqual([
      [newer.session_id, newer.created_at, true], [older.session_id, older.created_at, true],
    ]));
    await app.update([]);
    expect(app.state().online).toEqual([]);
    expect(app.state().offline.map(row => [row.deviceId, row.sessionId, row.createdAt])).toEqual([
      [a, newer.session_id, newer.created_at], [a, older.session_id, older.created_at], [a, uuid(901), undefined], [b, newer.session_id, undefined],
    ]);
    expect(app.state().offline.every(row => row.liveness === "device_offline" && row.hasLocalHistory && !row.canStop && !row.canResume)).toBe(true);
    expect(relay.requests).toHaveLength(2);
  } finally {
    await app.unmount();
    await Promise.all([db.devices.clear(), db.events.clear(), db.sessions.clear()]);
  }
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
