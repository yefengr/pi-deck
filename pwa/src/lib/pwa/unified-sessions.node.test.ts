import type { SlotSummary } from "@pi-deck/protocol/control";
import type { Endpoint } from "@pi-deck/protocol/outer";
import { expect, test } from "vitest";
import type { DiscoveredDevice } from "../pi-deck/device-discovery";
import type { TimelineSessionSummary } from "./timeline-store";
import { buildUnifiedSessions, type BuildUnifiedSessionsOptions, type UnifiedSessionDeviceRead } from "./unified-sessions";

const DEVICE = "laptop";
const OTHER = "desktop";
const UNPAIRED = "unpaired";
const CONTROL = "control";
const RUNTIME = "runtime";
const PROJECT = { project_id: "project", name: "Demo" };
const SLOT = "slot-00001";
const SESSION = "sess-00001";

function slot(state: SlotSummary["state"], slotId = SLOT, sessionId = SESSION): SlotSummary {
  return { slot_id: slotId, project_id: PROJECT.project_id, session_id: sessionId, state,
    ...(["starting", "ready", "running", "stopping"].includes(state) ? { runtime_instance_id: RUNTIME } : {}) };
}

function endpoint(endpointId = SLOT, runtime = RUNTIME, working = false, startedAt = 1): Endpoint {
  return { endpoint_id: endpointId, runtime_instance_id: runtime, metadata: { name: "Discovered Pi", working, started_at: startedAt } };
}

function history(deviceId: string, endpointId: string, sessionId: string, updatedAt: number, name?: string): TimelineSessionSummary {
  return { id: `${deviceId}:${endpointId}:${sessionId}`, deviceId, endpointId, sessionId, leafId: null,
    startedAt: 1, updatedAt, eventCount: 1, name, preview: "Local preview" };
}

function read(slots: SlotSummary[], controlReady = true, controlRuntimeId = CONTROL): UnifiedSessionDeviceRead {
  return { slots, projects: [PROJECT], controlRuntimeId, controlReady };
}

function found(endpoints: Endpoint[], deviceId = DEVICE, controlRuntimeId = CONTROL): DiscoveredDevice {
  return { deviceId, endpoints, controlRuntimeId };
}

function build(options: Partial<BuildUnifiedSessionsOptions>) {
  return buildUnifiedSessions({ devices: [{ deviceId: DEVICE }, { deviceId: OTHER }], histories: [], reads: new Map(), onlineDevices: new Map(), ...options });
}

test.each(["stopped", "failed", "crashed"] as const)("unavailable workspace keeps %s history read-only", (state) => {
  const saved = history(DEVICE, SLOT, SESSION, 1);
  const list = build({ histories: [saved], onlineDevices: new Map([[DEVICE, found([])]]),
    reads: new Map([[DEVICE, read([{ ...slot(state), workspace: { kind: "worktree", name: "checked", available: false } }])]]) });
  expect(list.offline[0]).toMatchObject({ canResume: false, history: saved, hasLocalHistory: true });
});

test("busy and removed worktree slots keep their order, but only the removed slot cannot resume", () => {
  const workspace = { kind: "worktree" as const, name: "feature", available: true, worktree_id: "a".repeat(64) };
  const slots = [
    { ...slot("stopped"), created_at: 1, workspace: { ...workspace, busy: true } },
    { ...slot("stopped", "second", "older-tree"), created_at: 2, workspace: { ...workspace, worktree_id: "b".repeat(64), available: false, removed: true } },
    { ...slot("stopped", "main", "main-session"), created_at: 3 },
  ];
  const list = build({ onlineDevices: new Map([[DEVICE, found([])]]), reads: new Map([[DEVICE, read(slots)]]) });
  expect(list.offline.map((row) => [row.slotId, row.canResume])).toEqual([["main", true], ["second", false], [SLOT, true]]);
});

