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

test("busy and removed worktree slots remain visible in normal order but cannot resume", () => {
  const workspace = { kind: "worktree" as const, name: "feature", available: true, worktree_id: "a".repeat(64) };
  const slots = [
    { ...slot("stopped"), last_activity_at: 1, workspace: { ...workspace, busy: true } },
    { ...slot("stopped", "second", "older-tree"), last_activity_at: 2, workspace: { ...workspace, worktree_id: "b".repeat(64), available: false, removed: true } },
    { ...slot("stopped", "main", "main-session"), last_activity_at: 3 },
  ];
  const list = build({ onlineDevices: new Map([[DEVICE, found([])]]), reads: new Map([[DEVICE, read(slots)]]) });
  expect(list.offline.map((row) => [row.slotId, row.canResume])).toEqual([["main", true], ["second", false], [SLOT, false]]);
});

test("pairs history only by wire device, slot and session, without exposing unpaired records", () => {
  const exact = { ...history(DEVICE, SLOT, SESSION, 1, "  Local title  "), firstUserPreview: "First prompt for this slot" };
  const oldSession = { ...history(DEVICE, SLOT, "previous-session", 4), firstUserPreview: "Old session prompt" };
  const otherSlot = history(DEVICE, "other-slot", SESSION, 3);
  const anotherDevice = history(OTHER, SLOT, SESSION, 2);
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
  expect(list.offline[3]).toMatchObject({ key: `${DEVICE}\0${SLOT}\0${SESSION}`, title: exact.firstUserPreview, fallbackTitle: "Demo", sessionName: undefined, history: exact, slot: stopped, canResume: true, liveness: "stopped" });
});

test.each(["ready", "stopped"] as const)("uses the control name (including absence) for a %s slot, and cache only while disconnected", (state) => {
  const local = { ...history(DEVICE, SLOT, SESSION, 8, "  Cached label  "), firstUserPreview: "Local first prompt" };
  const serverSlot = { ...slot(state), session_name: "Host label" };
  const live = state === "ready";
  const onlineDevices = new Map([[DEVICE, found(live ? [endpoint()] : [])]]);
  const current = (summary: SlotSummary) => build({ reads: new Map([[DEVICE, read([summary])]]), histories: [local], onlineDevices });
  const group = live ? "online" : "offline";
  expect(current(serverSlot)[group][0]).toMatchObject({ sessionName: "Host label", title: "Host label", canStop: live, canResume: !live });
  expect(current(slot(state))[group][0]).toMatchObject({ sessionName: undefined, title: local.firstUserPreview, fallbackTitle: "Demo", history: local });
  const offline = build({ reads: new Map([[DEVICE, read([serverSlot])]]), histories: [local] });
  expect(offline.offline[0]).toMatchObject({ sessionName: "Cached label", title: "Cached label", liveness: "device_offline", canStop: false, canResume: false });
});

test("keeps failed, crashed and stopped slots actionable only with successful control, never unknown or offline", () => {
  const stopped = slot("stopped");
  const slots = [stopped, slot("unknown", "unknown"), slot("failed", "failed"), slot("crashed", "crashed")];
  const local = history(DEVICE, SLOT, SESSION, 8);
  const offline = build({ reads: new Map([[DEVICE, read(slots)]]), histories: [local] });
  expect(offline.offline).toHaveLength(4);
  expect(offline.offline[0]).toMatchObject({ liveness: "device_offline", history: local });
  expect(offline.offline.every((row) => !row.canResume && !row.canStop)).toBe(true);
  const onlineDevices = new Map([[DEVICE, found([])]]);
  const unavailable = build({ reads: new Map([[DEVICE, read(slots, false)]]), onlineDevices });
  expect(unavailable.offline.every((row) => !row.canResume && !row.canStop)).toBe(true);
  const current = build({ reads: new Map([[DEVICE, read(slots)]]), onlineDevices });
  expect(current.offline.filter((row) => row.canResume).map((row) => row.slot?.state)).toEqual(["crashed", "failed", "stopped"]);
  expect(current.offline.find((row) => row.slotId === "unknown")).toMatchObject({ liveness: "unknown", canResume: false, canStop: false });
});

