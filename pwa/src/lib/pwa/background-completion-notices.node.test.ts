import type { ControlClient } from "../control/control-client";
import type { CompletionPage, CompletionRecord } from "@pi-air/protocol/control";
import { afterEach, expect, test, vi } from "vitest";
import { workspaceSessionKey } from "./active-selection-keys";
import { BackgroundCompletionNotices } from "./background-completion-notices";
import type { CompletionIntentStore, CompletionPairing, CompletionReadIntent, CompletionReadTarget } from "./completion-read-intents";
import type { PwaDeviceRecord } from "./db";
import type { UnifiedSession } from "./unified-sessions";

const device: PwaDeviceRecord = { id: "pair-a", deviceId: "host-a", pairedAt: "2026-01-01T00:00:00Z", relayUrl: "ws://127.0.0.1" };
const second = { ...device, id: "pair-b", deviceId: "host-b" };
const key = workspaceSessionKey(device.deviceId, "slot-a", "session-a");
const selection = { deviceId: device.deviceId, slotId: "slot-a", sessionId: "session-a" };
const record: CompletionRecord = { kind: "run", status: "complete", empty: false, group_id: "group", project_id: "project-a",
  slot_id: selection.slotId, session_id: selection.sessionId, result_id: "end-a", completed_at: 100, revision: 1, unread: true };
const newer = { ...record, revision: 2, result_id: "end-b" };
const marked = (row: CompletionRecord, revision: number): CompletionRecord => ({ ...row, revision, unread: false });
const page = (revision: number, ...items: CompletionRecord[]): CompletionPage => ({ revision, items });

function host(initial = page(0)) {
  let state = initial;
  const listeners = new Set<(revision: number) => void>();
  return {
    listCompletions: vi.fn<ControlClient["listCompletions"]>(async () => state),
    pageActivity: vi.fn<ControlClient["pageActivity"]>(async () => ({ pairing_id: "activity-generation", revision: state.revision })),
    readCompletion: vi.fn(async ({ slot_id, session_id, result_id, revision }: CompletionReadTarget) => {
      const row = state.items.find(r => r.slot_id === slot_id && r.session_id === session_id);
      if (!row) return page(state.revision);
      if (row.unread && row.result_id === result_id && row.revision === revision) state = page(state.revision + 1, marked(row, state.revision + 1));
      return state;
    }),
    onCompletionsChanged(callback: (revision: number) => void) {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
    publish(next: CompletionPage, notify = true) {
      state = next;
      if (notify) for (const listener of listeners) listener(state.revision);
    },
  };
}

const opened: BackgroundCompletionNotices[] = [];
afterEach(() => { for (const state of opened.splice(0)) state.close(); });

function harness(store?: CompletionIntentStore) {
  const saved = new Map<string, string>();
  const prefix = (p: CompletionPairing) => `${p.ownerId}:${p.deviceId}:${p.pairedAt}:`;
  const intents = store ?? {
    save: vi.fn(async (p: CompletionPairing, intent: CompletionReadIntent) => { saved.set(prefix(p) + intent.slot_id, JSON.stringify(intent)); }),
    load: vi.fn(async (p: CompletionPairing) => [...saved].flatMap(([key, value]) => key.startsWith(prefix(p)) ? [{ key, value }] : [])),
    remove: vi.fn(async ({ key, value }) => { if (saved.get(key) === value) saved.delete(key); }),
  } satisfies CompletionIntentStore;
  const notices = new BackgroundCompletionNotices(intents);
  opened.push(notices);
  const clients = new Map<string, ReturnType<typeof host>>();
  const getClient = (id: string) => clients.get(id) ?? null;
  let active = true;
  const activity = () => ({ active, idle_ms: 50 });
  return { intents, saved, notices, clients, snapshot: notices.getSnapshot, idle: () => { active = false; notices.report(); },
    update(sessions: UnifiedSession[] = [], ownerId = "owner-a", devices = [device], denied = new Set<string>()) {
      notices.update({ ownerId, devices, sessions }, getClient, denied, activity);
    } };
}

function discovered(working: boolean): UnifiedSession {
  return { key: workspaceSessionKey(device.deviceId, selection.slotId), deviceId: device.deviceId, endpointId: selection.slotId,
    title: "Discovered", liveness: "unverified", canResume: false, liveReady: false, hasLocalHistory: false, working, completedUnseen: false,
    endpoint: { endpoint_id: selection.slotId, runtime_instance_id: "r-a", metadata: { name: "Discovered", working } } };
}

test("discovery/refresh without a Host cannot invent a dot; authorized results are projected only to the exact native key", async () => {
  const app = harness();
  app.update([discovered(true)]);
  app.update([discovered(false)]);
  app.notices.refresh(device.deviceId);
  expect(app.snapshot().completedSessionKeys.size).toBe(0);
  app.clients.set(device.deviceId, host(page(1, record)));
  app.update([discovered(false)]);
  await vi.waitFor(() => expect(app.snapshot().completedSessionKeys).toEqual(new Set([key])));
  const changed = { ...discovered(false), slot: { slot_id: record.slot_id, session_id: "replacement", project_id: record.project_id, state: "ready" as const } };
  app.update([changed]);
  expect(app.snapshot().completedSessionKeys.size).toBe(0);
  expect(app.snapshot().completedDeviceIds.size).toBe(0);
  app.clients.clear();
  app.update();
  expect(app.snapshot().records.size).toBe(0);
});

test("reports activity to every authorized Host and uses changed heartbeat revisions only to refresh a stale list", async () => {
  const app = harness();
  const a = host(page(1, record));
  const b = host();
  app.clients.set(device.deviceId, a);
  app.clients.set(second.deviceId, b);
  app.update([], "owner-a", [device, second]);
  await vi.waitFor(() => expect(app.snapshot().completedSessionKeys).toEqual(new Set([key])));
  expect(a.pageActivity.mock.calls.map(([request]) => request.active)).toEqual([false, true]);
  expect(b.pageActivity.mock.calls.map(([request]) => request.active)).toEqual([false, true]);
  const originalCalls = b.listCompletions.mock.calls.length;
  a.publish(page(2, marked(record, 2)), false);
  app.idle();
  await vi.waitFor(() => expect(app.snapshot().completedSessionKeys.size).toBe(0));
  expect(b.listCompletions).toHaveBeenCalledTimes(originalCalls);
  expect(a.pageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ sequence: 3, active: false }));
  expect(app.snapshot().records.get(key)?.unread).toBe(false);
});