test("pairs history only by wire device, slot and session, without exposing unpaired records", () => {
  const exact = { ...history(DEVICE, SLOT, SESSION, 1, "  Local title  "), firstUserPreview: "First prompt for this slot" };
  const oldSession = { ...history(DEVICE, SLOT, "previous-session", 4), createdAt: 4, firstUserPreview: "Old session prompt" };
  const otherSlot = { ...history(DEVICE, "other-slot", SESSION, 3), createdAt: 3 };
  const anotherDevice = { ...history(OTHER, SLOT, SESSION, 2), createdAt: 2 };
  const stopped = slot("stopped");
  const list = build({
    reads: new Map([[DEVICE, read([stopped])], [UNPAIRED, read([stopped])]]),
    onlineDevices: new Map([[DEVICE, found([])], [OTHER, found([], OTHER)], [UNPAIRED, found([endpoint()], UNPAIRED)]]),
    histories: [exact, oldSession, otherSlot, anotherDevice, history(UNPAIRED, SLOT, SESSION, 99)],
  });
  expect(list.online).toEqual([]);
  expect(list.offline.map((row) => row.history)).toEqual([oldSession, otherSlot, anotherDevice, exact]);
  expect(list.offline.slice(0, 3).every((row) => row.liveness === "history_only" && !row.canResume && !row.slot)).toBe(true);
  expect(list.offline.slice(0, 3).map((row) => row.title)).toEqual([oldSession.firstUserPreview, otherSlot.sessionId.slice(0, 8), anotherDevice.sessionId.slice(0, 8)]);
  expect(list.offline[3]).toMatchObject({ key: `${DEVICE}\0${SLOT}\0${SESSION}`, title: exact.firstUserPreview, fallbackTitle: "Demo", sessionName: undefined, history: exact, slot: stopped, canResume: true, liveness: "stopped", createdAt: undefined });
});

test.each(["ready", "stopped"] as const)("uses the control name (including absence) for a %s slot, and cache only while disconnected", (state) => {
  const local = { ...history(DEVICE, SLOT, SESSION, 8, "  Cached label  "), firstUserPreview: "Local first prompt" };
  const serverSlot = { ...slot(state), session_name: "Host label" };
  const live = state === "ready";
  const onlineDevices = new Map([[DEVICE, found(live ? [endpoint()] : [])]]);
  const current = (summary: SlotSummary) => build({ reads: new Map([[DEVICE, read([summary])]]), histories: [local], onlineDevices });
  const group = live ? "online" : "offline";
  expect(current(serverSlot)[group][0]).toMatchObject({ sessionName: "Host label", title: "Host label", liveReady: live, canResume: !live });
  expect(current(slot(state))[group][0]).toMatchObject({ sessionName: undefined, title: local.firstUserPreview, fallbackTitle: "Demo", history: local });
  const offline = build({ reads: new Map([[DEVICE, read([serverSlot])]]), histories: [local] });
  expect(offline.offline[0]).toMatchObject({ sessionName: "Cached label", title: "Cached label", liveness: "device_offline", liveReady: false, canResume: false });
});

test("keeps failed, crashed and stopped slots actionable only with successful control, never unknown or offline", () => {
  const stopped = slot("stopped");
  const slots = [stopped, slot("unknown", "unknown"), slot("failed", "failed"), slot("crashed", "crashed")];
  const local = history(DEVICE, SLOT, SESSION, 8);
  const offline = build({ reads: new Map([[DEVICE, read(slots)]]), histories: [local] });
  expect(offline.offline).toHaveLength(4);
  expect(offline.offline.find(row => row.sessionId === local.sessionId && row.slotId === SLOT)).toMatchObject({ liveness: "device_offline", history: local });
  expect(offline.offline.every((row) => !row.canResume && !row.liveReady)).toBe(true);
  const onlineDevices = new Map([[DEVICE, found([])]]);
  const unavailable = build({ reads: new Map([[DEVICE, read(slots, false)]]), onlineDevices });
  expect(unavailable.offline.every((row) => !row.canResume && !row.liveReady)).toBe(true);
  const current = build({ reads: new Map([[DEVICE, read(slots)]]), onlineDevices });
  expect(current.offline.filter((row) => row.canResume).map((row) => row.slot?.state)).toEqual(["crashed", "failed", "stopped"]);
  expect(current.offline.find((row) => row.slotId === "unknown")).toMatchObject({ liveness: "unknown", canResume: false, liveReady: false });
});

test("requires a matched runtime for live readiness and leaves unmatched discoveries unbound", () => {
  const slots = [slot("ready"), slot("running", "missing"), slot("stopped", "ended"), slot("starting", "begin"), slot("stopping", "end"), slot("ready", "matched")];
  const discovered = [endpoint(SLOT, "next-runtime"), endpoint("ended"), endpoint("unlisted"), endpoint("matched")];
  const local = history(DEVICE, SLOT, SESSION, 8);
  const unlistedHistory = history(DEVICE, "unlisted", SESSION, 9);
  const options = { reads: new Map([[DEVICE, read(slots)]]), onlineDevices: new Map([[DEVICE, found(discovered)]]), histories: [local, unlistedHistory] };
  const list = build(options);
  expect(list.online.find((row) => row.slotId === SLOT)).toMatchObject({ liveness: "unverified", liveReady: false, history: local, endpoint: undefined });
  expect(list.online.find((row) => row.key === `${DEVICE}\0${SLOT}\0`)).toMatchObject({ liveness: "unverified", liveReady: false, hasLocalHistory: false, endpoint: discovered[0] });
  expect(list.online.find((row) => row.slotId === "missing")).toMatchObject({ liveness: "unverified", liveReady: false, canResume: false });
  expect(list.online.filter((row) => row.working).map((row) => row.slotId)).toEqual(["begin", "end"]);
  expect(list.online.filter((row) => row.liveReady).map((row) => row.slotId)).toEqual(["matched"]);
  expect(list.offline.find((row) => row.slotId === "ended")).toMatchObject({ liveness: "unverified", canResume: false });
  expect(list.offline.find((row) => row.history === unlistedHistory)).toMatchObject({ liveness: "history_only", canResume: false });
  const newGeneration = build({ ...options, onlineDevices: new Map([[DEVICE, found(discovered, DEVICE, "new-control")]]) });
  expect(newGeneration.online.every((row) => row.liveness === "unverified" && !row.slot && !row.history && !row.liveReady)).toBe(true);
  expect(newGeneration.offline.every((row) => row.liveness === "history_only")).toBe(true);
});

