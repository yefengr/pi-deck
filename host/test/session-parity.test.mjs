import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { decodeServerFrameV2 } from '@pi-deck/protocol/session';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

const TIMELINE_MARKER = 'pi-reach:timeline-v2';
const extension = `export default (pi) => {
  pi.on('input', (event) => {
    if (event.text === 'transform fixture') return { action: 'transform', text: 'transformed fixture' };
    if (event.text === 'consume fixture') return { action: 'handled' };
    return { action: 'continue' };
  });
  pi.registerCommand('fixture-only', { description: 'isolated command', handler: async () => {} });
  pi.on('session_before_compact', (event) => ({ compaction: { summary: 'synthetic compact summary',
    firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } }));
};`;

function inner(packet) {
  return packet.type === 'route' && packet.purpose === 'session' ? decodeServerFrameV2(Buffer.from(packet.ct, 'base64')) : null;
}

async function world(t, settings = { compaction: { enabled: false, keepRecentTokens: 64 } }, seed = () => {}) {
  const f = await fixture(t, { extension });
  seed(f);
  const project = await f.cli('project', 'add', f.project);
  const config = join(f.agentDir, 'settings.json');
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), ...settings }));
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const p = await pair(f, owner);
  await subscribe(owner, f.device);
  const start = await control(owner, f, p.generation, 'start_slot', { project_id: project.project_id });
  return { f, owner, generation: p.generation, slot: start.slot };
}

async function readHistory(owner, f, slot, leafId, { channelId = 'healthy', allowBranchChange = false } = {}) {
  const request = sessionFrame(slot, 'session_sync', { channel_id: channelId, leaf_id: leafId, before: null });
  const events = [];
  await session(owner, f, slot, request, { awaitResult: false });
  for (let index = 0; index < 20; index++) {
    const result = inner(await owner.next((packet) => {
      const frame = inner(packet);
      if (frame?.target_channel_id !== channelId || packet.target.endpoint_id !== slot.slot_id ||
        packet.target.runtime_instance_id !== slot.runtime_instance_id) return false;
      // reset 只声明会话/通道，不一定带 in_reply_to，不能当作遗失的响应一直等。
      return frame.in_reply_to === request.id || (frame.type === 'reset' && frame.session_id === slot.session_id);
    }));
    if (result.type === 'reset') {
      if (allowBranchChange && index === 0 && result.reason === 'branch_changed') return undefined;
      assert.fail(`unexpected history reset: ${result.reason}`);
    }
    assert.equal(result.type, 'session_history_chunk');
    assert.equal(result.chunk_index, index);
    events.push(...result.events);
    if (result.final_chunk) return { events, result };
  }
  assert.fail('missing terminal history response');
}

async function submit(owner, f, slot, request) {
  const first = await session(owner, f, slot, request);
  assert.equal(first.status, 'received');
  return inner(await owner.next((packet) => inner(packet)?.in_reply_to === request.id, 8000));
}

async function waitPush(owner, match, timeout = 8000) {
  return inner(await owner.next((packet) => {
    const frame = inner(packet);
    return frame !== null && match(frame);
  }, timeout));
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n');
}

function nativeManager(f, slot) {
  const stored = f.state().slots.find((entry) => entry.slot_id === slot.slot_id);
  assert.ok(stored?.sessionPath);
  return { stored, manager: SessionManager.open(stored.sessionPath) };
}

function nativeUserAfterMarker(manager, markerId) {
  const branch = manager.getBranch();
  const index = branch.findIndex((entry) => entry.id === markerId);
  assert.ok(index >= 0, 'native timeline marker must exist');
  const next = branch.slice(index + 1).find((entry) => entry.type !== 'custom' || entry.customType === TIMELINE_MARKER);
  assert.ok(next, 'native marker must be followed by its message');
  return next;
}

