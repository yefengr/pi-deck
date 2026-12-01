import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { decodeServerFrameV2, encodeServerFrameV2, MAX_FRAGMENT_DECODE_BYTES, MAX_HISTORY_CHUNK_BYTES, MAX_WINDOW_DECODE_BYTES } from '@pi-deck/protocol/session';
import { TimelineHistoryPager } from '../dist/worker/timeline/history.js';

const MARKER = 'pi-deck:timeline-history-test';

function marker(session, groupId) {
  session.appendCustomEntry(MARKER, { version: 2, group_id: groupId, kind: 'user' });
}

function userEvent(session, eventSeq, groupId, text = `event-${eventSeq}`) {
  const eventId = `event-${eventSeq}`;
  return {
    event_id: eventId,
    event_seq: eventSeq,
    message_id: eventId,
    session_id: session.getSessionId(),
    leaf_id: session.getLeafId() ?? null,
    group_id: groupId,
    timestamp: 1,
    kind: 'user',
    blocks: [{ type: 'text', text }],
    origin: 'unknown',
    delivery: 'unknown',
    status: 'committed',
  };
}

function events(count, session) {
  const recovered = Array.from({ length: count }, (_, index) => {
    const event = userEvent(session, index + 1, `group-${Math.floor(index / 3)}`);
    marker(session, event.group_id);
    return event;
  });
  const leafId = session.getLeafId() ?? null;
  return recovered.map((event) => ({ ...event, leaf_id: leafId }));
}

function request(session, extra = {}) {
  return { requestId: 'request', targetChannelId: 'channel-1', leafId: session.getLeafId() ?? null, before: null, ...extra };
}

function frameEvents(frames) {
  return frames.flatMap((frame) => (frame.type === 'session_history_chunk' ? frame.events : []));
}

function finalChunk(frames) {
  const frame = frames.at(-1);
  if (frame?.type !== 'session_history_chunk' || !frame.final_chunk) throw new Error('missing final history chunk');
  return frame;
}

function returnedFragmentIds(frames) {
  const ids = frames.flatMap((frame) => (frame.type === 'session_history_chunk' ? frame.fragments.map((fragment) => fragment.event_id) : []));
  return [...new Set(ids)];
}

test('新会话返回空的可信分片', () => {
  const session = SessionManager.inMemory(process.cwd());
  const pager = new TimelineHistoryPager(session, () => []);
  assert.partialDeepStrictEqual(pager.sync(request(session, { requestId: 'empty' }))[0], {
    type: 'session_history_chunk',
    final_chunk: true,
    eos: true,
    leaf_id: null,
    events: [],
    fragments: [],
  });
});

test('按 80 条正式事件分页，不受 group 边界影响', () => {
  const session = SessionManager.inMemory(process.cwd());
  const recovered = events(83, session);
  const pager = new TimelineHistoryPager(session, () => recovered);

  const first = pager.sync(request(session, { requestId: 'sync-1' }));
  assert.deepEqual(frameEvents(first).map((event) => event.event_seq), Array.from({ length: 80 }, (_, index) => index + 4));
  assert.partialDeepStrictEqual(finalChunk(first), { eos: false, next_before: 4, leaf_id: session.getLeafId() });

  const second = pager.sync(request(session, { requestId: 'sync-2', before: 4 }));
  assert.deepEqual(frameEvents(second).map((event) => event.event_seq), [1, 2, 3]);
  assert.partialDeepStrictEqual(finalChunk(second), { eos: true });
});

test('精确数字区间可重复读取，追加后快照变化要求 reset', () => {
  const session = SessionManager.inMemory(process.cwd());
  const recovered = events(83, session);
  const pager = new TimelineHistoryPager(session, () => recovered);
  const range = request(session, { requestId: 'range-1', before: 61, limit: 10 });

  const expected = [51, 52, 53, 54, 55, 56, 57, 58, 59, 60];
  assert.deepEqual(frameEvents(pager.sync(range)).map((event) => event.event_seq), expected);
  assert.deepEqual(frameEvents(pager.sync({ ...range, requestId: 'range-retry' })).map((event) => event.event_seq), expected);

  const appended = userEvent(session, 84, 'group-later');
  marker(session, appended.group_id);
  recovered.push(appended);
  const [reset] = pager.sync({ ...range, requestId: 'range-after-append' });
  assert.deepEqual(decodeServerFrameV2(encodeServerFrameV2(reset)), {
    protocol_version: 2,
    type: 'reset',
    target_channel_id: range.targetChannelId,
    session_id: session.getSessionId(),
    reason: 'branch_changed',
    leaf_id: session.getLeafId(),
  });
});

