import { useLayoutEffect } from "react";
import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { CONTROL_VERSION, decodeControlRequest, encodeControlEvent, encodeControlResponse, type SlotSummary, type ControlResponse } from "@pi-air/protocol/control";
import type { OwnerRoute, RouteToOwner } from "@pi-air/protocol/outer";
import type { TimelineSessionSummary } from "./timeline-store";
import { useUnifiedSessions } from "./use-unified-sessions";
import { useSessionWindow } from "./use-session-window";
import { coldLaunchNavigation } from "./cold-launch";
import { useOfflineHistorySlots } from "./use-history-cache";
import { getPwaDatabase } from "./db";
import { workspaceSessionKey } from "./active-selection-keys";

const id = (n: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(n)));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const a = id(1), b = id(2);
const project = uuid(10000);
const rows = (count: number, start: number) => Array.from({ length: count }, (_, i): SlotSummary => ({
  slot_id: uuid(start - i), session_id: uuid(20000 + start - i), project_id: project, state: "stopped", created_at: start - i,
}));
const history = (row: SlotSummary): TimelineSessionSummary => ({ id: row.session_id, deviceId: a, endpointId: row.slot_id,
  sessionId: row.session_id, leafId: null, eventCount: 1, preview: "", startedAt: 1, updatedAt: 1, createdAt: row.created_at });

class Hosts {
  readonly state = "open";
  readonly ownerId = id(3);
  readonly normal: [string, number][] = [];
  readonly lookups: string[][] = [];
  readonly paused = new Map<string, () => void>();
  readonly routes = new Map<string, OwnerRoute>();
  readonly listeners = new Set<(route: RouteToOwner) => void>();
  slow?: string;
  failure?: number;
  constructor(readonly data: Map<string, SlotSummary[]>) {}
  on(event: "route", cb: (route: RouteToOwner) => void): () => void;
  on(event: "state", cb: (state: string) => void): () => void;
  on(event: string, cb: ((route: RouteToOwner) => void) | ((state: string) => void)) {
    if (event !== "route") return () => {};
    const listener = cb as (route: RouteToOwner) => void;
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  emit(route: OwnerRoute, ct: RouteToOwner["ct"]) {
    for (const cb of this.listeners) cb({ ...route, ct, delivery_id: crypto.randomUUID(), target_owner_id: this.ownerId });
  }
  notice(device: string) {
    this.emit(this.routes.get(device)!, encodeControlEvent({ type: "session_pins_changed", control_version: CONTROL_VERSION }));
  }
  sendRoute(route: OwnerRoute) {
    const request = decodeControlRequest(route.ct);
    const device = route.device_id;
    const head = { control_version: CONTROL_VERSION, in_reply_to: request.request_id, target_channel_id: request.channel_id };
    let reply: ControlResponse;
    if (request.type === "list_projects") reply = { ...head, type: "list_projects_result", status: "ok", result: { items: [{ project_id: project, name: "Project" }] } };
    else if (request.type === "list_slots") {
      const data = this.data.get(device)!;
      this.routes.set(device, route);
      const page = request.cursor ? Number(request.cursor.slice(1)) : 1;
      if (request.slot_ids) this.lookups.push(request.slot_ids);
      else this.normal.push([device, page]);
      reply = !request.slot_ids && this.failure === page ? { ...head, type: "list_slots_result", status: "error", error: { code: "capacity" } }
        : { ...head, type: "list_slots_result", status: "ok", result: {
          items: request.slot_ids ? data.filter(x => request.slot_ids?.includes(x.slot_id)) : data.slice((page - 1) * 32, page * 32),
          ...(!request.slot_ids && page * 32 < data.length && { next_cursor: `p${page + 1}` }),
        } };
    } else throw new Error("unexpected write");
    const send = () => this.emit(route, encodeControlResponse(reply));
    if (this.slow === device && request.type === "list_slots") this.paused.set(device, send);
    else queueMicrotask(send);
    return true;
  }
}

type Config = { relay: Hosts; online?: string[]; filter?: string; pending?: string[]; unavailable?: boolean; histories?: TimelineSessionSummary[];
  selectedKey?: string; pairedAt?: string; localReady?: boolean; localFailed?: boolean; discovered?: SlotSummary };
async function mount(relay: Hosts, initial: Partial<Config> = {}) {
  let result!: ReturnType<typeof useSessionWindow> & { business: ReturnType<typeof useUnifiedSessions> };
  const commits: number[] = [];
  const localRetry = vi.fn(), retryDiscovery = vi.fn();
  function Harness({ config }: { config: Config }) {
    const { relay, online = [...relay.data.keys()], filter, pending, unavailable, histories = [], selectedKey, pairedAt } = config;
    const devices = [...relay.data.keys()].map(deviceId => ({ deviceId, pairedAt }));
    const slot = config.discovered;
    const onlineDevices = new Map(online.map(deviceId => [deviceId, { deviceId, controlRuntimeId: uuid(9), endpoints: slot ? [
      { endpoint_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id!, metadata: { name: "New endpoint" } },
    ] : [] }]));
    const business = useUnifiedSessions({ devices, relay: unavailable ? null : relay, onlineDevices, histories, selectedKey });
    const view = useSessionWindow({ owner: relay.ownerId, devices, unified: business, online: onlineDevices, filter: filter ?? null,
      pending: pending ?? [], unavailable: !!unavailable, retryDiscovery, localReady: config.localReady ?? true,
      localFailed: !!config.localFailed, retryLocal: localRetry, localPins: new Set() });
    useLayoutEffect(() => { result = { ...view, business }; commits.push(view.rows.length); });
    const { setVisible } = view.paging;
    useLayoutEffect(() => setVisible(true), [setVisible]);
    return null;
  }
  const element = (options: Partial<Config>) => <Harness config={{ relay, ...options }} />;
  const screen = await render(element(initial));
  const size = (n: number) => vi.waitFor(() => expect(result.rows).toHaveLength(n), { interval: 10, timeout: 3000 });
  const load = async (n: number) => { result.paging.load(); result.paging.load(); await size(n); };
  return { state: () => result, commits, localRetry, retryDiscovery, size, load, update: (options: Partial<Config>) => screen.rerender(element(options)) };
}

test("one retry covers unknown discovery, failed slot reads and local storage together", async () => {
  const relay = new Hosts(new Map([[a, rows(1, 100)], [b, []]]));
  relay.failure = 1;
  const app = await mount(relay, { online: [a], pending: [b], localFailed: true });
  await vi.waitFor(() => expect(app.state().business.deviceReads.get(a)?.slotError).toBe("capacity"));
  relay.failure = undefined;
  app.state().paging.retry();
  expect(app.retryDiscovery).toHaveBeenCalledTimes(1);
  expect(app.localRetry).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(relay.normal).toEqual([[a, 1], [a, 1]]));
  await app.size(0);
  await app.update({ online: [a] });
  await app.size(1);
});

