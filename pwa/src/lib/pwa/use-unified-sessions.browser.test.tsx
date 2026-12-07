import { useLayoutEffect } from "react";
import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { decodeControlRequest, encodeControlResponse, type ControlRequest, type ControlResponse, type SlotSummary } from "@pi-deck/protocol/control";
import type { OwnerRoute, RouteToOwner } from "@pi-deck/protocol/outer";
import type { DiscoveredDevice } from "../pi-deck/device-discovery";
import { useUnifiedSessions, type UnifiedSessions } from "./use-unified-sessions";

const identity = (n: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(n)));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const a = identity(1), b = identity(2), owner = identity(3);
const first = uuid(1), second = uuid(2), third = uuid(3), project = uuid(4);
const devices = [{ deviceId: a }, { deviceId: b }];
const histories = [] as const;
const stopped = (n: number): SlotSummary => ({ slot_id: uuid(n), session_id: uuid(n + 100), project_id: project, state: "stopped" });
const discovery = (id: string, runtime: string): DiscoveredDevice => ({ deviceId: id, controlRuntimeId: runtime, endpoints: [] });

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
  reply(sent: LoopbackControl["requests"][number], result: { items: SlotSummary[]; next_cursor?: string } | "failure" = { items: [] }) {
    const { route, request } = sent;
    const head = { control_version: 1 as const, in_reply_to: request.request_id, target_channel_id: request.channel_id };
    let response: ControlResponse;
    if (request.type === "list_projects") response = { ...head, type: "list_projects_result", status: "ok", result: { items: [{ project_id: project, name: "Project" }] } };
    else if (request.type === "list_slots") response = result === "failure"
      ? { ...head, type: "list_slots_result", status: "error", error: { code: "capacity" } }
      : { ...head, type: "list_slots_result", status: "ok", result };
    else throw new Error("Unexpected mutation");
    for (const callback of this.routes) callback({ ...route, target_owner_id: owner, delivery_id: crypto.randomUUID(), ct: encodeControlResponse(response) });
  }
}

async function mount(relay: LoopbackControl, deviceList: readonly DiscoveredDevice[]) {
  let state!: UnifiedSessions;
  function Harness({ discovered }: { discovered: ReadonlyMap<string, DiscoveredDevice> }) {
    const result = useUnifiedSessions({ relay, devices, onlineDevices: discovered, histories });
    useLayoutEffect(() => { state = result; }, [result]);
    return null;
  }
  const element = (list: readonly DiscoveredDevice[]) => <Harness discovered={new Map(list.map((device) => [device.deviceId, device]))} />;
  const screen = await render(element(deviceList));
  return { state: () => state, update: (list: readonly DiscoveredDevice[]) => screen.rerender(element(list)) };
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
  const running: SlotSummary = { ...stopped(50), state: "running", runtime_instance_id: second };
  const device = { ...discovery(a, first), endpoints: [{ endpoint_id: running.slot_id, runtime_instance_id: second, metadata: { name: "Session" } }] };
  const app = await mount(relay, [device]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  for (const sent of relay.requests) relay.reply(sent, { items: [stopped(40)], next_cursor: uuid(40) });
  await vi.waitFor(() => expect(app.state().deviceReads.get(a)?.controlReady).toBe(true));
  const more = app.state().loadMoreSlots(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(3));
  relay.reply(relay.requests[2], { items: [running] });
  await more;
  const pending = app.state().beginStop(a, app.state().getControlClient(a)!, running)!;
  expect(pending).not.toBeNull();
  const refresh = app.state().refresh(a);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(5));
  for (const sent of relay.requests.slice(3)) relay.reply(sent, { items: [stopped(40)] });
  await refresh;
  const read = app.state().refresh(a);
  await vi.waitFor(() => {
    expect(relay.requests).toHaveLength(7);
    expect(app.state().offline.find((row) => row.slotId === running.slot_id)).toMatchObject({ liveness: "stopped", stopPending: true, canResume: false });
  });
  pending(stopped(50));
  for (const sent of relay.requests.slice(5)) relay.reply(sent, { items: [running] });
  await read;
  await vi.waitFor(() => {
    expect(app.state().online).toEqual([]);
    expect(app.state().offline.find((row) => row.slotId === running.slot_id)).toMatchObject({ liveness: "stopped", canResume: true });
  });
});

test("drops late replies from a replaced control generation", async () => {
  const relay = new LoopbackControl();
  const app = await mount(relay, [discovery(a, first)]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  await app.update([discovery(a, third)]);
  await vi.waitFor(() => expect(relay.requests).toHaveLength(4));
  for (const sent of relay.requests.slice(2)) relay.reply(sent, { items: [stopped(62)] });
  for (const sent of relay.requests.slice(0, 2)) relay.reply(sent, { items: [stopped(61)] });
  await vi.waitFor(() => {
    expect(app.state().deviceReads.get(a)?.controlRuntimeId).toBe(third);
    expect(app.state().offline.map((row) => row.sessionId)).toEqual([uuid(162)]);
  });
});
