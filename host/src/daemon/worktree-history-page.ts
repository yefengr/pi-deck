import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  CONTROL_HISTORY_FRAGMENT_BYTES, CONTROL_VERSION, MAX_CONTROL_PAGE_ITEMS, controlResponseFitsRelayFrame, sessionHistoryPageSchema,
  type ControlRequest, type SessionHistoryPage,
} from '@pi-deck/protocol/control';
import { MAX_WINDOW_DECODE_BYTES, type TimelineEvent } from '@pi-deck/protocol/session';
import { DeckError } from './store-types.js';

export type HistoryRequest = Extract<ControlRequest, { type: 'read_session_history' }>;
type Direction = 'b' | 'f' | 'p';
export type HistoryPosition = { snapshotId: string; direction: Direction; seq: number; fragment: number };
export type HistoryProjection = { events: TimelineEvent[]; fragments: Map<number, Buffer>; bytes: number; leafId: string | null };
const cursorKey = randomBytes(32);

function cursorFor(snapshotId: string, direction: Direction, seq: number, fragment = 0): string {
  const position = `${snapshotId}:${direction}:${seq}:${fragment}`;
  const signature = createHmac('sha256', cursorKey).update(position).digest('base64url');
  return `${position}:${signature}`;
}

export function historyCursor(cursor: string): HistoryPosition {
  const [snapshotId, direction, sequence, part, signature, extra] = cursor.split(':');
  const seq = Number(sequence), fragment = Number(part);
  if (!/^[A-Za-z0-9_-]{24}$/.test(snapshotId ?? '') || !['b', 'f', 'p'].includes(direction) || extra !== undefined ||
      !Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(fragment) || fragment < 0 ||
      (direction !== 'p' && fragment !== 0) || typeof signature !== 'string') throw new DeckError('invalid_cursor');
  const expected = Buffer.from(cursorFor(snapshotId, direction as Direction, seq, fragment));
  const supplied = Buffer.from(cursor);
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw new DeckError('invalid_cursor');
  return { snapshotId, direction: direction as Direction, seq, fragment };
}

function fits(request: HistoryRequest, result: SessionHistoryPage): boolean {
  return controlResponseFitsRelayFrame({
    control_version: CONTROL_VERSION, in_reply_to: request.request_id, target_channel_id: request.channel_id,
    status: 'ok', type: 'read_session_history_result', result,
  });
}

function pageBase(request: HistoryRequest, snapshotId: string, projection: HistoryProjection, start: number, end: number): SessionHistoryPage {
  const { events, leafId } = projection;
  return {
    slot_id: request.slot_id, session_id: request.session_id, snapshot_id: snapshotId,
    leaf_id: leafId, head_seq: events.length, start_seq: start, end_seq: end, events: [], fragments: [],
    ...(request.checkpoint ? { checkpoint_match: events[request.checkpoint.event_seq - 1]?.event_id === request.checkpoint.event_id } : {}),
    ...(start > 1 ? { earlier_cursor: cursorFor(snapshotId, 'b', start - 1) } : {}),
    ...(end < events.length ? { later_cursor: cursorFor(snapshotId, 'f', end + 1) } : {}),
  };
}

function fragmentPage(request: HistoryRequest, snapshotId: string, projection: HistoryProjection, seq: number, index: number): SessionHistoryPage {
  const bytes = projection.fragments.get(seq);
  const offset = index * CONTROL_HISTORY_FRAGMENT_BYTES;
  if (!bytes || offset >= bytes.length) throw new DeckError('invalid_cursor');
  const final = offset + CONTROL_HISTORY_FRAGMENT_BYTES >= bytes.length;
  const result = pageBase(request, snapshotId, projection, seq, seq);
  result.fragments.push({ event_id: projection.events[seq - 1].event_id, index, final,
    data_base64: bytes.subarray(offset, offset + CONTROL_HISTORY_FRAGMENT_BYTES).toString('base64') });
  if (!final) result.fragment_cursor = cursorFor(snapshotId, 'p', seq, index + 1);
  if (!fits(request, result)) throw new DeckError('capacity');
  return result;
}

/** 仅构建一次；预检整段可分页性，核验请求不能仅凭某一页成功便授权淘汰。 */
export function projectHistory(request: HistoryRequest, snapshotId: string, leafId: string | null, events: TimelineEvent[], maxBytes: number): HistoryProjection {
  const projection: HistoryProjection = { events, leafId, fragments: new Map(), bytes: 0 };
  const worst: HistoryRequest = { ...request, request_id: 'r'.repeat(96), channel_id: 'c'.repeat(96),
    checkpoint: { event_seq: 1, event_id: 'checkpoint' } };
  const ids = new Set<string>();
  for (const [index, event] of events.entries()) {
    if (ids.has(event.event_id)) throw new DeckError('stale');
    ids.add(event.event_id);
    const bytes = Buffer.from(JSON.stringify(event));
    // 同时计入对象正文与可能保留的编码副本，避免只计序列化长度低估缓存占用。
    projection.bytes += bytes.length * 2;
    if (projection.bytes > maxBytes || bytes.length > MAX_WINDOW_DECODE_BYTES) throw new DeckError('capacity');
    const single = pageBase(worst, snapshotId, projection, index + 1, index + 1);
    single.events = [event];
    if (fits(worst, single)) continue;
    // fits 也会因字段或序号不合法失败。分片只能解决帧过大，不能让不可解码事件通过回读核验。
    if (!sessionHistoryPageSchema.safeParse(single).success) throw new DeckError('stale');
    projection.fragments.set(index + 1, bytes);
    for (let part = 0; part * CONTROL_HISTORY_FRAGMENT_BYTES < bytes.length; part++) {
      fragmentPage(worst, snapshotId, projection, index + 1, part);
    }
  }
  return projection;
}

/** 默认从最新端向前取段；向后续页从相邻首条开始，分片独占一页。 */
export function historyPage(request: HistoryRequest, snapshotId: string, projection: HistoryProjection, position?: HistoryPosition): SessionHistoryPage {
  const head = projection.events.length;
  if (!head) {
    if (position) throw new DeckError('invalid_cursor');
    const empty = pageBase(request, snapshotId, projection, 0, 0);
    if (!fits(request, empty)) throw new DeckError('capacity');
    return empty;
  }
  const seq = position?.seq ?? Math.min(request.anchor_seq ?? head, head);
  if (seq < 1 || seq > head) throw new DeckError('invalid_cursor');
  if (position?.direction === 'p' || projection.fragments.has(seq)) {
    return fragmentPage(request, snapshotId, projection, seq, position?.fragment ?? 0);
  }
  const forward = position?.direction === 'f';
  let best: SessionHistoryPage | undefined;
  for (let count = 1; count <= MAX_CONTROL_PAGE_ITEMS; count++) {
    const start = forward ? seq : seq - count + 1;
    const end = forward ? seq + count - 1 : seq;
    if (start < 1 || end > head || projection.fragments.has(forward ? end : start)) break;
    const candidate = pageBase(request, snapshotId, projection, start, end);
    candidate.events = projection.events.slice(start - 1, end);
    if (!fits(request, candidate)) break;
    best = candidate;
  }
  if (!best) throw new DeckError('capacity');
  return best;
}