test("opening offline history fills the short title without admitting cached reordering or permissions", async () => {
  const relay = new Hosts(new Map([[a, []]]));
  const histories = rows(2, 200).map(history);
  const app = await mount(relay, { unavailable: true, histories });
  await app.size(2);
  const keys = app.state().rows.map(row => row.key);
  const firstUserPreview = "Recovered preview";
  await app.update({ unavailable: true, histories: [histories[0], { ...histories[1], firstUserPreview, pinnedAt: 100 }] });
  expect(app.state().rows.map(row => row.key)).toEqual(keys);
  expect(app.state().rows[1]).toMatchObject({ title: firstUserPreview, pinnedAt: undefined, canResume: false, liveReady: false });
  expect(relay.normal).toHaveLength(0);
});

test("an interrupted online append cannot automatically expand a frozen offline prefix", async () => {
  const list = rows(40, 100);
  const relay = new Hosts(new Map([[a, list]]));
  const app = await mount(relay);
  await app.size(32);
  relay.slow = a;
  app.state().paging.load();
  await vi.waitFor(() => expect(relay.paused.has(a)).toBe(true));
  await app.update({ unavailable: true, histories: list.map(history) });
  expect(app.state().paging.manualOnly).toBe(true);
  await app.size(32);
  await app.load(40);
});

