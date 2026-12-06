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

test('精确数字区间可重复读取，同分支前移后仍接受较早的非空祖先', () => {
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
  const snapshotLeaf = session.getLeafId();
  recovered.forEach((event) => { event.leaf_id = snapshotLeaf; });
  assert.notEqual(range.leafId, snapshotLeaf);
  const frames = pager.sync({ ...range, requestId: 'range-after-append' });
  assert.deepEqual(frameEvents(frames).map((event) => event.event_seq), expected);
  assert.ok(frameEvents(frames).every((event) => event.leaf_id === snapshotLeaf));
  for (const frame of frames) {
    assert.partialDeepStrictEqual(decodeServerFrameV2(encodeServerFrameV2(frame)), {
      type: 'session_history_chunk',
      leaf_id: range.leafId,
    });
  }
});

test('空叶请求允许同分支线性追加，外层回显 null 而事件使用当前快照叶', () => {
  const session = SessionManager.inMemory(process.cwd());
  const pending = request(session);
  const recovered = events(1, session);
  assert.equal(pending.leafId, null);
  assert.notEqual(session.getLeafId(), null);
  const pager = new TimelineHistoryPager(session, () => recovered);
  const frames = pager.sync(pending);
  assert.deepEqual(frameEvents(frames), recovered);
  assert.partialDeepStrictEqual(decodeServerFrameV2(encodeServerFrameV2(finalChunk(frames))), {
    type: 'session_history_chunk', leaf_id: null, eos: true,
  });
  assert.ok(frameEvents(frames).every((event) => event.leaf_id === session.getLeafId()));
});

test('请求叶不在当前分支时仍 reset，且不执行历史恢复', () => {
  const session = SessionManager.inMemory(process.cwd());
  marker(session, 'root');
  const root = session.getLeafId();
  marker(session, 'old-branch');
  const pending = request(session);
  session.branch(root);
  marker(session, 'new-branch');
  assert.ok(!session.getBranch().some((entry) => entry.id === pending.leafId));
  const pager = new TimelineHistoryPager(session, () => assert.fail('跨分支请求不能恢复历史'));
  assert.partialDeepStrictEqual(pager.sync(pending)[0], {
    type: 'reset', reason: 'branch_changed', leaf_id: session.getLeafId(),
  });
});

test('初始作用域检查发现 session 替换时直接 reset', () => {
  let reads = 0;
  const session = {
    getSessionId: () => reads++ === 0 ? 'session-old' : 'session-new',
    getLeafId: () => null,
    getBranch: () => [],
  };
  const pager = new TimelineHistoryPager(session, () => assert.fail('会话替换后不能恢复历史'));
  assert.partialDeepStrictEqual(pager.sync({ requestId: 'initial-replacement', targetChannelId: 'channel-1', leafId: null, before: null })[0], {
    type: 'reset', reason: 'session_replaced', session_id: 'session-new', leaf_id: null,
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
    [{ ...base, event_seq: 1, leaf_id: null }],
  ];
  for (const [index, recovered] of cases.entries()) {
    const pager = new TimelineHistoryPager(session, () => recovered);
    assert.partialDeepStrictEqual(pager.sync(request(session, { requestId: `invalid-${index}` }))[0], { type: 'protocol_error', code: 'internal_error' });
  }
});

test('恢复期间线性追加或分支切换时仍隔离冻结快照', () => {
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
  const branchEvents = events(2, branchSession);
  const ancestor = branchSession.getBranch()[0].id;
  const branchPager = new TimelineHistoryPager(branchSession, () => {
    branchSession.branch(ancestor);
    marker(branchSession, 'new-branch');
    return branchEvents;
  });
  assert.partialDeepStrictEqual(branchPager.sync(request(branchSession, { requestId: 'branch' }))[0], { type: 'reset', reason: 'branch_changed' });
});

test('恢复期间叶未变但分支条目变化时仍 reset', () => {
  let ids = ['ancestor', 'leaf'];
  const session = {
    getSessionId: () => 'session',
    getLeafId: () => 'leaf',
    getBranch: () => ids.map((id) => ({ id })),
  };
  const recovered = userEvent(session, 1, 'group');
  const pager = new TimelineHistoryPager(session, () => {
    ids = ['other-ancestor', 'leaf'];
    return [recovered];
  });
  assert.partialDeepStrictEqual(pager.sync(request(session))[0], { type: 'reset', reason: 'branch_changed', leaf_id: 'leaf' });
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

test('当前叶、空叶和祖先请求的大事件均按回显作用域分片且不丢失内容', async (t) => {
  for (const scope of ['current', 'empty', 'ancestor']) await t.test(scope, () => {
    const session = SessionManager.inMemory(process.cwd());
    marker(session, 'ancestor');
    const ancestor = session.getLeafId();
    marker(session, 'large-group');
    const leafId = scope === 'empty' ? null : scope === 'ancestor' ? ancestor : session.getLeafId();
    const largeEvent = userEvent(session, 1, 'large-group', 'x'.repeat(700 * 1024));
    const pager = new TimelineHistoryPager(session, () => [largeEvent]);
    const frames = pager.sync(request(session, { requestId: 'large', leafId }));
    const fragments = frames.flatMap((frame) => (frame.type === 'session_history_chunk' ? frame.fragments : []));
    assert.ok(frames.length > 1);
    assert.ok(fragments.length > 10);
    assert.deepEqual(fragments.map((fragment) => fragment.index), [...Array(fragments.length).keys()]);
    assert.equal(fragments.at(-1)?.final, true);
    const parts = fragments.map(({ data_base64 }) => Buffer.from(data_base64, 'base64'));
    assert.ok(parts.every((part) => part.length <= MAX_FRAGMENT_DECODE_BYTES));
    assert.deepEqual(JSON.parse(Buffer.concat(parts).toString('utf8')), largeEvent);
    for (const frame of frames) {
      assert.equal(frame.type, 'session_history_chunk');
      assert.equal(frame.leaf_id, leafId);
      const encoded = encodeServerFrameV2(frame);
      assert.deepEqual(decodeServerFrameV2(encoded), frame);
      assert.ok(encoded.byteLength <= MAX_HISTORY_CHUNK_BYTES);
    }
  });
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
