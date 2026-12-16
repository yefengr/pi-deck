import { randomUUID } from "node:crypto";
import { expect, type Page } from "playwright/test";
import { desktopNavigation, inner, seedReadOnlyHistory, type Wire } from "./fixture";

type WireLog = { sent: Wire[] };

/** 只在配对浏览器植入没有匹配槽位的旧缓存，唯一可回收项必须经真实 Host 核验。 */
export async function fillLocalHistory(page: Page, deviceId: string) {
  for (let index = 0; index < 100; index++) await seedReadOnlyHistory(page, deviceId, randomUUID());
}

export function localHistoryCounts(page: Page, sessionId: string) {
  return page.evaluate(async target => {
    if (location.hostname !== "127.0.0.1") throw new Error("loopback only");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("pi-deck");
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    try {
      const read = (name: string) => new Promise<Record<string, unknown>[]>((resolve, reject) => {
        const request = db.transaction(name).objectStore(name).getAll();
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      const [sessions, events, slots, guards, devices, owners] = await Promise.all(["sessions", "events", "slots", "cacheGuards", "devices", "identities"].map(read));
      const selected = events.filter(row => row.sessionId === target);
      return { total: sessions.filter(row => Number(row.eventCount) > 0).length, target: selected.length,
        eventIds: selected.map(row => String(row.eventId)).sort(),
        offlineSlot: slots.some(row => row.session_id === target), offlineTitle: String(slots.find(row => row.session_id === target)?.session_name ?? target.slice(0, 8)),
        guarded: guards.some(row => (row.keys as string[]).some(key => key.endsWith(`:${target}`))),
        devices: devices.length, owners: owners.length };
    } finally { db.close(); }
  }, sessionId);
}

export async function leaveAndExpectReclaim(page: Page, sessionId: string, logs: WireLog[]) {
  const offsets = logs.map(wire => wire.sent.length);
  await desktopNavigation(page).getByTestId("chat-new").click();
  await expect.poll(() => localHistoryCounts(page, sessionId), { timeout: 30_000 }).toMatchObject({ total: 100, target: 0, offlineSlot: true, devices: 1, owners: 1 });
  const sent = logs.flatMap((wire, i) => wire.sent.slice(offsets[i]).map(inner));
  expect(sent).toContainEqual(expect.objectContaining({ type: "verify_session_history", session_id: sessionId }));
  expect(sent.some(frame => frame?.type === "read_session_history")).toBe(false);
  expect(sent.filter(frame => frame?.type === "list_slots" && frame.slot_ids).every(frame => (frame!.slot_ids as string[]).length <= 32)).toBe(true);
}