test("an unverified discovery outside the window cannot replace a first-send placeholder", async () => {
  const relay = new Hosts(new Map([[a, rows(32, 100)]]));
  const discovered = { ...rows(1, 20)[0], runtime_instance_id: uuid(900), state: "running" as const };
  const app = await mount(relay, { discovered });
  await app.size(32);
  expect(app.state().business.sessions).toHaveLength(33);
  const launch = () => coldLaunchNavigation(app.state().rows, a, { key: "hot", createdAt: 10, projectId: project, projectName: "Demo",
    deviceName: "Office", configuration: { expectedModel: null, overrides: {} }, thinking: null, phase: "launching" }, discovered);
  expect(launch().selectedKey).toBe("launch:hot");
  expect(launch().sessions).toHaveLength(33);
  await app.load(33);
  expect(launch().selectedKey).toBe(workspaceSessionKey(a, discovered.slot_id));
  expect(launch().sessions).toHaveLength(33);
});

test("a failed local slot subscription is not a successful empty result and can be resubscribed", async () => {
  const db = getPwaDatabase();
  const read = vi.spyOn(db.slots, "toArray").mockRejectedValueOnce(new Error("read unavailable"));
  const refresh = vi.fn(async () => {});
  let current!: ReturnType<typeof useOfflineHistorySlots>;
  function Local() {
    const state = useOfflineHistorySlots(true, refresh, "scope");
    useLayoutEffect(() => { current = state; });
    return null;
  }
  const screen = await render(<Local />);
  try {
    await vi.waitFor(() => expect(current).toMatchObject({ failed: true, ready: false }));
    current.retry();
    await vi.waitFor(() => expect(current).toMatchObject({ failed: false, ready: true }));
    expect(read).toHaveBeenCalledTimes(2);
    expect(refresh).not.toHaveBeenCalled();
  } finally { read.mockRestore(); await screen.unmount(); }
});

test("staggered dual Hosts, global 32 + 32, only fetch the newer source and reuse per-filter evidence", async () => {
  const relay = new Hosts(new Map([[a, rows(64, 300)], [b, rows(65, 100)]]));
  relay.slow = a;
  const app = await mount(relay);
  await vi.waitFor(() => expect(app.state().business.sessions.length).toBe(32));
  expect(app.state().rows).toEqual([]);
  relay.slow = undefined;
  relay.paused.get(a)!();
  await app.size(32);
  expect(app.state().business.sessions.length).toBe(64);
  const prefix = app.state().rows.map(row => row.key);
  await app.load(64);
  expect(app.state().rows.slice(0, 32).map(row => row.key)).toEqual(prefix);
  expect(app.state().rows.every(row => row.deviceId === a)).toBe(true);
  expect(relay.normal).toEqual([[a, 1], [b, 1], [a, 2]]);
  await app.update({ filter: b });
  await app.size(32);
  expect(app.state().rows.every(row => row.deviceId === b)).toBe(true);
  await app.update({});
  await app.size(64);
  await app.load(96);
  expect(relay.normal).toHaveLength(3);
});

test("a missing time at 32 cannot hide a newer 33rd row, even if all normal pages duplicate local history", async () => {
  const list = rows(33, 300);
  const histories = list.map(history);
  delete list[31].created_at;
  const relay = new Hosts(new Map([[a, list], [b, rows(32, 100)]]));
  const app = await mount(relay, { histories });
  await app.size(32);
  expect(relay.normal).toEqual([[a, 1], [b, 1], [a, 2]]);
  expect(app.state().rows.at(-1)?.createdAt).toBe(269);
  await app.load(64);
  expect(new Set(app.state().rows.map(row => row.key)).size).toBe(64);
  const noTime = await mount(new Hosts(relay.data));
  await noTime.size(32);
  expect(noTime.state().rows.at(-1)?.createdAt).toBe(268);
});

