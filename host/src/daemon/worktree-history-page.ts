import { createHmac, randomBytes } from 'node:crypto';
import {
  CONTROL_VERSION, MAX_CONTROL_PAGE_ITEMS, controlResponseFitsRelayFrame,
  type ControlRequest, type SessionHistoryPage,
} from '@pi-deck/protocol/control';
import { MAX_FRAGMENT_DECODE_BYTES, MAX_WINDOW_DECODE_BYTES, type TimelineEvent } from '@pi-deck/protocol/session';
import { DeckError } from './store-types.js';

export type HistoryRequest = Extract<ControlRequest, { type: 'read_session_history' }>;

// 分片自身和 Control 信封各做一次 Base64；同一事件跨页时不能随请求头长度改变切分点。
const FRAGMENT_BYTES = Math.min(MAX_FRAGMENT_DECODE_BYTES, 32 * 1024);
const cursorKey = randomBytes(32);

function cursorFor(snapshot: string, index: number, fragment = 0): string {
  const position = `${index}:${fragment}`;
  const signature = createHmac('sha256', cursorKey).update(snapshot).update(':').update(position).digest('base64url');
  return `${position}:${signature}`;
}

function readCursor(snapshot: string, count: number, cursor?: string) {
  if (cursor === undefined) return { index: 0, fragment: 0 };
  const [index, fragment] = cursor.split(':').map(Number);
  if (!Number.isSafeInteger(index) || index < 0 || index >= count || !Number.isSafeInteger(fragment) || fragment < 0 ||
      cursorFor(snapshot, index, fragment) !== cursor) throw new DeckError('invalid_cursor');
  return { index, fragment };
}

/** 最旧事件在前；分片独占一页，客户端不必猜测 events 和 fragments 的相对位置。 */
export function historyPage(request: HistoryRequest, snapshot: string, leafId: string | null, events: TimelineEvent[]): SessionHistoryPage {
  const { index, fragment } = readCursor(snapshot, events.length, request.cursor);
  const page = (next: number, part = 0): SessionHistoryPage => ({
    session_id: request.session_id, leaf_id: leafId, events: [], fragments: [],
    ...(next < events.length ? { next_cursor: cursorFor(snapshot, next, part) } : {}),
  });
  const fits = (result: SessionHistoryPage) => controlResponseFitsRelayFrame({
    control_version: CONTROL_VERSION, in_reply_to: request.request_id, target_channel_id: request.channel_id,
    status: 'ok', type: 'read_session_history_result', result,
  });
  if (events.length === 0) {
    const empty = page(0);
    if (!fits(empty)) throw new DeckError('capacity');
    return empty;
  }
  if (fragment === 0) {
    let best: SessionHistoryPage | undefined;
    const end = Math.min(index + MAX_CONTROL_PAGE_ITEMS, events.length);
    for (let next = index + 1; next <= end; next++) {
      const candidate = page(next);
      candidate.events = events.slice(index, next);
      if (!fits(candidate)) break;
      best = candidate;
    }
    if (best) return best;
  }
  const event = events[index];
  const bytes = Buffer.from(JSON.stringify(event));
  if (bytes.length > MAX_WINDOW_DECODE_BYTES) throw new DeckError('capacity');
  const offset = fragment * FRAGMENT_BYTES;
  if (offset >= bytes.length) throw new DeckError('invalid_cursor');
  const final = offset + FRAGMENT_BYTES >= bytes.length;
  const result = final ? page(index + 1) : page(index, fragment + 1);
  result.fragments.push({
    event_id: event.event_id, index: fragment, final,
    data_base64: bytes.subarray(offset, offset + FRAGMENT_BYTES).toString('base64'),
  });
  if (!fits(result)) throw new DeckError('capacity');
  return result;
}
