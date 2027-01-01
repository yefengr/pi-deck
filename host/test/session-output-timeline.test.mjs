import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CONTROL_HISTORY_FRAGMENT_BYTES, CONTROL_VERSION } from '@pi-air/protocol/control';
import {
  ATTACHMENT_METADATA_TYPE, ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_PREVIEW_MAX_BYTES, attachmentDescriptorSchema,
  decodeServerFrameV2, encodeServerFrameV2, getUtf8ByteLengthV2, MAX_FRAGMENT_DECODE_BYTES, MAX_FRAME_BYTES,
  MAX_HISTORY_CHUNK_BYTES, MAX_TEXT_CHARS, parseTimelineEventV2, PROTOCOL_VERSION,
} from '@pi-air/protocol/session';
import { MAX_HISTORY_SNAPSHOT_BYTES } from '../dist/daemon/history-snapshot.js';
import { historyCursor, historyPage, projectHistory } from '../dist/daemon/worktree-history-page.js';
import { SessionOutput } from '../dist/worker/session-output.js';
import { attachmentDisplayBlocks } from '../dist/worker/timeline/attachment_content.js';
import { TimelineHistoryPager } from '../dist/worker/timeline/history.js';
import { systemTimelineEvent } from '../dist/worker/timeline/system_event.js';

const DIRECT_BYTES = 256 * 1024;
const EVENT_BYTES = 4 * 1024 * 1024;
const QUEUE_ITEMS = 128;
const scope = { session_id: '00000000-0000-4000-8000-000000000001', leaf_id: 'leaf' };
const version = { protocol_version: PROTOCOL_VERSION };
const eventBase = { ...scope, timestamp: 1 };
const JPEG = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAxAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAHAQEBAAAAAAAAAAAAAAAAAAAFBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAgAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AI4Av4p//9k=';

function jsonText(bytes) {
  const unit = '中"\u0000\\😀';
  const unitBytes = getUtf8ByteLengthV2(unit) - 2;
  return unit.repeat(Math.floor(bytes / unitBytes)) + 'a'.repeat(bytes % unitBytes);
}

function sizedEvent(eventId, bytes) {
  const event = { ...eventBase, event_id: eventId, event_seq: 1, kind: 'custom', truncated: false, payload: ['', ''] };
  const textBytes = bytes - getUtf8ByteLengthV2(event);
  const first = Math.floor(textBytes / 2);
  event.payload = [jsonText(first), jsonText(textBytes - first)];
  assert.equal(getUtf8ByteLengthV2(event), bytes);
  return event;
}

function smallFrame(id) {
  return { ...version, ...scope, type: 'timeline_partial', kind: 'assistant', status: 'delta', group_id: 'run', partial_id: id, delta: '继续' };
}

function jpegPreview() {
  const sample = Buffer.from(JPEG, 'base64');
  // 用 JPEG 注释段将真实样本补齐到 32 KiB，不靠超大描述符模拟大事件。
  const comment = Buffer.alloc(ATTACHMENT_PREVIEW_MAX_BYTES - sample.length);
  comment.writeUInt16BE(0xfffe);
  comment.writeUInt16BE(comment.length - 2, 2);
  const jpeg = Buffer.concat([sample.subarray(0, 2), comment, sample.subarray(2)]);
  return { mime_type: 'image/jpeg', data: jpeg.toString('base64'), byte_length: jpeg.length, width: 16, height: 8 };
}