test("requires a matched runtime for stopping and leaves unmatched discoveries unbound", () => {
  const slots = [slot("ready"), slot("running", "missing"), slot("stopped", "ended"), slot("starting", "begin"), slot("stopping", "end"), slot("ready", "matched")];
  const discovered = [endpoint(SLOT, "next-runtime"), endpoint("ended"), endpoint("unlisted"), endpoint("matched")];
  const local = history(DEVICE, SLOT, SESSION, 8);
  const unlistedHistory = history(DEVICE, "unlisted", SESSION, 9);
  const options = { reads: new Map([[DEVICE, read(slots)]]), onlineDevices: new Map([[DEVICE, found(discovered)]]), histories: [local, unlistedHistory] };
  const list = build(options);
  expect(list.online.find((row) => row.slotId === SLOT)).toMatchObject({ liveness: "unverified", canStop: false, history: local, endpoint: undefined });
  expect(list.online.find((row) => row.key === `${DEVICE}\0${SLOT}\0`)).toMatchObject({ liveness: "unverified", canStop: false, hasLocalHistory: false, endpoint: discovered[0] });
  expect(list.online.find((row) => row.slotId === "missing")).toMatchObject({ liveness: "unverified", canStop: false, canResume: false });
  expect(list.online.filter((row) => row.working).map((row) => row.slotId)).toEqual(["begin", "end"]);
  expect(list.online.filter((row) => row.canStop).map((row) => row.slotId)).toEqual(["matched"]);
  expect(list.offline.find((row) => row.slotId === "ended")).toMatchObject({ liveness: "unverified", canResume: false });
  expect(list.offline.find((row) => row.history === unlistedHistory)).toMatchObject({ liveness: "history_only", canResume: false });
  const newGeneration = build({ ...options, onlineDevices: new Map([[DEVICE, found(discovered, DEVICE, "new-control")]]) });
  expect(newGeneration.online.every((row) => row.liveness === "unverified" && !row.slot && !row.history && !row.canStop)).toBe(true);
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

test("keeps completion and working ranks ahead of host activity, with local activity and stable key as fallbacks", () => {
  const slots = [slot("running", "working"), { ...slot("ready", "done"), last_activity_at: 1 },
    { ...slot("ready", "idle-old"), last_activity_at: 20 }, slot("ready", "idle-new"), slot("ready", "a"), slot("ready", "b")];
  const list = build({
    reads: new Map([[DEVICE, read(slots)]]),
    onlineDevices: new Map([
      [DEVICE, found([endpoint("b", RUNTIME, false, 999), endpoint("idle-old", RUNTIME, false, 99), endpoint("idle-new"), endpoint("a"), endpoint("working", RUNTIME, true), endpoint("done")])],
      [OTHER, found([endpoint("done", RUNTIME, true)], OTHER)],
    ]),
    histories: [history(DEVICE, "idle-old", SESSION, 5), history(DEVICE, "idle-new", SESSION, 10)],
    completedEndpoints: new Map([[DEVICE, new Set(["working", "done"])]]),
  });
  expect(list.online.map((row) => `${row.deviceId}:${row.endpointId}`)).toEqual([
    `${DEVICE}:done`, `${OTHER}:done`, `${DEVICE}:working`, `${DEVICE}:idle-old`, `${DEVICE}:idle-new`, `${DEVICE}:a`, `${DEVICE}:b`,
  ]);
  expect(list.online.filter((row) => row.completedUnseen).map((row) => row.key)).toEqual([`${DEVICE}\0done\0${SESSION}`]);
  expect(list.online[0]).toMatchObject({ title: "Demo", updatedAt: 1 });
  expect(list.online[1].title).toBe("Discovered Pi");
  expect(list.online[1].updatedAt).toBeUndefined();
  expect(list.online.slice(3, 5).map((row) => row.updatedAt)).toEqual([20, 10]);
});

test("sorts stopped and history-only rows together using host activity when present", () => {
  const known = { ...slot("stopped", "known"), last_activity_at: 5 };
  const hostOnly = { ...slot("stopped", "host-only"), last_activity_at: 20 };
  const localOnly = history(DEVICE, "local-only", SESSION, 10);
  const list = build({
    reads: new Map([[DEVICE, read([known, hostOnly])]]),
    onlineDevices: new Map([[DEVICE, found([])]]),
    histories: [history(DEVICE, "known", SESSION, 99), localOnly],
  });
  expect(list.offline.map((row) => [row.endpointId, row.updatedAt])).toEqual([["host-only", 20], ["local-only", 10], ["known", 5]]);
});