test('真实 Worker 展开本地 /skill:，扩展命令不冒报正式提交', async (t) => {
  const { f, owner, slot } = await world(t, undefined, ({ agentDir }) => {
    const skill = join(agentDir, 'skills', 'deck-fixture');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: deck-fixture\ndescription: Isolated Deck test skill.\n---\nAccept only the synthetic skill marker.\n');
  });
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const request = (text, leaf) => sessionFrame(slot, 'user_message', { text, leaf_id: leaf, client_request_id: randomUUID() });
  const slash = await submit(owner, f, slot, request('/fixture-only', ready.leaf_id));
  assert.equal(slash.status, 'handled');
  assert.equal(slash.message_id, undefined);
  assert.equal(f.inputs.length, 0);
  const skill = await submit(owner, f, slot, request('/skill:deck-fixture synthetic-arg', ready.leaf_id));
  assert.equal(skill.status, 'committed');
  const end = await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === skill.group_id);
  assert.match(f.inputs[0].text, /Accept only the synthetic skill marker/);
  assert.match(f.inputs[0].text, /synthetic-arg/);
  const { events } = await readHistory(owner, f, slot, end.leaf_id);
  assert.deepEqual(events.filter((event) => event.kind === 'user').map((event) => event.event_id), [skill.message_id]);
});

test('真实 Worker 排队插入通过 queued_message_steer 提交并保留 ID、改写与原生证据', { timeout: 30_000 }, async (t) => {
  const { f, owner, generation, slot } = await world(t);
  let ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  assert.equal(ready.type, 'session_ready');
  assert.equal(ready.head_seq, 0);

  // 真实模型连接被扣住，Worker 处于真实 streaming 状态，第二个用户消息才进入 Worker 自有队列。
  const active = sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, text: 'fixture-hold', client_request_id: randomUUID() });
  assert.equal((await session(owner, f, slot, active)).status, 'received');
  const held = await eventually(() => f.inputs.find((input) => input.release));
  assert.ok(held);

  const queuedText = 'transform fixture';
  const queuedId = randomUUID();
  const queued = sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, text: queuedText, client_request_id: queuedId });
  assert.equal((await session(owner, f, slot, queued)).status, 'received');
  const queuedState = await waitPush(owner, (frame) => frame.type === 'queued_message_state' &&
    frame.items.some((item) => item.id === queuedId));
  const queuedItem = queuedState.items.find((item) => item.id === queuedId);
  assert.equal(queuedItem.editable, true);
  assert.equal(queuedItem.text, queuedText);

  const steerRequest = sessionFrame(slot, 'queued_message_steer', { leaf_id: ready.leaf_id, target_id: queuedId });
  const steerResult = await session(owner, f, slot, steerRequest);
  assert.equal(steerResult.type, 'user_message_status');
  assert.equal(steerResult.client_request_id, queuedId);
  // 已捕获原生排队对象时 Worker 立即答复 accepted；没有可证明对象时保守保持 unknown。
  assert.ok(['accepted', 'unknown_delivery'].includes(steerResult.status), `unexpected steer status: ${steerResult.status}`);
  assert.equal(steerResult.message_id, undefined);

  held.release();
  const committed = await waitPush(owner, (frame) => frame.type === 'user_message_status' &&
    frame.client_request_id === queuedId && frame.status !== 'received', 10_000);
  if (steerResult.status === 'accepted') assert.equal(committed.status, 'committed', 'accepted insert must be backed by a committed receipt');
  if (committed.status !== 'committed') {
    assert.equal(committed.status, 'unknown_delivery');
    return; // 没有可证明的原生对象时不能让测试伪称已提交。
  }
  assert.equal(typeof committed.message_id, 'string');
  const messageId = committed.message_id;

  const wired = await eventually(() => f.inputs.find((input) => input.text.includes('transformed fixture')));
  assert.ok(wired, 'steered text must reach the real model');
  assert.ok(!wired.text.includes('"transform fixture"'));

  ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const history = await readHistory(owner, f, slot, ready.leaf_id);
  const user = history.events.find((event) => event.kind === 'user' && event.event_id === messageId);
  assert.ok(user, 'committed message id must be the formal user event id');
  assert.equal(user.delivery, 'queued');
  assert.equal(user.origin, 'pwa');
  assert.equal(user.sender_ref, ready.self_sender_ref);
  assert.deepEqual(user.blocks.map((block) => block.text), ['transformed fixture']);

  const receipt = await session(owner, f, slot, sessionFrame(slot, 'user_message_status_request', {
    leaf_id: ready.leaf_id, client_request_id: queuedId,
  }));
  assert.equal(receipt.status, 'committed');
  assert.equal(receipt.message_id, messageId);

  await control(owner, f, generation, 'stop_slot', { slot_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id });
  const { stored, manager } = nativeManager(f, slot);
  const marker = manager.getEntry(messageId);
  assert.equal(marker?.type, 'custom');
  assert.equal(marker.customType, TIMELINE_MARKER);
  assert.equal(marker.data.kind, 'user');
  assert.equal(marker.data.origin, 'pwa');
  assert.equal(marker.data.delivery, 'queued');
  assert.equal(marker.data.sender_ref, ready.self_sender_ref);
  const native = nativeUserAfterMarker(manager, messageId);
  assert.equal(native.type, 'message');
  assert.equal(native.message.role, 'user');
  assert.equal(textOfContent(native.message.content), 'transformed fixture');
  assert.ok(readFileSync(stored.sessionPath, 'utf8').includes(messageId));

  const { slot: resumed } = await control(owner, f, generation, 'resume_slot', { slot_id: slot.slot_id, session_id: slot.session_id });
  const resumedReady = await session(owner, f, resumed, sessionFrame(resumed, 'session_hello', { tool_details: 1 }));
  const restored = await readHistory(owner, f, resumed, resumedReady.leaf_id);
  assert.deepEqual(restored.events, history.events);
  const recovered = await session(owner, f, resumed, sessionFrame(resumed, 'user_message_status_request', {
    leaf_id: resumedReady.leaf_id, client_request_id: queuedId,
  }));
  assert.equal(recovered.status, 'committed');
  assert.equal(recovered.message_id, messageId);
  assert.equal(f.inputs.length, 2);
});