function attachmentEvents(withMaxText) {
  const preview = jpegPreview();
  const sha256 = createHash('sha256').update(Buffer.from(preview.data, 'base64')).digest('hex');
  // 不随当前协议旧件数上限缩小用例；逐件走正式 descriptor schema，不改批量准入。
  const attachments = Array.from({ length: 20 }, (_, i) => attachmentDescriptorSchema.parse({
    attachment_id: `attachment-${i}`, file_name: `第 ${i + 1} 张图片.jpg`, mime_type: 'image/jpeg',
    byte_length: preview.byte_length, sha256, preview,
  }));
  const request = { ...version, ...scope, id: 'request', channel_id: 'channel', type: 'user_message', client_request_id: 'request',
    text: '', attachment_ids: attachments.map(file => file.attachment_id) };
  const text = withMaxText ? jsonText(MAX_FRAME_BYTES - getUtf8ByteLengthV2(request)) : '';
  assert.ok(text.length <= MAX_TEXT_CHARS);
  if (withMaxText) assert.equal(getUtf8ByteLengthV2({ ...request, text }), MAX_FRAME_BYTES);
  const data = { version: 1, client_request_id: request.client_request_id, sender_ref: 'sender', attachments, text };
  const manager = { getSessionId: () => scope.session_id, getLeafId: () => scope.leaf_id, getBranch: () => [{ id: scope.leaf_id }] };
  function custom(id, seq, customType, entryData) {
    return { ...systemTimelineEvent({ id, type: 'custom', customType, data: entryData }, manager, eventBase.timestamp), event_seq: seq };
  }
  const metadata = custom('metadata', 1, ATTACHMENT_METADATA_TYPE, data);
  const binding = custom('binding', 2, ATTACHMENT_MESSAGE_TYPE, {
    version: 1, client_request_id: data.client_request_id, sender_ref: data.sender_ref, message_id: 'message',
  });
  const user = { ...eventBase, event_id: 'message', event_seq: 3, group_id: 'run', kind: 'user', message_id: 'message',
    blocks: attachmentDisplayBlocks(data), origin: 'pwa', sender_ref: data.sender_ref, delivery: 'normal', status: 'committed' };
  return { manager, events: [metadata, binding, user] };
}

function assertFragments(event, parts, partBytes = MAX_FRAGMENT_DECODE_BYTES) {
  const bytes = getUtf8ByteLengthV2(event);
  assert.equal(parts.length, Math.ceil(bytes / partBytes));
  const raw = parts.map((part, index) => {
    assert.equal(part.event_id, event.event_id);
    assert.equal(part.index, index);
    assert.equal(part.final, index === parts.length - 1);
    const decoded = Buffer.from(part.data_base64, 'base64');
    assert.equal(decoded.length, Math.min(partBytes, bytes - index * partBytes));
    return decoded;
  });
  assert.deepEqual(parseTimelineEventV2(Buffer.concat(raw)), event);
}

for (const withMaxText of [false, true]) {
  const label = withMaxText ? '2 MiB 编码正文' : '空正文';
  test(`20 份 32 KiB 缩略图与${label}实时 FIFO：分片逐次等 ACK，flush 等最后一片`, async () => {
    const { events: [metadata, binding, user] } = attachmentEvents(withMaxText);
    const emitted = [];
    const first = Promise.withResolvers();
    const last = Promise.withResolvers();
    const lastStarted = Promise.withResolvers();
    const tail = smallFrame('tail');
    const lastFragmented = withMaxText ? user : metadata;
    const output = new SessionOutput(frame => {
      emitted.push(decodeServerFrameV2(encodeServerFrameV2(frame)));
      if (emitted.length === 1) return first.promise;
      if (frame.event_id === lastFragmented.event_id && frame.final) {
        lastStarted.resolve();
        return last.promise;
      }
      return Promise.resolve(true);
    }, () => assert.fail('一条合法消息不应触发重同步'));
    for (const event of [metadata, binding, user]) output.timeline(event);
    output.output(tail);
    assert.equal(emitted.length, 1);
    let flushed = false;
    const settle = output.flush().then(result => { flushed = true; return result; });
    first.resolve(true);
    await Promise.race([lastStarted.promise, settle.then(() => assert.fail('最后一片未发送就结束了'))]);
    assert.equal(flushed, false);
    assert.equal(emitted.some(frame => frame.type === tail.type && frame.partial_id === tail.partial_id), false);
    last.resolve(true);
    assert.equal(await settle, true);

    const ordered = emitted.slice();
    const lead = ordered.splice(0, Math.ceil(getUtf8ByteLengthV2(metadata) / MAX_FRAGMENT_DECODE_BYTES));
    assert.ok(lead.every(frame => frame.type === 'timeline_event_fragment' && frame.session_id === scope.session_id && frame.leaf_id === scope.leaf_id));
    assertFragments(metadata, lead);
    assert.deepEqual(ordered.shift()?.event, binding);
    if (withMaxText) {
      const body = ordered.splice(0, ordered.length - 1);
      assert.ok(body.every(frame => frame.type === 'timeline_event_fragment' && frame.session_id === scope.session_id && frame.leaf_id === scope.leaf_id));
      assertFragments(user, body);
    } else assert.deepEqual(ordered.shift()?.event, user);
    assert.deepEqual(ordered, [tail]);
  });
}

