import { beforeEach, expect, test, vi } from "vitest";
import type { SessionHistoryPage } from "@pi-deck/protocol/control";
import type { ControlClient } from "../control/control-client";
import { getPwaDatabase, openPwaDatabase } from "./db";
import { readWorktreeHistory } from "./read-worktree-history";
import type { UnifiedSession } from "./unified-sessions";

const header = { session_id: "S1", leaf_id: "leaf" };
const row: UnifiedSession = {
  key: "test", deviceId: "Mac", slotId: "slot", sessionId: "S1", title: "test", fallbackTitle: "test", liveness: "stopped",
  canResume: false, canStop: false, working: false, completedUnseen: false, hasLocalHistory: false,
  slot: { slot_id: "slot", session_id: "S1", project_id: "p", state: "stopped",
    workspace: { kind: "worktree", name: "test", available: false, removed: true } },
};
const event = { ...header, event_id: "A1", event_seq: 1, timestamp: 100, group_id: "g", kind: "assistant" as const,
  blocks: [{ type: "text" as const, text: "跨浏览器回读" }], status: "complete" as const };
const page: SessionHistoryPage = { ...header, events: [event], fragments: [] };
const client = (readSessionHistory: ControlClient["readSessionHistory"]) => ({ readSessionHistory } as ControlClient);

beforeEach(async () => {
  await openPwaDatabase();
  const db = getPwaDatabase();
  await Promise.all([db.sessions.clear(), db.events.clear()]);
});

test("无本地缓存时跨页重组原生历史，整页提交后即可离线查看", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(event));
  const part = (index: number) => ({ event_id: event.event_id, index, final: index === 1,
    data_base64: btoa(String.fromCharCode(...(index ? bytes.slice(92) : bytes.slice(0, 92)))) });
  const read = vi.fn<ControlClient["readSessionHistory"]>()
    .mockResolvedValueOnce({ ...header, events: [], fragments: [part(0)], next_cursor: "C" })
    .mockResolvedValueOnce({ ...header, events: [], fragments: [part(1)] });
  const record = await readWorktreeHistory(client(read), row, () => true);
  expect(read).toHaveBeenLastCalledWith("slot", "S1", "C");
  expect(record).toMatchObject({ deviceId: "Mac", sessionId: "S1", endpointId: "slot", eventCount: 1 });
  expect((await getPwaDatabase().events.toArray()).map((r) => r.event)).toEqual([event]);
});

test("重选、部分回执、跨会话或游标重复都不能清掉已有缓存", async () => {
  await readWorktreeHistory(client(async () => page), row, () => true);
  for (const bad of [
    { ...page, events: [], next_cursor: "loop" }, { ...page, session_id: "S2" },
    { ...page, events: [{ ...event, event_seq: 2 }] },
    { ...page, events: [], fragments: [{ event_id: event.event_id, index: 0, final: false, data_base64: "e30=" }] },
  ]) await expect(readWorktreeHistory(client(async () => bad), row, () => true)).rejects.toThrow();
  let current = true;
  await expect(readWorktreeHistory(client(async () => { current = false; return { ...page, events: [] }; }), row, () => current)).rejects.toThrow();
  expect((await getPwaDatabase().events.toArray()).map((r) => r.event)).toEqual([event]);
});