test('真实 Worker 遇到上下文溢出时压缩并重试原轮，不重复提交用户消息', async (t) => {
  const { f, owner, slot } = await world(t, { compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 64 } });
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const send = (leaf_id, text, client_request_id) => submit(owner, f, slot,
    sessionFrame(slot, 'user_message', { leaf_id, text, client_request_id }));
  const first = await send(ready.leaf_id, 'synthetic old history', randomUUID());
  assert.equal(first.status, 'committed');
  const id = randomUUID();
  const input = `fixture-overflow ${'synthetic history '.repeat(100)}`;
  const retried = await send(first.leaf_id, input, id);
  assert.equal(retried.status, 'committed');
  for (const status of ['running', 'completed']) {
    await waitPush(owner, (frame) => frame.type === 'compaction_activity' && frame.reason === 'overflow' && frame.status === status);
  }
  await eventually(() => f.inputs.length >= 3);
  assert.equal(f.inputs.length, 3);
  assert.match(f.inputs[1].text, /fixture-overflow/);
  assert.match(f.inputs[2].text, /synthetic compact summary/);
  await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === retried.group_id);
  const update = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const { events } = await readHistory(owner, f, slot, update.leaf_id);
  assert.deepEqual(events.filter((event) => event.kind === 'user').map((event) => event.event_id), [first.message_id, retried.message_id]);
  assert.ok(events.some((event) => event.kind === 'compaction' && event.payload.summary === 'synthetic compact summary'));
  assert.equal(events.filter((event) => event.kind === 'run_end' && event.group_id === retried.group_id).length, 1);
});

async function compactionStep(label, action) {
  try { return await action(); }
  catch (cause) { throw new Error(`threshold compaction: ${label}`, { cause }); }
}