test('拒绝超前与非法边界', () => {
  const session = SessionManager.inMemory(process.cwd());
  const recovered = events(3, session);
  const pager = new TimelineHistoryPager(session, () => recovered);

  assert.partialDeepStrictEqual(pager.sync(request(session, { requestId: 'future', before: 5 }))[0], {
    type: 'protocol_error',
    code: 'invalid_cursor',
    in_reply_to: 'future',
  });
  assert.partialDeepStrictEqual(pager.sync(request(session, { requestId: 'zero', before: 0 }))[0], { type: 'protocol_error', code: 'invalid_cursor' });
  assert.partialDeepStrictEqual(pager.sync(request(session, { requestId: 'large-limit', before: 4, limit: 161 }))[0], { type: 'protocol_error', code: 'invalid_cursor' });
});

test('请求 limit=160 时返回最多 160 条正式事件', () => {
  const session = SessionManager.inMemory(process.cwd());
  const recovered = events(163, session);
  const pager = new TimelineHistoryPager(session, () => recovered);

  const page = pager.sync(request(session, { requestId: 'sync-160', limit: 160 }));
  assert.deepEqual(frameEvents(page).map((event) => event.event_seq), Array.from({ length: 160 }, (_, index) => index + 4));
  assert.partialDeepStrictEqual(finalChunk(page), { eos: false, next_before: 4 });
});

test('非连续、重复与越界恢复一律 fail closed', () => {
  const session = SessionManager.inMemory(process.cwd());
  marker(session, 'group');
  const base = userEvent(session, 2, 'group');
  const cases = [
    [base],
    [{ ...base, event_seq: 1 }, { ...base, event_seq: 2 }],
    [{ ...base, event_seq: 1, session_id: 'other-session' }],
  ];
  for (const [index, recovered] of cases.entries()) {
    const pager = new TimelineHistoryPager(session, () => recovered);
    assert.partialDeepStrictEqual(pager.sync(request(session, { requestId: `invalid-${index}` }))[0], { type: 'protocol_error', code: 'internal_error' });
  }
});

test('恢复期间 generation 或 branch 变化时隔离响应', () => {
  const generationSession = SessionManager.inMemory(process.cwd());
  const generationEvents = events(1, generationSession);
  const generationLeaf = generationSession.getLeafId() ?? null;
  const generationPager = new TimelineHistoryPager(generationSession, () => {
    const recovered = generationEvents.map((event) => ({ ...event, leaf_id: generationLeaf }));
    marker(generationSession, 'group-later');
    return recovered;
  });
  assert.partialDeepStrictEqual(generationPager.sync(request(generationSession, { requestId: 'generation', leafId: generationLeaf }))[0], {
    type: 'reset',
    reason: 'branch_changed',
    leaf_id: generationSession.getLeafId(),
  });

  const branchSession = SessionManager.inMemory(process.cwd());
  const branchEvents = events(1, branchSession);
  const branchPager = new TimelineHistoryPager(branchSession, () => {
    marker(branchSession, 'group-later');
    return branchEvents;
  });
  assert.partialDeepStrictEqual(branchPager.sync(request(branchSession, { requestId: 'branch' }))[0], { type: 'reset', reason: 'branch_changed' });
});

