import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { decodeServerFrameV2, encodeServerFrameV2, TOOL_DETAIL_LEASE_MS } from '@pi-deck/protocol/session';
import { PushQueue } from '../dist/worker/push-queue.js';
import { ToolDetailService } from '../dist/worker/timeline/tool_detail_service.js';
import { toolDetailStore } from '../dist/worker/timeline/tool_detail_store.js';

const ref = { call_entry_id: 'entry', tool_call_id: 'call' };
const request = (id = 'open', channelId = 'channel') => ({ protocol_version: 2, type: 'tool_details_open', id,
  channel_id: channelId, session_id: 'session', leaf_id: 'leaf', group_id: 'group', tool_ref: ref });
const detail = (text, source = 'preview') => ({ tool_ref: ref, tool: 'read', source,
  status: source === 'session' ? 'complete' : 'running', args: { path: 'synthetic.txt' },
  result: [{ type: 'text', text }], limited: source !== 'session' });
const saved = (text) => ({ content: detail(text, 'session') });
const runtime = (key, details) => ({ detailKey: () => key, details: () => details() });

async function waitFor(condition, timeout = 2000) {
  const until = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= until) throw new Error('condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fragmentBytes(frames) {
  assert.ok(frames.length > 0);
  const parts = frames.map((frame, index) => {
    assert.equal(frame.type, 'tool_details_chunk');
    assert.equal(frame.index, index);
    assert.deepEqual(decodeServerFrameV2(encodeServerFrameV2(frame)), frame);
    const part = Buffer.from(frame.data_base64, 'base64');
    assert.ok(part.length <= 50 * 1024);
    return part;
  });
  return Buffer.concat(parts);
}

test('saved 详情超过 600 KiB 时逐块完整送达并给出真实大小与摘要', async (t) => {
  const payload = 'saved-detail-payload\n'.repeat(40_000);
  const key = `tool-detail:${randomUUID()}`;
  const service = new ToolDetailService(runtime(key, () => saved(payload)), () => true, async () => true);
  t.after(() => service.dispose());
  const baseline = toolDetailStore.stats.subscriptions;
  const frames = [];
  assert.equal(await service.open(request(), async (frame) => { frames.push(frame); return true; }), undefined);
  assert.equal(toolDetailStore.stats.subscriptions, baseline);

  assert.ok(frames.length > 1);
  const bytes = fragmentBytes(frames);
  assert.ok(bytes.length > 600 * 1024);
  const final = frames.at(-1);
  assert.equal(final.final, true);
  assert.equal(final.total_bytes, bytes.length);
  assert.equal(final.sha256, createHash('sha256').update(bytes).digest('hex'));
  const content = JSON.parse(bytes.toString('utf8'));
  assert.equal(content.source, 'session');
  assert.equal(content.result[0].text, payload);
});