test("321 rows: page 4 retry resumes at 4, reconnect rebuilds exactly 10 pages with no smaller publication", async () => {
  const data = new Map([[a, rows(321, 400)]]);
  const relay = new Hosts(data);
  const app = await mount(relay);
  await app.size(32);
  for (let n = 64; n <= 320; n += 32) await app.load(n);
  expect(relay.normal).toHaveLength(10);
  relay.failure = 4;
  await app.state().business.refresh();
  await vi.waitFor(() => expect(app.state().paging.failed).toBe(true));
  expect(app.state().rows).toHaveLength(320);
  expect(app.state().business.sessions).toHaveLength(96);
  expect(app.state().business.deviceReads.get(a)).toMatchObject({ controlReady: true, slotError: null, slotAppendError: "capacity" });
  relay.failure = undefined;
  app.state().paging.retry();
  await vi.waitFor(() => expect(app.state().business.sessions.length).toBe(320), { timeout: 4000 });
  expect(relay.normal.slice(14).map(([, page]) => page)).toEqual([4, 5, 6, 7, 8, 9, 10]);
  const before = app.commits.length;
  await app.update({ unavailable: true });
  const next = new Hosts(data);
  const start = performance.now();
  await app.update({ relay: next, pending: [a] });
  await vi.waitFor(() => expect(app.state().business.deviceReads.get(a)?.controlReady).toBe(true), { interval: 5 });
  const first = performance.now() - start;
  await app.update({ relay: next });
  await vi.waitFor(() => expect(app.state().settled).toBe(true), { interval: 5, timeout: 4000 });
  console.info(`W40 321: first ${first.toFixed(1)}ms; 320 ${(performance.now() - start).toFixed(1)}ms; reads ${next.normal.length}; lookups ${next.lookups.length}`);
  expect(next.normal).toHaveLength(10);
  expect(next.lookups).toHaveLength(0);
  expect(new Set(app.commits.slice(before))).toEqual(new Set([320]));
}, 15000);

test("unknown blocks publication, offline contributes local only, total outage freezes prefix and only extends behind the last key", async () => {
  const list = rows(40, 200);
  const relay = new Hosts(new Map([[a, list], [b, rows(20, 400)]]));
  const app = await mount(relay, { online: [a], pending: [b] });
  await vi.waitFor(() => expect(app.state().business.sessions).toHaveLength(32));
  expect(app.state().rows).toHaveLength(0);
  await app.update({ online: [a] });
  await app.size(32);
  const keys = app.state().rows.map(row => row.key);
  await app.update({ unavailable: true, histories: [...rows(1, 500), ...list].map(history) });
  expect(app.state().rows.map(row => row.key)).toEqual(keys);
  await app.load(40);
  expect(app.state().rows.map(row => row.createdAt)).toEqual(list.map(row => row.created_at));
  expect(app.state().rows.some(row => row.canResume || row.slot)).toBe(false);
  expect(relay.normal).toEqual([[a, 1]]);
  await app.update({});
  await app.size(60);
  expect(app.state().rows[0].deviceId).toBe(b);
  await app.update({ pairedAt: "new", pending: [a, b], online: [] });
  expect(app.state().rows).toHaveLength(0);
});

test("selected supplement is not a page; local failure retries only local data; pin notification crosses the K=64 cut once", async () => {
  const list = rows(90, 200);
  const old = list.at(-1)!;
  const selectedKey = workspaceSessionKey(a, old.slot_id, old.session_id);
  const relay = new Hosts(new Map([[a, list]]));
  const app = await mount(relay, { selectedKey, localReady: false, localFailed: true });
  await vi.waitFor(() => expect(app.state().business.sessions.length).toBe(33));
  expect(app.state().rows.length).toBe(0);
  app.state().paging.retry();
  expect(app.localRetry).toHaveBeenCalledOnce();
  await app.update({ selectedKey });
  await app.size(32);
  expect(relay.normal).toHaveLength(1);
  expect(app.state().rows.some(row => row.key === selectedKey)).toBe(false);
  await app.load(64);
  relay.data.set(a, [{ ...old, pinned_at: 30 }, ...list.slice(0, -1)]);
  relay.notice(a);
  await vi.waitFor(() => expect(app.state().rows[0].key).toBe(selectedKey));
  expect(app.state().pinMotion?.keys.has(selectedKey)).toBe(true);
  const token = app.state().pinMotion?.token;
  expect(relay.normal).toHaveLength(4);
  await app.state().business.refresh();
  await vi.waitFor(() => expect(app.state().settled).toBe(true));
  expect(app.state().pinMotion?.token).toBe(token);
});