test('同一条 20 件消息可用原历史窗口分片重新投影，无需加大单帧', () => {
  const { manager, events: [metadata, binding, user] } = attachmentEvents(true);
  const history = new TimelineHistoryPager(manager, () => [metadata, binding, user]);
  const frames = history.sync({ requestId: 'sync', targetChannelId: 'channel', leafId: scope.leaf_id, before: null });
  const chunks = frames.map((frame, index) => {
    const wire = encodeServerFrameV2(frame);
    assert.ok(wire.byteLength <= MAX_HISTORY_CHUNK_BYTES);
    const chunk = decodeServerFrameV2(wire);
    assert.equal(chunk.type, 'session_history_chunk');
    assert.equal(chunk.chunk_index, index);
    assert.equal(chunk.in_reply_to, 'sync');
    assert.equal(chunk.final_chunk, index === frames.length - 1);
    return chunk;
  });
  assert.equal(chunks.at(-1)?.eos, true);
  assert.deepEqual(chunks.flatMap(chunk => chunk.events), [binding]);
  const parts = chunks.flatMap(chunk => chunk.fragments);
  for (const event of [metadata, user]) assertFragments(event, parts.filter(part => part.event_id === event.event_id));
});

test('停机 Control 历史用原单片预算与游标逐页重组 20 件消息', () => {
  const { events } = attachmentEvents(true);
  const snapshot = 'a'.repeat(24);
  const request = { control_version: CONTROL_VERSION, type: 'read_session_history', request_id: 'sync', channel_id: 'channel',
    slot_id: '00000000-0000-4000-8000-000000000002', session_id: scope.session_id };
  const projection = projectHistory(request, snapshot, scope.leaf_id, events, MAX_HISTORY_SNAPSHOT_BYTES);
  for (const event of events) {
    const parts = [];
    let page = historyPage({ ...request, anchor_seq: event.event_seq }, snapshot, projection);
    const maxPages = Math.ceil(getUtf8ByteLengthV2(event) / CONTROL_HISTORY_FRAGMENT_BYTES);
    const expectFragment = event.kind === 'user' || event.payload.custom_type === ATTACHMENT_METADATA_TYPE;
    if (!expectFragment) {
      assert.deepEqual(page.events, [event]);
      continue;
    }
    for (;;) {
      assert.ok(parts.length < maxPages);
      assert.deepEqual(page.events, []);
      assert.equal(page.start_seq, event.event_seq);
      assert.equal(page.fragments.length, 1);
      parts.push(page.fragments[0]);
      if (!page.fragment_cursor) break;
      page = historyPage(request, snapshot, projection, historyCursor(page.fragment_cursor));
    }
    assertFragments(event, parts, CONTROL_HISTORY_FRAGMENT_BYTES);
  }
});

test('256 KiB 含边界直发，再多 1 字节用原 50 KiB 分片', async () => {
  const direct = sizedEvent('direct', DIRECT_BYTES);
  const over = sizedEvent('over', DIRECT_BYTES + 1);
  const frames = [];
  const output = new SessionOutput(async frame => { frames.push(frame); return true; });
  output.timeline(direct);
  output.timeline(over);
  assert.equal(await output.flush(), true);
  assert.deepEqual(frames.shift(), { ...version, ...scope, type: 'timeline_event', event: direct });
  assert.ok(frames.every(frame => frame.type === 'timeline_event_fragment'));
  assertFragments(over, frames);
});