test('初始快照逐块等待 ACK，不受实时订阅租约截断', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const key = `tool-detail:${randomUUID()}`;
  const payload = 'ack-gated '.repeat(20_000);
  const service = new ToolDetailService(runtime(key, () => saved(payload)), () => true, async () => true);
  t.after(() => service.dispose());
  const frames = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const opened = service.open(request(), async (frame) => {
    frames.push(frame);
    if (frames.length === 1) await gate;
    return true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(frames.length, 1);
  t.mock.timers.tick(TOOL_DETAIL_LEASE_MS);
  release();
  assert.equal(await opened, undefined);
  assert.ok(frames.length > 1);
  fragmentBytes(frames);
});

test('初始快照在部分分片后拒收时返回 busy 并释放订阅', async (t) => {
  const key = `tool-detail:${randomUUID()}`;
  const service = new ToolDetailService(runtime(key, () => saved('reject-after-fragments '.repeat(20_000))), () => true, async () => true);
  t.after(() => service.dispose());
  const baseline = toolDetailStore.stats.subscriptions;
  const frames = [];
  const result = await service.open(request(), async (frame) => { frames.push(frame); return frames.length < 2; });
  assert.equal(frames.length, 2);
  assert.equal(frames[0].type, 'tool_details_chunk');
  assert.equal(result?.type, 'tool_details_error');
  assert.deepEqual({ code: result.code, terminal: result.terminal, retryable: result.retryable },
    { code: 'busy', terminal: true, retryable: true });
  assert.equal(result.in_reply_to, 'open');
  assert.equal(toolDetailStore.stats.subscriptions, baseline);

  const thrown = await service.open(request('thrown'), async (frame) => {
    if (frame.type === 'tool_details_chunk') throw new Error('output closed');
    return true;
  });
  assert.equal(thrown?.type, 'tool_details_error');
  assert.equal(thrown.code, 'busy');
  assert.equal(thrown.terminal, true);
  assert.equal(thrown.retryable, true);
  assert.equal(toolDetailStore.stats.subscriptions, baseline);
});

test('同通道重新打开后不再推送旧快照的剩余分片', async (t) => {
  const key = `tool-detail:${randomUUID()}`;
  const payload = 'stale-replacement '.repeat(20_000);
  const service = new ToolDetailService(runtime(key, () => saved(payload)), () => true, async () => true);
  t.after(() => service.dispose());
  const oldFrames = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const oldOpen = service.open(request('old'), async (frame) => {
    oldFrames.push(frame);
    if (oldFrames.length === 1) await gate;
    return false;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(oldFrames.length, 1);
  const newFrames = [];
  assert.equal(await service.open(request('new'), async (frame) => { newFrames.push(frame); return true; }), undefined);
  assert.ok(newFrames.length > 1);
  release();
  assert.equal(await oldOpen, undefined);
  assert.equal(oldFrames.length, 1);
  fragmentBytes(newFrames);
});

test('普通 PushQueue 已满时，实时工具详情仍能送出终态 busy', async (t) => {
  const key = `tool-detail:${randomUUID()}`;
  const sent = [];
  const queue = new PushQueue(async (message) => { sent.push(message); });
  const owner = 'owner';
  const preview = detail('live preview');
  const service = new ToolDetailService(runtime(key, () => ({ content: preview })), () => true,
    (frame) => queue.output(owner, frame));
  t.after(() => { service.dispose(); queue.dispose(); toolDetailStore.remove(key); });
  const pong = { protocol_version: 2, type: 'pong', target_channel_id: 'channel', in_reply_to: 'ping' };
  const pending = Array.from({ length: 49 }, () => queue.output(owner, pong));
  assert.equal(await queue.output(owner, pong), false, 'regular push queue must be at capacity');
  const baseline = toolDetailStore.stats.subscriptions;
  await service.open(request(), async () => true);
  toolDetailStore.put(key, preview);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1, 'terminal reports do not bypass the in-flight ACK');
  queue.acknowledge(sent[0].id, false);
  assert.deepEqual(await Promise.all(pending), Array(49).fill(false));
  const busy = decodeServerFrameV2(Buffer.from(sent[1].ct, 'base64'));
  assert.equal(busy.type, 'tool_details_error');
  assert.equal(busy.code, 'busy');
  assert.equal(busy.terminal, true);
  assert.equal(busy.retryable, true);
  queue.acknowledge(sent[1].id, true);
  await waitFor(() => toolDetailStore.stats.subscriptions === baseline);
});

test('实时快照逐块等待推送 ACK，拒收后只向本通道发送终态 busy', async (t) => {
  const key = `tool-detail:${randomUUID()}`;
  const preview = detail('live-update '.repeat(11_000));
  const runtimeState = runtime(key, () => ({ content: preview }));
  const pushed = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const service = new ToolDetailService(runtimeState, () => true, async (frame) => {
    pushed.push(frame);
    if (pushed.length === 1) await gate;
    return true;
  });
  t.after(() => { service.dispose(); toolDetailStore.remove(key); });
  await service.open(request(), async (frame) => frame.type === 'tool_details_chunk');
  toolDetailStore.put(key, preview);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].revision, 2);
  release();
  await waitFor(() => pushed.length >= 2);
  assert.equal(pushed[1].revision, 2);

  const refusalKey = `tool-detail:${randomUUID()}`;
  const refusalPushed = [];
  let calls = 0;
  const refusal = new ToolDetailService(runtime(refusalKey, () => ({ content: preview })), () => true, async (frame) => {
    refusalPushed.push(frame);
    calls += 1;
    return calls === 1;
  });
  t.after(() => { refusal.dispose(); toolDetailStore.remove(refusalKey); });
  const baseline = toolDetailStore.stats.subscriptions;
  await refusal.open(request('live-refusal'), async (frame) => frame.type === 'tool_details_chunk');
  toolDetailStore.put(refusalKey, preview);
  await waitFor(() => refusalPushed.length >= 3);
  assert.equal(refusalPushed[0].type, 'tool_details_chunk');
  assert.equal(refusalPushed[1].type, 'tool_details_chunk');
  assert.equal(refusalPushed[1].index, 1);
  assert.equal(refusalPushed[2].type, 'tool_details_error');
  assert.deepEqual({ code: refusalPushed[2].code, terminal: refusalPushed[2].terminal, retryable: refusalPushed[2].retryable },
    { code: 'busy', terminal: true, retryable: true });
  await waitFor(() => toolDetailStore.stats.subscriptions === baseline);
  toolDetailStore.put(refusalKey, preview);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(refusalPushed.length, 3);
});