test("ignores the prior control generation's late list after a reconnect", async () => {
  const app = harness();
  const old = host();
  let late!: (result: CompletionPage) => void;
  old.listCompletions.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
  app.clients.set(device.deviceId, old);
  app.update();
  await vi.waitFor(() => expect(old.listCompletions).toHaveBeenCalled());
  const next = host(page(2, newer));
  app.clients.set(device.deviceId, next);
  app.update();
  await vi.waitFor(() => expect(app.snapshot().records.get(key)).toEqual(newer));
  late(page(1));
  await Promise.resolve();
  expect(app.snapshot().records.get(key)).toEqual(newer);
});

test.each(["match", "replacement", "repaired"] as const)("offline observation remains unread and is replayed only on exact authorized match (%s)", async scenario => {
  const first = harness();
  first.clients.set(device.deviceId, host(page(1, record)));
  first.update();
  await vi.waitFor(() => expect(first.snapshot().completedSessionKeys).toEqual(new Set([key])));
  first.clients.clear();
  first.update();
  first.notices.acknowledge(selection, record);
  expect(first.snapshot().completedSessionKeys).toEqual(new Set([key]));
  await vi.waitFor(() => expect(first.saved.size).toBe(1));
  first.notices.close();
  const reloaded = harness(first.intents);
  const next = host(scenario === "replacement" ? page(2, newer) : page(1, record));
  reloaded.clients.set(device.deviceId, next);
  reloaded.update([], "owner-a", [scenario === "repaired" ? { ...device, pairedAt: "2026-01-02T00:00:00Z" } : device]);
  if (scenario === "match") {
    await vi.waitFor(() => expect(reloaded.snapshot().records.get(key)).toEqual(marked(record, 2)));
    expect(next.listCompletions.mock.invocationCallOrder[0]).toBeLessThan(next.readCompletion.mock.invocationCallOrder[0]!);
    expect(next.readCompletion).toHaveBeenCalledExactlyOnceWith({ slot_id: record.slot_id, session_id: record.session_id,
      result_id: record.result_id, revision: record.revision });
  } else {
    await vi.waitFor(() => expect(first.intents.load).toHaveBeenCalledTimes(2));
    expect(reloaded.snapshot().completedSessionKeys).toEqual(new Set([key]));
    expect(next.readCompletion).not.toHaveBeenCalled();
  }
  if (scenario !== "repaired") await vi.waitFor(() => expect(first.saved.size).toBe(0));
});

