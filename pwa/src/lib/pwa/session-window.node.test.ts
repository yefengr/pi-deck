import { expect, test } from "vitest";
import { compareSessions, type SessionOrder } from "./unified-sessions";
import { coverage, SESSION_BATCH } from "./session-window";
import { workspaceSessionKey } from "./active-selection-keys";
import type { SlotSummary } from "@pi-deck/protocol/control";

const slots = (count: number, time: (n: number) => number | undefined, pins = 0): SlotSummary[] =>
  Array.from({ length: count }, (_, i) => ({ slot_id: `slot${String(i).padStart(4, "0")}`, session_id: String(i), project_id: "p",
    created_at: time(i), pinned_at: i < pins ? 100 - Math.floor(i / 2) : undefined, state: "stopped" }));
const order = (id: string, slot: SlotSummary): SessionOrder => ({ key: workspaceSessionKey(id, slot.slot_id, slot.session_id),
  endpointId: slot.slot_id, pinnedAt: slot.pinned_at, createdAt: slot.created_at });

for (const count of [0, 1, 31, 32, 33, 321]) test(`full-merge prefix oracle: ${count} rows per Host, uneven pages, ties, pins and unknown creation`, () => {
  for (const pins of [0, 46]) {
    const streams = new Map([["a", slots(count, i => i > 180 ? undefined : 180 - i, pins)],
      ["b", slots(count, i => i < 90 ? 180 - 2 * i : i === 90 ? 0 : undefined, pins)]]);
    const all = [...streams].flatMap(([id, list]) => list.map(slot => order(id, slot))).sort(compareSessions);
    const seen = new Map<string, SessionOrder>();
    const progress = new Map<string, number>();
    const publish = (k: number) => {
      for (let iteration = 0; iteration < 100; iteration++) {
        const sources = new Map([...streams].map(([id, list]) => {
          const taken = progress.get(id) ?? 0;
          const slotBoundary = list.slice(0, taken).findLast(slot => slot.created_at !== undefined || slot.pinned_at !== undefined);
          return [id, { slotsLoaded: true, slotsLoading: false, slotAppending: false, slotError: null, slotAppendError: null,
            slotBoundary, slotCursor: taken < list.length ? "opaque" : undefined }] as const;
        }));
        const rows = [...seen.values()].sort(compareSessions);
        const proof = coverage(sources, rows, k);
        if (proof.covered) return rows.slice(0, k);
        for (const id of proof.missing) {
          const start = progress.get(id) ?? 0;
          const batch = streams.get(id)!.slice(start, start + (id === "a" ? 13 : 32));
          for (const slot of batch) seen.set(order(id, slot).key, order(id, slot));
          progress.set(id, start + batch.length);
        }
      }
      throw new Error("no progress");
    };
    let before: SessionOrder[] = [];
    for (let k = SESSION_BATCH; k <= all.length + SESSION_BATCH; k += SESSION_BATCH) {
      const current = publish(k);
      expect(current).toEqual(all.slice(0, k));
      expect(current.slice(0, before.length)).toEqual(before);
      before = current;
    }
  }
});

test("an append failure outside the proven cut does not turn into a missing page", () => {
  const row = slots(1, () => 0)[0];
  const read = { slotsLoaded: true, slotsLoading: false, slotAppending: false, slotError: null, slotAppendError: "capacity" as const,
    slotBoundary: row, slotCursor: "next" };
  const sources = new Map([["a", read]]);
  expect(coverage(sources, [order("a", row)], 1)).toMatchObject({ covered: true, failed: [] });
  expect(coverage(sources, [order("a", row)], 2)).toMatchObject({ covered: false, failed: ["a"] });
});
