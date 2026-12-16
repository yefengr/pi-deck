import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MAX_CONTROL_PAGE_ITEMS, type HistoryCheckpoint, type SessionHistoryVerification, type SlotSummary } from "@pi-deck/protocol/control";
import { historyCacheProbes, type HistoryCacheClient, type HistoryCacheTarget } from "./history-cache-proof";

const uuid = (value: number) => `00000000-0000-4000-8000-${value.toString(16).padStart(12, "0")}`;
const checkpoint = (): HistoryCheckpoint => ({ event_seq: 5, event_id: "event-5" });
const target = (index = 1, deviceId = "device-a"): HistoryCacheTarget => ({
  id: `${deviceId}-${index}`, deviceId, endpointId: uuid(index), sessionId: uuid(index + 1_000),
});
const slot = (item: HistoryCacheTarget, state: SlotSummary["state"] = "stopped"): SlotSummary => ({
  slot_id: item.endpointId, session_id: item.sessionId, project_id: uuid(9_000), state,
});
const verification = (item: HistoryCacheTarget, overrides: Partial<SessionHistoryVerification> = {}): SessionHistoryVerification => ({
  slot_id: item.endpointId, session_id: item.sessionId, head_seq: 10,
  snapshot_id: "snapshot-test", valid_for_ms: 1_000, ...overrides,
});
function clientFor(items: SlotSummary[]) {
  return {
    listSlotsById: vi.fn<HistoryCacheClient["listSlotsById"]>(async ids => ({ items: items.filter(item => ids.includes(item.slot_id)) })),
    verifySessionHistory: vi.fn<HistoryCacheClient["verifySessionHistory"]>(async (slotId, sessionId) => ({
      slot_id: slotId, session_id: sessionId, snapshot_id: "snapshot-test", head_seq: 10, valid_for_ms: 1_000,
    })),
    readSessionHistory: vi.fn(() => { throw new Error("must not read history bodies"); }),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
let wall = 100_000;
let monotonic = 5_000;
beforeEach(() => {
  wall = 100_000;
  monotonic = 5_000;
  vi.spyOn(Date, "now").mockImplementation(() => wall);
  vi.spyOn(performance, "now").mockImplementation(() => monotonic);
});
afterEach(() => vi.restoreAllMocks());

test("keeps the same slot on two computers and their different sessions independent", async () => {
  const first = target();
  const second = { ...target(1, "device-b"), sessionId: uuid(2_001) };
  const clients = new Map([[first.deviceId, clientFor([slot(first)])], [second.deviceId, clientFor([slot(second)])]]);
  const probes = await historyCacheProbes([first, second], id => clients.get(id) ?? null);
  expect([...probes.keys()]).toEqual([first.id, second.id]);
  for (const item of [first, second]) {
    const current = await probes.get(item.id)!(checkpoint());
    expect(current?.()).toBe(true);
    expect(clients.get(item.deviceId)!.verifySessionHistory).toHaveBeenCalledWith(item.endpointId, item.sessionId, checkpoint(), undefined, undefined);
    expect(clients.get(item.deviceId)!.readSessionHistory).not.toHaveBeenCalled();
  }
});

test("deduplicates slot IDs and queries beyond the first page in at most 32-item chunks", async () => {
  const targets = Array.from({ length: MAX_CONTROL_PAGE_ITEMS * 2 + 1 }, (_, index) => target(index + 1));
  const obsolete = { ...targets[0], id: "old-session", sessionId: uuid(8_000) };
  const client = clientFor(targets.map(item => slot(item)));
  const probes = await historyCacheProbes([...targets, obsolete], () => client);
  expect(client.listSlotsById.mock.calls.map(([ids]) => ids.length)).toEqual([32, 32, 1]);
  expect(client.listSlotsById.mock.calls.flatMap(([ids]) => ids)).toEqual(targets.map(item => item.endpointId));
  expect(probes.size).toBe(targets.length);
  expect(probes.has(targets.at(-1)!.id)).toBe(true);
  expect(probes.has(obsolete.id)).toBe(false);
  expect(client.verifySessionHistory).not.toHaveBeenCalled();
  expect(client.readSessionHistory).not.toHaveBeenCalled();
});

test("admits only stopped, crashed and failed exact targets without runtime or recovery requirements", async () => {
  const states: SlotSummary["state"][] = ["stopped", "crashed", "failed", "unknown", "running", "starting", "ready", "stopping"];
  const targets = states.map((_, index) => target(index + 1));
  const runtime = target(20);
  const wrongSession = target(21);
  const missing = target(22);
  const client = clientFor([
    ...targets.map((item, index) => slot(item, states[index])),
    { ...slot(runtime), runtime_instance_id: uuid(7_000) },
    { ...slot(wrongSession), session_id: uuid(7_001) },
  ]);
  const probes = await historyCacheProbes([...targets, runtime, wrongSession, missing], () => client);
  expect([...probes.keys()]).toEqual(targets.slice(0, 3).map(item => item.id));
});

test("omits duplicate slot identities and duplicate candidate IDs without losing unrelated targets", async () => {
  const first = target(1);
  const second = target(2);
  const duplicateId = { ...target(3), id: second.id };
  const valid = target(4);
  const client = clientFor([slot(first), slot(first), slot(second), slot(duplicateId), slot(valid)]);
  const probes = await historyCacheProbes([first, second, duplicateId, valid], () => client);
  expect([...probes.keys()]).toEqual([valid.id]);
});

test("isolates offline computers and a failed chunk from other candidates", async () => {
  const targets = Array.from({ length: MAX_CONTROL_PAGE_ITEMS + 1 }, (_, index) => target(index + 1));
  const offline = target(1, "offline");
  const client = clientFor(targets.map(item => slot(item)));
  client.listSlotsById.mockRejectedValueOnce(new Error("denied"));
  const probes = await historyCacheProbes([offline, ...targets], id => id === offline.deviceId ? null : client);
  expect([...probes.keys()]).toEqual([targets.at(-1)!.id]);
  expect(client.listSlotsById).toHaveBeenCalledTimes(2);
});

test("does not use unsolicited slot rows as evidence for another chunk", async () => {
  const targets = Array.from({ length: MAX_CONTROL_PAGE_ITEMS + 1 }, (_, index) => target(index + 1));
  const client = clientFor([]);
  client.listSlotsById.mockResolvedValueOnce({ items: [slot(targets.at(-1)!)] });
  const probes = await historyCacheProbes(targets, () => client);
  expect(probes.size).toBe(0);
});

test("invalidates earlier chunks too when the control client changes during listing", async () => {
  const targets = Array.from({ length: MAX_CONTROL_PAGE_ITEMS + 1 }, (_, index) => target(index + 1));
  const client = clientFor(targets.map(item => slot(item)));
  const replacement = clientFor([]);
  let current: HistoryCacheClient | null = client;
  client.listSlotsById.mockImplementationOnce(async ids => ({ items: targets.filter(item => ids.includes(item.endpointId)).map(item => slot(item)) }));
  client.listSlotsById.mockImplementationOnce(async () => {
    current = replacement;
    return { items: [slot(targets.at(-1)!)] };
  });
  expect((await historyCacheProbes(targets, () => current)).size).toBe(0);
});

test("rechecks earlier computers before returning candidates", async () => {
  const first = target();
  const second = target(2, "device-b");
  const firstClient = clientFor([slot(first)]);
  const secondClient = clientFor([slot(second)]);
  let online = true;
  secondClient.listSlotsById.mockImplementationOnce(async () => {
    online = false;
    return { items: [slot(second)] };
  });
  const probes = await historyCacheProbes([first, second], id => id === first.deviceId ? online ? firstClient : null : secondClient);
  expect([...probes.keys()]).toEqual([second.id]);
});

test("performs no request for empty inputs or an unavailable client getter", async () => {
  const getter = vi.fn(() => { throw new Error("disconnected"); });
  expect((await historyCacheProbes([], getter)).size).toBe(0);
  expect(getter).not.toHaveBeenCalled();
  expect((await historyCacheProbes([target()], getter)).size).toBe(0);
});

test("verifies only on probe, passes cancellation, and returns a synchronous side-effect-free check", async () => {
  const item = target();
  const client = clientFor([slot(item)]);
  const probes = await historyCacheProbes([item], () => client);
  expect(client.verifySessionHistory).not.toHaveBeenCalled();
  const controller = new AbortController();
  const point = checkpoint();
  const current = await probes.get(item.id)!(point, controller.signal);
  expect(client.verifySessionHistory).toHaveBeenCalledExactlyOnceWith(item.endpointId, item.sessionId, point, undefined, controller.signal);
  expect(current?.()).toBe(true);
  expect(current?.()).toBe(true);
  expect(client.verifySessionHistory).toHaveBeenCalledTimes(1);
  expect(client.listSlotsById).toHaveBeenCalledTimes(1);
  expect(client.readSessionHistory).not.toHaveBeenCalled();
});

test.each([
  { event_seq: 0, event_id: "event-0" },
  { event_seq: -1, event_id: "event" },
  { event_seq: 0.5, event_id: "event" },
  { event_seq: NaN, event_id: "event" },
  { event_seq: 5, event_id: "" },
])("rejects a missing or invalid nonempty checkpoint %j without verification", async point => {
  const item = target();
  const client = clientFor([slot(item)]);
  const probes = await historyCacheProbes([item], () => client);
  expect(await probes.get(item.id)!(point)).toBeNull();
  expect(client.verifySessionHistory).not.toHaveBeenCalled();
});

test.each(["client", "abort"])("does not verify when %s is stale before probing", async change => {
  const item = target();
  const client = clientFor([slot(item)]);
  let active: HistoryCacheClient | null = client;
  const probes = await historyCacheProbes([item], () => active);
  const controller = new AbortController();
  if (change === "client") active = null;
  else controller.abort();
  expect(await probes.get(item.id)!(checkpoint(), controller.signal)).toBeNull();
  expect(client.verifySessionHistory).not.toHaveBeenCalled();
});

test.each(["client", "abort", "checkpoint", "slot"])("fails closed when %s changes during verification", async change => {
  const item = target();
  const row = slot(item);
  const client = clientFor([row]);
  let active: HistoryCacheClient | null = client;
  const probes = await historyCacheProbes([item], () => active);
  const pending = deferred<SessionHistoryVerification>();
  client.verifySessionHistory.mockReturnValueOnce(pending.promise);
  const controller = new AbortController();
  const point = checkpoint();
  const result = probes.get(item.id)!(point, controller.signal);
  if (change === "client") active = clientFor([slot(item)]);
  if (change === "abort") controller.abort();
  if (change === "checkpoint") point.event_id = "changed";
  if (change === "slot") row.session_id = uuid(7_000);
  pending.resolve(verification(item));
  expect(await result).toBeNull();
  expect(client.verifySessionHistory).toHaveBeenCalledTimes(1);
});

test.each(["client", "abort", "checkpoint", "slot-session", "slot-runtime", "slot-state"])("invalidates a returned proof when %s changes", async change => {
  const item = target();
  const row = slot(item);
  const client = clientFor([row]);
  let active: HistoryCacheClient | null = client;
  const probes = await historyCacheProbes([item], () => active);
  const controller = new AbortController();
  const point = checkpoint();
  const current = await probes.get(item.id)!(point, controller.signal);
  expect(current?.()).toBe(true);
  if (change === "client") active = null;
  if (change === "abort") controller.abort();
  if (change === "checkpoint") point.event_seq += 1;
  if (change === "slot-session") row.session_id = uuid(7_000);
  if (change === "slot-runtime") row.runtime_instance_id = uuid(7_001);
  if (change === "slot-state") row.state = "unknown";
  expect(current?.()).toBe(false);
  expect(client.verifySessionHistory).toHaveBeenCalledTimes(1);
});

test.each([
  { slot_id: uuid(99) }, { session_id: uuid(99) }, { head_seq: 4 },
  { head_seq: NaN }, { head_seq: 5.5 }, { valid_for_ms: 0 },
  { valid_for_ms: NaN }, { valid_for_ms: Infinity }, { snapshot_id: "" },
])("rejects a mismatched or expired verification receipt %j", async overrides => {
  const item = target();
  const client = clientFor([slot(item)]);
  client.verifySessionHistory.mockResolvedValueOnce(verification(item, overrides));
  const probes = await historyCacheProbes([item], () => client);
  expect(await probes.get(item.id)!(checkpoint())).toBeNull();
});

test.each(["wall", "monotonic", "sleep", "wall-rollback", "monotonic-rollback"])("expires with %s clock changes without a timer callback", async clock => {
  const item = target();
  const client = clientFor([slot(item)]);
  const probes = await historyCacheProbes([item], () => client);
  const current = await probes.get(item.id)!(checkpoint());
  wall += 999;
  monotonic += 999;
  expect(current?.()).toBe(true);
  if (clock === "wall") wall += 1;
  if (clock === "monotonic") monotonic += 1;
  if (clock === "sleep") wall += 60_000;
  if (clock === "wall-rollback") wall = 99_999;
  if (clock === "monotonic-rollback") monotonic = 4_999;
  expect(current?.()).toBe(false);
});

test("uses the client-adjusted remaining lifetime without deducting the round trip twice", async () => {
  const item = target();
  const client = clientFor([slot(item)]);
  client.verifySessionHistory.mockImplementationOnce(async () => {
    wall += 900;
    monotonic += 900;
    return verification(item, { valid_for_ms: 100 });
  });
  const probes = await historyCacheProbes([item], () => client);
  const current = await probes.get(item.id)!(checkpoint());
  expect(current?.()).toBe(true);
  wall += 100;
  monotonic += 100;
  expect(current?.()).toBe(false);
});

test("fails closed on verification rejection without retry or cross-round receipt caching", async () => {
  const item = target();
  const client = clientFor([slot(item)]);
  client.verifySessionHistory.mockRejectedValueOnce(new Error("stale receipt or denied"));
  const first = await historyCacheProbes([item], () => client);
  expect(await first.get(item.id)!(checkpoint())).toBeNull();
  expect(client.verifySessionHistory).toHaveBeenCalledTimes(1);
  const second = await historyCacheProbes([item], () => client);
  expect((await second.get(item.id)!(checkpoint()))?.()).toBe(true);
  expect(client.verifySessionHistory).toHaveBeenCalledTimes(2);
  expect(client.listSlotsById).toHaveBeenCalledTimes(2);
});

test("turns getter exceptions into a failed proof instead of throwing during deletion", async () => {
  const item = target();
  const client = clientFor([slot(item)]);
  let fail = false;
  const probes = await historyCacheProbes([item], () => {
    if (fail) throw new Error("revoked");
    return client;
  });
  const current = await probes.get(item.id)!(checkpoint());
  fail = true;
  expect(current?.()).toBe(false);
});
