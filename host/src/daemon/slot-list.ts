import { MAX_CONTROL_PAGE_ITEMS } from '@pi-deck/protocol/control';
import { uuidSchema } from '@pi-deck/protocol/outer';
import { LIVE_STATES } from './supervisor-journal.js';
import { DeckError, type Slot } from './store.js';
import type { SlotCreationTime } from './supervisor-paths.js';

const UNKNOWN_TIME = '-';
type SortKey = { rank: 0 | 1; milliseconds: number | undefined; slotId: string };

export function readSlotCursor(slots: readonly Slot[], cursor?: string): SortKey | undefined {
  if (cursor === undefined) return undefined;
  const [rank, time, slotId, ...extra] = cursor.split(':');
  const milliseconds = time === UNKNOWN_TIME ? undefined : Number(time);
  const id = uuidSchema.safeParse(slotId);
  if ((rank !== '0' && rank !== '1') || (milliseconds !== undefined &&
      (!Number.isSafeInteger(milliseconds) || milliseconds < 0 || String(milliseconds) !== time)) ||
      !id.success || extra.length || !slots.some((slot) => slot.slot_id === id.data)) throw new DeckError('invalid_cursor');
  return { rank: rank === '0' ? 0 : 1, milliseconds, slotId: id.data };
}

function compare(a: SortKey, b: SortKey): number {
  return a.rank - b.rank || (b.milliseconds ?? -1) - (a.milliseconds ?? -1) || (a.slotId < b.slotId ? -1 : a.slotId === b.slotId ? 0 : 1);
}

export function pageSlots(slots: readonly Slot[], creation: ReadonlyMap<string, SlotCreationTime>, cursor?: SortKey) {
  const ordered = slots.map((slot): { slot: Slot; key: SortKey } => ({ slot, key: {
    rank: LIVE_STATES.has(slot.state) ? 0 : 1,
    milliseconds: creation.get(slot.slot_id)?.milliseconds,
    slotId: slot.slot_id,
  } })).sort((a, b) => compare(a.key, b.key));
  // 从上一页发回的旧排序键继续，而不是按锚点现在的位置跳转。
  const from = cursor === undefined ? 0 : ordered.findIndex(({ key }) => compare(key, cursor) > 0);
  if (from < 0) return { items: [] };
  const until = from + MAX_CONTROL_PAGE_ITEMS;
  const page = ordered.slice(from, until);
  const last = page.at(-1)?.key;
  return {
    items: page.map(({ slot }) => slot),
    ...(last && until < ordered.length ? { next_cursor: `${last.rank}:${last.milliseconds ?? UNKNOWN_TIME}:${last.slotId}` } : {}),
  };
}
