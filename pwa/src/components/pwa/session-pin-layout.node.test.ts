import { expect, test } from "vitest";
import type { UnifiedSession } from "@/lib/pwa/unified-sessions";
import { sessionPinLayout, sessionPinReordered, type SessionPinIntent } from "./session-pin-layout";

const row = (key: string, createdAt: number, pinnedAt?: number): UnifiedSession => ({ key, deviceId: key, title: key, endpointId: key,
  createdAt, pinnedAt, liveness: "stopped", liveReady: false, canResume: true, working: false, completedUnseen: false, hasLocalHistory: false });
const intents = (...entries: [string, SessionPinIntent][]) => new Map(entries);
const layout = (rows: readonly UnifiedSession[], pending = intents()) => sessionPinLayout(rows, pending, new Set(pending.keys()));
const keys = (group: ReturnType<typeof layout>["pinned"]) => group.map(({ row }) => row.key);

test("recent local pins lead until real Host timestamps take over, without fabricating times", () => {
  const a = row("a", 1, 100), b = row("b", 20), c = row("c", 8);
  const pending = intents(["c", { desired: true, order: 1 }], ["b", { desired: true, order: 2 }]);
  const optimistic = layout([a, b, c], pending);
  expect(keys(optimistic.pinned)).toEqual(["b", "c", "a"]);
  expect(optimistic.pinned.map(entry => entry.row.pinnedAt)).toEqual([undefined, undefined, 100]);
  const confirmed = layout([a, { ...b, pinnedAt: 30 }, { ...c, pinnedAt: 50 }]);
  expect(keys(confirmed.pinned)).toEqual(["a", "c", "b"]);
  expect(sessionPinReordered(optimistic, confirmed)).toBe(true);
});

test("unpin uses creation order and leaves the temporary launch row in place", () => {
  const a = row("a", 3, 100), b = row("b", 20), c = row("c", 1);
  const launch = { ...row("launch", 0), endpointId: undefined, working: true };
  const rows = [launch, a, b, c];
  const optimistic = layout(rows, intents(["a", { desired: false, order: 1 }]));
  expect(keys(optimistic.regular)).toEqual(["launch", "b", "a", "c"]);
  expect(optimistic.regular[2].row.pinnedAt).toBe(100);
  expect(sessionPinReordered(layout(rows), optimistic)).toBe(true);
});

test("paging and same-position confirmations do not start a reorder", () => {
  const a = row("a", 10, 200), b = row("b", 5), c = row("c", 1);
  const initial = layout([a, b]);
  expect(sessionPinReordered(initial, layout([a, b, c]))).toBe(false);
  expect(sessionPinReordered(initial, layout([row("new-pin", 80, 90), a, b]))).toBe(false);
  expect(sessionPinReordered(initial, layout([{ ...a, working: true, pinnedAt: 201 }, b]))).toBe(false);
});