async function readHistoryAfterTurn(owner, f, slot, groupId) {
  await waitPush(owner, (frame) => frame.type === 'timeline_event' &&
    frame.event.kind === 'run_end' && frame.event.group_id === groupId);
  const channelId = 'threshold-history';
  const maxSnapshots = 3;
  for (let index = 0; index < maxSnapshots; index++) {
    const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { channel_id: channelId, tool_details: 1 }));
    assert.equal(ready.type, 'session_ready');
    // run_end 之后 SDK 仍可能追加压缩条目；只在明确的 branch_changed 响应下重新握手。
    const history = await readHistory(owner, f, slot, ready.leaf_id, { channelId, allowBranchChange: true });
    if (history) return history;
  }
  assert.fail('history head kept changing after run_end');
}

test('自动阈值压缩经真实 Worker 推送原生条目并在重启后恢复', { timeout: 40_000 }, async (t) => {
  const { f, owner, generation, slot } = await compactionStep('start worker', () => world(t, {
    compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 64 },
  }));
  let ready = await compactionStep('open session', () =>
    session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 })));
  assert.equal(ready.type, 'session_ready');

  const firstId = randomUUID();
  const first = await compactionStep('first commit receipt', () => submit(owner, f, slot, sessionFrame(slot, 'user_message', {
    leaf_id: ready.leaf_id, text: 'small threshold fixture', client_request_id: firstId,
  })));
  assert.equal(first.status, 'committed');
  // committed 只证明用户消息已落盘；等首轮真正结束，再提交触发压缩的第二轮。
  await compactionStep('first run end', () => waitPush(owner, (frame) => frame.type === 'timeline_event' &&
    frame.event.kind === 'run_end' && frame.event.group_id === first.group_id));
  ready = await compactionStep('sync leaf after first run', () =>
    session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 })));
  assert.equal(ready.type, 'session_ready');

  // 第二个用户跨度足够长，keepRecentTokens 无法覆盖它；自动阈值压缩才会留下可摘要的旧跨度。
  const secondId = randomUUID();
  const second = await compactionStep('second commit receipt', () => submit(owner, f, slot, sessionFrame(slot, 'user_message', {
    leaf_id: ready.leaf_id, text: `threshold context ${'synthetic compaction payload '.repeat(100)}`, client_request_id: secondId,
  })));
  assert.equal(second.status, 'committed');

  const running = await compactionStep('running push', () => waitPush(owner, (frame) => frame.type === 'compaction_activity' &&
    frame.status === 'running' && frame.reason === 'threshold', 12_000));
  assert.equal(running.reason, 'threshold');
  const completed = await compactionStep('completion push', () => waitPush(owner, (frame) => frame.type === 'compaction_activity' &&
    frame.status === 'completed' && frame.reason === 'threshold', 12_000));
  assert.equal(completed.reason, 'threshold');
  const formal = await compactionStep('native compaction push', () => waitPush(owner, (frame) => frame.type === 'timeline_event' &&
    frame.event.kind === 'compaction', 12_000));
  assert.equal(formal.event.payload.summary, 'synthetic compact summary');
  assert.equal(typeof formal.event.event_id, 'string');

  ready = await compactionStep('open compacted session', () =>
    session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 })));
  const history = await compactionStep('read compacted history', () => readHistory(owner, f, slot, ready.leaf_id));
  const compaction = history.events.find((event) => event.kind === 'compaction');
  assert.ok(compaction);
  assert.equal(compaction.payload.summary, 'synthetic compact summary');
  assert.equal(compaction.event_id, formal.event.event_id);
  assert.ok(history.events.some((event) => event.kind === 'user' && event.event_id === first.message_id));
  assert.ok(history.events.some((event) => event.kind === 'user' && event.event_id === second.message_id));

  await compactionStep('stop worker', () => control(owner, f, generation, 'stop_slot', {
    slot_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id,
  }));
  const { stored, manager } = nativeManager(f, slot);
  const native = manager.getEntry(formal.event.event_id);
  assert.equal(native?.type, 'compaction');
  assert.equal(native.summary, 'synthetic compact summary');
  assert.ok(manager.getEntry(native.firstKeptEntryId));
  assert.ok(readFileSync(stored.sessionPath, 'utf8').includes('"compaction"'));
  assert.equal(readFileSync(stored.sessionPath, 'utf8').includes(formal.event.event_id), true);

  const { slot: resumed } = await compactionStep('resume worker', () => control(owner, f, generation, 'resume_slot', {
    slot_id: slot.slot_id, session_id: slot.session_id,
  }));
  const resumedReady = await compactionStep('open resumed session', () =>
    session(owner, f, resumed, sessionFrame(resumed, 'session_hello', { tool_details: 1 })));
  const restored = await compactionStep('read resumed history', () => readHistory(owner, f, resumed, resumedReady.leaf_id));
  assert.deepEqual(restored.events, history.events);
  const recovered = await compactionStep('query recovered receipt', () =>
    session(owner, f, resumed, sessionFrame(resumed, 'user_message_status_request', {
      leaf_id: resumedReady.leaf_id, client_request_id: secondId,
    })));
  assert.equal(recovered.status, 'committed');
  assert.equal(recovered.message_id, second.message_id);

  // 压缩后仍能接收正式用户消息，重启后的历史保留压缩条目和新的提交。
  const afterId = randomUUID();
  const after = await compactionStep('post-resume commit receipt', () => submit(owner, f, resumed, sessionFrame(resumed, 'user_message', {
    leaf_id: resumedReady.leaf_id, text: 'threshold aftermath fixture', client_request_id: afterId,
  })));
  assert.equal(after.status, 'committed');
  const afterHistory = await compactionStep('read history after next turn', () =>
    readHistoryAfterTurn(owner, f, resumed, after.group_id));
  assert.ok(afterHistory.events.some((event) => event.kind === 'compaction' && event.event_id === formal.event.event_id));
  assert.ok(afterHistory.events.some((event) => event.kind === 'user' && event.event_id === after.message_id));
});