test('8 MiB 原始限额独立于普通帧：最后一片 ACK 前占用，ACK 后归还', async () => {
  const first = sizedEvent('first', EVENT_BYTES);
  const second = { ...first, event_id: 'other' };
  for (const overflow of [false, true]) {
    const held = Promise.withResolvers();
    const finalStarted = Promise.withResolvers();
    const sent = [];
    const tail = smallFrame('tail');
    let overflows = 0;
    const output = new SessionOutput(frame => {
      sent.push(frame.type === 'timeline_event_fragment' ? [frame.event_id, frame.final] : frame);
      if (frame.event_id === first.event_id && frame.final) {
        finalStarted.resolve();
        return held.promise;
      }
      return Promise.resolve(true);
    }, () => { overflows += 1; });
    output.timeline(first);
    output.timeline(second);
    output.output(tail);
    const flushed = output.flush();
    await Promise.race([finalStarted.promise, flushed.then(() => assert.fail('4 MiB 单件或 8 MiB 合计的合法边界被拒绝'))]);
    assert.equal(overflows, 0);
    if (!overflow) {
      held.resolve(true);
      await Promise.resolve();
    }
    output.timeline({ ...first, event_id: 'third' });
    assert.equal(overflows, overflow ? 1 : 0);
    held.resolve(true);
    assert.equal(await flushed, !overflow);
    assert.deepEqual(sent.filter(frame => !Array.isArray(frame) || frame[1]),
      overflow ? [['first', true]] : [['first', true], ['other', true], tail, ['third', true]]);
  }
});

test('单事件超 4 MiB（JSON UTF-8）或游标挤满 128 项时走原重同步回退', async () => {
  const oversized = sizedEvent('oversized', EVENT_BYTES + 1);
  const cursor = sizedEvent('cursor', DIRECT_BYTES + 1);
  for (const large of [true, false]) {
    const held = Promise.withResolvers();
    const sent = [];
    let overflows = 0;
    const output = new SessionOutput(frame => { sent.push(frame); return held.promise; }, () => { overflows += 1; });
    if (large) output.timeline(oversized);
    else {
      output.timeline(cursor);
      for (let i = 1; i < QUEUE_ITEMS; i++) output.output(smallFrame(`wait-${i}`));
      assert.equal(overflows, 0);
      output.timeline(cursor);
    }
    assert.equal(overflows, 1);
    held.resolve(true);
    assert.equal(await output.flush(), false);
    assert.equal(sent.length, large ? 0 : 1);
  }
});

test('emit 同步追加普通帧时不能开第二个 drain 越过游标', async () => {
  const event = sizedEvent('cursor', DIRECT_BYTES + 1);
  const tail = smallFrame('tail');
  const held = Promise.withResolvers();
  const sent = [];
  const output = new SessionOutput(frame => {
    sent.push(frame);
    if (sent.length === 1) {
      output.output(tail);
      return held.promise;
    }
    return Promise.resolve(true);
  });
  output.timeline(event);
  assert.equal(sent.length, 1);
  held.resolve(true);
  assert.equal(await output.flush(), true);
  assert.deepEqual(sent.pop(), tail);
  assertFragments(event, sent);
});

test('stop、下游拒绝/异常和分片编码失败都不再发送后续游标', async () => {
  const event = sizedEvent('cursor', DIRECT_BYTES + 1);
  for (const mode of ['stop', 'false', 'reject', 'throw', 'encode']) {
    const held = Promise.withResolvers();
    const sent = [];
    const output = new SessionOutput(frame => {
      sent.push(frame);
      if (mode === 'throw') throw new Error('emit failed');
      return held.promise;
    }, () => assert.fail('发送取消或失败不冒充队列溢出'));
    output.timeline(mode === 'encode' ? { ...event, event_id: '' } : event);
    output.timeline({ ...event, event_id: 'queued' });
    output.output(smallFrame('tail'));
    if (mode === 'stop') output.stop();
    if (mode === 'reject') held.reject(new Error('emit failed'));
    else held.resolve(mode !== 'false');
    assert.equal(await output.flush(), false);
    assert.equal(sent.length, mode === 'encode' ? 0 : 1);
    output.timeline(event);
    assert.equal(sent.length, mode === 'encode' ? 0 : 1);
  }
});