test("uses a trimmed name and keeps the short ID only when there is no usable name", () => {
  const named = endpoint("named");
  named.metadata.name = "  Named Pi  ";
  const blank = endpoint("blank-12345");
  blank.metadata.name = "  ";
  const list = build({ onlineDevices: new Map([[DEVICE, found([named, blank])]]) });
  expect(list.online.map(({ title }) => title)).toEqual(["blank-12", "Named Pi"]);
});

test("merges pins by Host pin time across devices, not activity, and restores creation order on unpin", () => {
  const older = { ...slot("stopped"), created_at: 5 };
  const newer = { ...slot("ready", "newer", "new"), created_at: 10 };
  const elsewhere = { ...slot("stopped", "elsewhere"), pinned_at: 11 };
  const list = (first: SlotSummary) => build({
    reads: new Map([[DEVICE, read([first, newer])], [OTHER, read([elsewhere])]]),
    onlineDevices: new Map([[DEVICE, found([endpoint("newer", RUNTIME, true)])], [OTHER, found([], OTHER)]]),
    histories: [history(DEVICE, SLOT, SESSION, 1000), history(DEVICE, SLOT, "previous", 2000)],
  }).sessions.map(row => [row.sessionId, row.endpointId, row.pinnedAt]);
  expect(list({ ...older, pinned_at: 12 })).toEqual([
    [SESSION, SLOT, 12], [SESSION, "elsewhere", 11], ["new", "newer", undefined], ["previous", SLOT, undefined],
  ]);
  expect(list(older)).toEqual([
    [SESSION, "elsewhere", 11], ["new", "newer", undefined], [SESSION, SLOT, undefined], ["previous", SLOT, undefined],
  ]);
});

test("sorts online by creation and stable key without moving running or unread sessions", () => {
  const slots = [slot("running", "working"), { ...slot("ready", "done"), created_at: 0 },
    { ...slot("ready", "idle-host"), created_at: 20 }, slot("ready", "idle-saved"), slot("ready", "a"), slot("ready", "b")];
  const histories = [history(DEVICE, "a", SESSION, 999), { ...history(DEVICE, "idle-saved", SESSION, 10), createdAt: 20 }];
  const make = (working: boolean, unread: boolean, updatedAt: number) => build({
    reads: new Map([[DEVICE, read(slots)]]),
    onlineDevices: new Map([
      [DEVICE, found([endpoint("b", RUNTIME, false, 999), endpoint("idle-host", RUNTIME, false, 99), endpoint("idle-saved"), endpoint("a"), endpoint("working", RUNTIME, working), endpoint("done", RUNTIME, working)])],
      [OTHER, found([endpoint("done", RUNTIME, true)], OTHER)],
    ]),
    histories: histories.map(row => ({ ...row, updatedAt })),
    completedEndpoints: new Map([[DEVICE, new Set(unread ? ["done"] : [])]]),
  });
  const running = make(true, false, 10);
  const completed = make(false, true, 5000);
  const seen = make(false, false, 5000);
  expect(running.online.map(row => [row.deviceId, row.endpointId, row.createdAt])).toEqual([
    [DEVICE, "idle-host", 20], [DEVICE, "idle-saved", 20], [DEVICE, "done", 0],
    [DEVICE, "a", undefined], [DEVICE, "b", undefined], [OTHER, "done", undefined], [DEVICE, "working", undefined],
  ]);
  expect(completed.online.map(row => row.key)).toEqual(running.online.map(row => row.key));
  expect(seen.online.map(row => row.key)).toEqual(running.online.map(row => row.key));
  expect(running.online.filter(row => row.deviceId === DEVICE && row.working).map(row => row.endpointId)).toEqual(["done", "working"]);
  expect(completed.online.filter(row => row.completedUnseen).map(row => row.key)).toEqual([`${DEVICE}\0done\0${SESSION}`]);
  expect(seen.online.some(row => row.completedUnseen)).toBe(false);
});