test('恢复过程中替换 session 时 reset 到新 session 与 generation', () => {
  let sessionId = 'session-old';
  let leafId = null;
  const recoverySession = {
    getSessionId: () => sessionId,
    getLeafId: () => leafId,
    getBranch: () => [],
  };
  const recovered = { ...userEvent(recoverySession, 1, 'group-1'), leaf_id: null };
  const pager = new TimelineHistoryPager(recoverySession, () => {
    sessionId = 'session-new';
    leafId = 'generation-new';
    return [recovered];
  });

  assert.partialDeepStrictEqual(pager.sync({ requestId: 'replacement', targetChannelId: 'channel-1', leafId: recoverySession.getLeafId(), before: null })[0], {
    type: 'reset',
    target_channel_id: 'channel-1',
    session_id: 'session-new',
    leaf_id: 'generation-new',
    reason: 'session_replaced',
  });
});

test('大事件在协议字节预算内分片，重组后的内容不丢失', () => {
  const session = SessionManager.inMemory(process.cwd());
  marker(session, 'large-group');
  const largeEvent = userEvent(session, 1, 'large-group', 'x'.repeat(700 * 1024));
  const pager = new TimelineHistoryPager(session, () => [largeEvent]);
  const frames = pager.sync(request(session, { requestId: 'large' }));
  const fragments = frames.flatMap((frame) => (frame.type === 'session_history_chunk' ? frame.fragments : []));
  assert.ok(frames.length > 1);
  assert.ok(fragments.length > 10);
  assert.deepEqual(fragments.map((fragment) => fragment.index), [...Array(fragments.length).keys()]);
  assert.equal(fragments.at(-1)?.final, true);
  const parts = fragments.map(({ data_base64 }) => Buffer.from(data_base64, 'base64'));
  assert.ok(parts.every((part) => part.length <= MAX_FRAGMENT_DECODE_BYTES));
  assert.deepEqual(JSON.parse(Buffer.concat(parts).toString('utf8')), largeEvent);
  for (const frame of frames) {
    const encoded = encodeServerFrameV2(frame);
    assert.deepEqual(decodeServerFrameV2(encoded), frame);
    assert.ok(encoded.byteLength <= MAX_HISTORY_CHUNK_BYTES);
  }
});

test('80 条区间超过 32 MiB 时返回连续后缀并能继续取前缀', { timeout: 30_000 }, () => {
  const session = SessionManager.inMemory(process.cwd());
  const text = 'x'.repeat(1024 * 1024 - 2048);
  const recovered = Array.from({ length: 34 }, (_, index) => {
    marker(session, `group-${index}`);
    return userEvent(session, index + 1, `group-${index}`, text);
  });
  const leafId = session.getLeafId() ?? null;
  const scopedRecovered = recovered.map((event) => ({ ...event, leaf_id: leafId }));
  const pager = new TimelineHistoryPager(session, () => scopedRecovered);

  const first = pager.sync(request(session, { requestId: 'suffix' }));
  const ids = returnedFragmentIds(first);
  const oldestSeq = Number(ids[0]?.slice('event-'.length));
  assert.ok(oldestSeq > 1);
  assert.deepEqual(ids, Array.from({ length: 35 - oldestSeq }, (_, index) => `event-${oldestSeq + index}`));
  assert.partialDeepStrictEqual(finalChunk(first), { eos: false, next_before: oldestSeq });

  const remaining = pager.sync(request(session, { requestId: 'prefix', before: oldestSeq, limit: oldestSeq - 1 }));
  assert.deepEqual(returnedFragmentIds(remaining), Array.from({ length: oldestSeq - 1 }, (_, index) => `event-${index + 1}`));
  assert.partialDeepStrictEqual(finalChunk(remaining), { eos: true });
});

test('单条事件超过 32 MiB 窗口时返回 too_large', () => {
  const session = SessionManager.inMemory(process.cwd());
  marker(session, 'one-large-event');
  const block = 'x'.repeat(1024 * 1024);
  const event = {
    ...userEvent(session, 1, 'one-large-event'),
    blocks: Array.from({ length: 33 }, () => ({ type: 'text', text: block })),
  };
  assert.ok(new TextEncoder().encode(JSON.stringify(event)).byteLength > MAX_WINDOW_DECODE_BYTES);
  const pager = new TimelineHistoryPager(session, () => [event]);
  assert.partialDeepStrictEqual(pager.sync(request(session, { requestId: 'too-large' }))[0], { type: 'protocol_error', code: 'too_large' });
});