test("an unchanged activity revision retries a durable intention after the first read failed on reconnect", async () => {
  const first = harness();
  await first.intents.save({ ...device, ownerId: "owner-a" }, record);
  const resumed = harness(first.intents);
  const a = host(page(1, record));
  a.readCompletion.mockRejectedValueOnce(new Error("temporarily disconnected"));
  resumed.clients.set(device.deviceId, a);
  resumed.update();
  await vi.waitFor(() => expect(a.readCompletion).toHaveBeenCalledTimes(1));
  expect(resumed.snapshot().completedSessionKeys).toEqual(new Set([key]));
  expect(first.saved.size).toBe(1);
  const listBeforeRetry = a.listCompletions.mock.calls.length;
  resumed.idle();
  await vi.waitFor(() => expect(resumed.snapshot().records.get(key)).toEqual(marked(record, 2)));
  expect(a.readCompletion).toHaveBeenCalledTimes(2);
  expect(a.listCompletions.mock.invocationCallOrder[listBeforeRetry] ?? Infinity).toBeGreaterThan(a.readCompletion.mock.invocationCallOrder[1]!);
  await vi.waitFor(() => expect(first.saved.size).toBe(0));
});

test("a delayed acknowledgement cannot erase a newer completion or revive an invalidated branch", async () => {
  const app = harness();
  const a = host(page(1, record));
  let late!: (result: CompletionPage) => void;
  a.readCompletion.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
  app.clients.set(device.deviceId, a);
  app.update();
  await vi.waitFor(() => expect(app.snapshot().records.get(key)).toEqual(record));
  app.notices.acknowledge(selection, record);
  await vi.waitFor(() => expect(a.readCompletion).toHaveBeenCalled());
  a.publish(page(3, { ...newer, revision: 3 }));
  late(page(2, marked(record, 2)));
  await vi.waitFor(() => expect(app.snapshot().records.get(key)?.result_id).toBe(newer.result_id));
  expect(app.snapshot().records.get(key)?.unread).toBe(true);
  a.publish(page(4));
  await vi.waitFor(() => expect(app.snapshot().records.size).toBe(0));
  app.notices.acknowledge(selection, record);
  expect(a.readCompletion).toHaveBeenCalledTimes(1);
});

test("an inconsistent paginated snapshot is retried atomically and a known revoked Host contributes no badges", async () => {
  const app = harness();
  const other = { ...record, slot_id: "slot-z", session_id: "session-z", result_id: "result-z" };
  const a = host(page(3, newer));
  a.listCompletions.mockResolvedValueOnce({ ...page(3, newer), next_cursor: newer.slot_id })
    .mockResolvedValueOnce(page(4, other));
  app.clients.set(device.deviceId, a);
  app.update();
  await vi.waitFor(() => expect(a.listCompletions).toHaveBeenCalledTimes(2));
  expect(app.snapshot().records.size).toBe(0);
  await vi.waitFor(() => expect(app.snapshot().records.get(key)).toEqual(newer));
  expect(a.listCompletions.mock.calls.slice(0, 3)).toEqual([[undefined], [{ cursor: newer.slot_id }], [undefined]]);
  app.update([], "owner-a", [device], new Set([device.deviceId]));
  expect(app.snapshot().records.size).toBe(0);
});