test("stopping and resuming a session leaves it between its newer and older neighbors", () => {
  const recent = { ...slot("ready", "recent"), created_at: 30 };
  const firstRun = { ...slot("running", "resumable"), created_at: 20 };
  const older = { ...slot("ready", "older"), created_at: 10 };
  const saved = { ...history(DEVICE, firstRun.slot_id, firstRun.session_id, 1000), createdAt: firstRun.created_at };
  const list = (target: SlotSummary) => {
    const live = [endpoint("recent"), endpoint("older")];
    if (target.runtime_instance_id) live.push(endpoint(target.slot_id, target.runtime_instance_id, true, 9999));
    return build({ reads: new Map([[DEVICE, read([recent, target, older])]]),
      onlineDevices: new Map([[DEVICE, found(live)]]), histories: [saved] });
  };
  const original = list(firstRun);
  const ended = list(slot("stopped", firstRun.slot_id));
  expect(ended.online.map(row => row.slotId)).toEqual(["recent", "older"]);
  expect(ended.offline[0]).toMatchObject({ key: original.online[1].key, createdAt: 20, canResume: true });
  const resumed = list({ ...slot("starting", firstRun.slot_id), runtime_instance_id: "new-runtime" });
  for (const list of [original, ended, resumed]) {
    expect(list.sessions.map(row => row.slotId)).toEqual(["recent", "resumable", "older"]);
  }
  expect(resumed.online.map(row => row.key)).toEqual(original.online.map(row => row.key));
  expect(resumed.online[1]).toMatchObject({ createdAt: 20, canResume: false, working: true });
  expect(resumed.offline).toEqual([]);
});

test("sorts stopped, saved-only and unknown-date rows together without using event timestamps", () => {
  const known = { ...slot("stopped", "known"), created_at: 5 };
  const hostOnly = { ...slot("stopped", "host-only"), created_at: 20 };
  const localOnly = { ...history(DEVICE, "local-only", SESSION, 10), createdAt: 10 };
  const unknownDate = { ...history(DEVICE, "a", SESSION, 9999), startedAt: 9990 };
  const list = build({
    reads: new Map([[DEVICE, read([known, hostOnly])]]),
    onlineDevices: new Map([[DEVICE, found([])]]),
    histories: [history(DEVICE, "known", SESSION, 99), localOnly, unknownDate],
  });
  expect(list.offline.map(row => [row.endpointId, row.createdAt, row.canResume])).toEqual([
    ["host-only", 20, true], ["local-only", 10, false], ["known", 5, true], ["a", undefined, false],
  ]);
});

test("offline entries left by reclamation retain creation time without adding control permissions", () => {
  const exact = history(DEVICE, SLOT, SESSION, 50);
  const removed = { ...slot("stopped", "a"), created_at: 0, deviceId: DEVICE, id: "a", updatedAt: 1000 };
  const sameSlot = { ...slot("stopped"), created_at: 2, deviceId: DEVICE, id: SLOT, updatedAt: 1 };
  const unknown = { ...history(DEVICE, SLOT, "other-session", 99999), startedAt: 99998 };
  const offlineSlots = [{ ...removed, pinned_at: 9 }, { ...sameSlot, pinned_at: 8 }];
  const stale = { ...exact, pinnedAt: 3 };
  const pinned = build({ histories: [stale, unknown], offlineSlots });
  expect(pinned.sessions.map(row => [row.endpointId, row.pinnedAt])).toEqual([["a", 9], [SLOT, 8], [SLOT, undefined]]);
  expect(pinned.sessions.every(row => !row.slot && !row.canResume && !row.liveReady)).toBe(true);
  const online = build({ histories: [exact, unknown], offlineSlots, onlineDevices: new Map([[DEVICE, found([])]]), reads: new Map([[DEVICE, read([slot("stopped")])]]) });
  expect(online.sessions.every(row => row.pinnedAt === undefined)).toBe(true);
  const list = build({ histories: [stale, unknown], offlineSlots: [removed, sameSlot] });
  expect(list.sessions.every(row => row.pinnedAt === undefined)).toBe(true);
  expect(list.offline.map(row => [row.sessionId, row.createdAt, row.hasLocalHistory])).toEqual([
    [SESSION, 2, true], [SESSION, 0, false], ["other-session", undefined, true],
  ]);
  expect(list.offline.every(row => row.liveness === "device_offline" && !row.slot && !row.canResume && !row.liveReady)).toBe(true);
});
