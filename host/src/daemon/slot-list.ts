import { MAX_CONTROL_PAGE_ITEMS, type ControlRequest } from '@pi-deck/protocol/control';
import { uuidSchema } from '@pi-deck/protocol/outer';
import { DeckError, type Slot, type Store } from './store.js';
import type { SlotCreationTime } from './slot-creation.js';

const UNKNOWN_TIME = '-';
const PIN_PREFIX = 'p:';
type SortKey = { pinned: boolean; milliseconds: number | undefined; slotId: string };

/** 只改本机清单，不取得原件租约，也不联系 Worker。调用方已在同一同步段核验 Owner。 */
export function setSessionPin(store: Store, request: Extract<ControlRequest, { type: 'set_session_pin' }>) {
  const { slot_id, session_id, pinned } = request;
  const slot = store.state.slots.find(item => item.slot_id === slot_id);
  if (!slot) throw new DeckError('not_found');
  if (slot.session_id !== session_id) throw new DeckError('stale');
  if (pinned && slot.state === 'unknown') throw new DeckError('slot_unknown');
  let pinnedAt = slot.pinnedAt;
  if (pinned !== (pinnedAt !== undefined)) {
    // 同一毫秒内的两次操作或系统时钟回拨也要保持最近置顶在前。
    const next = pinned ? store.state.slots.reduce((time, item) => Math.max(time, (item.pinnedAt ?? -1) + 1), Date.now()) : undefined;
    if (next !== undefined && !Number.isSafeInteger(next)) throw new DeckError('capacity');
    store.update(draft => {
      const target = draft.slots.find(item => item.slot_id === slot_id)!;
      if (next === undefined) delete target.pinnedAt;
      else target.pinnedAt = next;
    });
    pinnedAt = next;
  }
  return { slot_id, session_id, ...(pinnedAt !== undefined ? { pinned_at: pinnedAt } : {}) };
}

export function readSlotCursor(slots: readonly Slot[], cursor?: string): SortKey | undefined {
  if (cursor === undefined) return undefined;
  const pinned = cursor.startsWith(PIN_PREFIX);
  const [time, slotId, ...extra] = (pinned ? cursor.slice(PIN_PREFIX.length) : cursor).split(':');
  const milliseconds = !pinned && time === UNKNOWN_TIME ? undefined : Number(time);
  const id = uuidSchema.safeParse(slotId);
  if ((milliseconds !== undefined && (!Number.isSafeInteger(milliseconds) || milliseconds < 0 || String(milliseconds) !== time)) ||
      !id.success || extra.length || !slots.some((slot) => slot.slot_id === id.data)) throw new DeckError('invalid_cursor');
  return { pinned, milliseconds, slotId: id.data };
}

function compare(a: SortKey, b: SortKey): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  return (b.milliseconds ?? -1) - (a.milliseconds ?? -1) || (a.slotId < b.slotId ? -1 : a.slotId === b.slotId ? 0 : 1);
}

export function pageSlots(slots: readonly Slot[], creation: ReadonlyMap<string, SlotCreationTime>, cursor?: SortKey) {
  const ordered = slots.map((slot): { slot: Slot; key: SortKey } => ({ slot, key: {
    pinned: slot.pinnedAt !== undefined,
    milliseconds: slot.pinnedAt ?? creation.get(slot.slot_id)?.milliseconds,
    slotId: slot.slot_id,
  } })).sort((a, b) => compare(a.key, b.key));
  // 游标记录分页时的分组和时间，锚点取消置顶后也不能跳过中间的会话。
  const from = cursor === undefined ? 0 : ordered.findIndex(({ key }) => compare(key, cursor) > 0);
  if (from < 0) return { items: [] };
  const until = from + MAX_CONTROL_PAGE_ITEMS;
  const page = ordered.slice(from, until);
  const last = page.at(-1)?.key;
  return {
    items: page.map(({ slot }) => slot),
    ...(last && until < ordered.length ? { next_cursor: `${last.pinned ? PIN_PREFIX : ''}${last.milliseconds ?? UNKNOWN_TIME}:${last.slotId}` } : {}),
  };
}