test('真实 Worker 的 headless 主题支持扩展读取完整前景与背景并改写输入', { timeout: 30_000 }, async (t) => {
  // 旧实现只填充 muted/text/thinkingXhigh/selectedBg，扩展读取 dim 会抛 Unknown theme color。
  const { f, owner, slot } = await world(t, undefined, ({ agentDir }) => {
    writeFileSync(join(agentDir, 'extensions', 'test-fixture.ts'), `export default (pi) => {
  pi.on('input', (event, ctx) => {
    if (event.text !== 'headless-theme fixture') return { action: 'continue' };
    const dim = ctx.ui.theme.fg('dim', 'dim text');
    const warning = ctx.ui.theme.fg('warning', 'warning text');
    const background = ctx.ui.theme.bg('userMessageBg', 'user message background');
    const styled = ctx.ui.theme.style('styled text', { fg: 'muted', bg: 'selectedBg' });
    ctx.ui.setStatus('headless-theme', [dim, warning, background, styled].join(' '));
    return { action: 'transform', text: 'headless-theme transformed fixture' };
  });
};`);
  });
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const committed = await submit(owner, f, slot, sessionFrame(slot, 'user_message', {
    text: 'headless-theme fixture', leaf_id: ready.leaf_id, client_request_id: randomUUID(),
  }));
  assert.equal(committed.status, 'committed');
  const end = await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' &&
    frame.event.group_id === committed.group_id);
  assert.equal(end.event.kind, 'run_end');
  await eventually(() => f.inputs.length === 1);
  assert.match(f.inputs[0].text, /headless-theme transformed fixture/);
  assert.ok(!f.inputs[0].text.includes('"headless-theme fixture"'), 'model must not receive the raw fixture text');
  assert.equal(f.inputs.length, 1);
});
