import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, parseSessionEntries, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import {
  CONTROL_HISTORY_FRAGMENT_BYTES, CONTROL_VERSION, controlResponseFitsRelayFrame,
  decodeControlRequest, decodeControlResponse, encodeControlRequest, encodeControlResponse,
} from '@pi-air/protocol/control';
import { uploadHeaderSchema } from '@pi-air/protocol/outer';
import {
  ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE,
  decodeClientFrameV2, decodeServerFrameV2, encodeClientFrameV2, encodeServerFrameV2,
  MAX_FRAGMENT_DECODE_BYTES, parseTimelineEventV2, PROTOCOL_VERSION, TOOL_DETAILS_CAPABILITY,
} from '@pi-air/protocol/session';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { readSessionHistory } from '../dist/daemon/worktree-history.js';
import { WorkerConversation } from '../dist/worker/conversation.js';
import { jpeg, maxWireText } from './large-message-fixture.mjs';

const author = Buffer.alloc(32, 1).toString('base64');
const observer = Buffer.alloc(32, 2).toString('base64');
const attachmentCount = 20;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const timelineFrame = frame => frame.type === 'timeline_event' || frame.type === 'timeline_event_fragment';
const codec = frame => decodeServerFrameV2(encodeServerFrameV2(frame));

async function until(get, label) {
  const deadline = AbortSignal.timeout(8_000);
  for (;;) {
    const value = get();
    if (value) return value;
    assert.ok(!deadline.aborted, label);
    await tick();
  }
}

function outputConsumer(t) {
  const frames = { [author]: [], [observer]: [] };
  const release = Promise.withResolvers();
  let heldBytes = 0;
  let peakBytes = 0;
  const slow = new Writable({ highWaterMark: 1, write(bytes, _encoding, done) {
    const deliver = () => { frames[observer].push(decodeServerFrameV2(bytes)); done(); };
    if (!heldBytes) { heldBytes = bytes.length; void release.promise.then(deliver); }
    else setImmediate(deliver);
  } });
  t.after(() => { release.resolve(); slow.destroy(); });
  const push = async (owner, frame) => {
    if (owner !== observer || !timelineFrame(frame)) { frames[owner].push(codec(frame)); return true; }
    const wire = encodeServerFrameV2(frame);
    return new Promise((resolve, reject) => {
      slow.write(wire, error => error ? reject(error) : resolve(true));
      peakBytes = Math.max(peakBytes, slow.writableLength);
      assert.equal(slow.writableLength, wire.byteLength, '慢订阅者尚未消费前只应有一帧');
    });
  };
  return { frames, push, release: release.resolve, pending: () => slow.writableLength,
    held: () => heldBytes, peak: () => peakBytes };
}

async function worker(t, push, release) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'air-w47-large-')));
  const cwd = join(root, 'project'), sessionsRoot = join(root, 'sessions'), agentDir = join(root, 'agent');
  let session, conversation, disposed;
  const stop = () => disposed ??= (async () => { release(); await conversation?.dispose(); session?.dispose(); })();
  t.after(async () => { try { await stop(); } finally { await rm(root, { recursive: true, force: true }); } });
  await Promise.all([mkdir(cwd), mkdir(sessionsRoot), mkdir(agentDir)]);
  const manager = SessionManager.create(cwd, join(sessionsRoot, 'native'));
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: null, refreshOnCreate: false });
  const model = modelRuntime.getModels('openai')[0];
  assert.ok(model, 'fixture 只采用 SDK 静态模型字段');
  ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime, model, resourceLoader, settingsManager,
    sessionManager: manager, noTools: 'all' }));
  conversation = new WorkerConversation(session, parseSessionEntries, join(root, 'attachments'), push);
  // 唯一替身是模型轮次；用 SDK 管理器真实写原生记录，撤回仍走 SDK navigateTree。
  t.mock.method(session, 'prompt', async (content, { source, preflightResult }) => {
    conversation.noteInput(source);
    preflightResult('started');
    conversation.onEvent({ type: 'agent_start' });
    for (const message of [{ role: 'user', content, timestamp: Date.now() },
      { role: 'assistant', content: [{ type: 'text', text: '完成' }], stopReason: 'stop', timestamp: Date.now() }]) {
      conversation.onEvent({ type: 'message_start', message });
      conversation.onEvent({ type: 'message_end', message });
      manager.appendMessage(message);
      conversation.onEvent({ type: 'turn_end', message, toolResults: [] });
    }
    conversation.onEvent({ type: 'agent_end', messages: [] });
  });
  const session_id = manager.getSessionId();
  const request = (type, fields = {}, owner = author) => ({ protocol_version: PROTOCOL_VERSION, id: randomUUID(),
    channel_id: owner === author ? 'author' : 'observer', type, ...fields });
  const handle = async (frame, owner = author, emit) => {
    const response = await conversation.handle(decodeClientFrameV2(encodeClientFrameV2(frame)), owner,
      emit ?? (() => assert.fail('此请求不应产生流式定向帧')));
    return response && codec(response);
  };
  const hello = owner => handle(request('session_hello', { tool_details: TOOL_DETAILS_CAPABILITY }, owner), owner);
  const scope = () => ({ session_id, leaf_id: manager.getLeafId() });
  const ready = await hello(author);
  assert.equal(ready.type, 'session_ready');
  assert.equal((await hello(observer)).type, 'session_ready');
  return { conversation, cwd, manager, sessionsRoot, session_id, request, handle, hello, scope, stop };
}

async function uploadAll(w) {
  const caps = await w.handle(w.request('attachment_capabilities_request', w.scope()));
  assert.equal(caps.max_attachments, attachmentCount);
  const attachments = [];
  for (let index = 0; index < attachmentCount; index++) {
    const bytes = jpeg(index);
    assert.equal(bytes.byteLength, 32 * 1024);
    const mime_type = 'image/jpeg';
    const common = { session_id: w.session_id, upload_scope: caps.upload_scope, upload_id: randomUUID() };
    const file = { mime_type, file_name: `图-${index + 1}.jpg`, byte_length: bytes.length, sha256: digest(bytes),
      preview: { mime_type, byte_length: bytes.length, data: bytes.toString('base64'), width: 16, height: 8 } };
    assert.equal((await w.handle(w.request('attachment_begin', { ...common, ...file }))).status, 'receiving');
    const header = uploadHeaderSchema.parse(w.request('upload', { ...common, offset: 0, length: bytes.length }));
    const written = await w.conversation.handleUpload({ header, bytes: Uint8Array.from(bytes) }, author);
    assert.partialDeepStrictEqual(written, { type: 'attachment_state', received_bytes: bytes.length });
    const done = await w.handle(w.request('attachment_finish', common));
    assert.equal(done.status, 'complete');
    assert.deepEqual(done.attachment, { ...file, attachment_id: done.attachment.attachment_id });
    attachments.push(done.attachment);
  }
  return { attachments, uploadScope: caps.upload_scope };
}

function reassemble(maxBytes) {
  const events = [], counts = new Map();
  let parts = [], eventId;
  const accept = event => { assert.equal(parts.length, 0, '事件分片未结束便输出下一条'); events.push(event); };
  const fragment = part => {
    if (!parts.length) eventId = part.event_id;
    assert.equal(part.event_id, eventId);
    assert.equal(part.index, parts.length);
    const bytes = Buffer.from(part.data_base64, 'base64');
    assert.ok(bytes.length > 0 && (part.final ? bytes.length <= maxBytes : bytes.length === maxBytes));
    parts.push(bytes);
    if (!part.final) return;
    const event = parseTimelineEventV2(Buffer.concat(parts));
    assert.equal(event.event_id, eventId);
    counts.set(eventId, parts.length);
    parts = [];
    accept(event);
  };
  const finish = () => {
    assert.equal(parts.length, 0, '最后一个事件没有重组完成');
    assert.deepEqual(events.map(e => e.event_seq), events.map((_, index) => index + 1));
    assert.equal(new Set(events.map(e => e.event_id)).size, events.length);
    return { events, counts };
  };
  return { accept, fragment, finish };
}

function live(frames) {
  const result = reassemble(MAX_FRAGMENT_DECODE_BYTES);
  for (const frame of frames) {
    if (frame.type === 'timeline_event_fragment') result.fragment(frame);
    else if (frame.type === 'timeline_event') result.accept(frame.event);
  }
  return result.finish();
}

function checkAttachmentEvents({ events, counts }, messageId, text, attachments) {
  const metadata = events.find(e => e.payload?.custom_type === ATTACHMENT_METADATA_TYPE);
  const binding = events.find(e => e.payload?.custom_type === ATTACHMENT_MESSAGE_TYPE);
  const message = events.find(e => e.kind === 'user');
  assert.ok(metadata && binding && message, '元信息、绑定和正式正文都必须存在');
  assert.equal(message.message_id, messageId);
  assert.equal(binding.payload.data.message_id, messageId);
  assert.equal(binding.payload.data.client_request_id, metadata.payload.data.client_request_id);
  assert.ok(metadata.event_seq < binding.event_seq && binding.event_seq < message.event_seq);
  assert.deepEqual(metadata.payload.data.attachments, attachments);
  assert.equal(metadata.payload.data.text, text);
  assert.deepEqual(message.blocks, [{ type: 'text', text: [text, ...attachments.map(file => file.file_name)].filter(Boolean).join('\n') }]);
  assert.ok(counts.get(metadata.event_id) > 1);
  assert.equal((counts.get(message.event_id) ?? 0) > 1, text.length > 0);
  return metadata;
}

async function stoppedHistory(t, w) {
  // 只固定卷 UUID 来源；停机授权、目录与原生文件身份仍走实际检查。
  const volume = randomUUID();
  t.mock.method(PersistentIdentities.prototype, 'withVolumeCache', () => new PersistentIdentities(() => volume));
  const sessionPath = w.manager.getSessionFile();
  const [dir, file] = await Promise.all([lstat(w.cwd, { bigint: true }), lstat(sessionPath, { bigint: true })]);
  const project = { project_id: randomUUID(), cwd: w.cwd, name: 'fixture', dev: String(dir.dev), ino: String(dir.ino) };
  const slot = { slot_id: randomUUID(), project_id: project.project_id, session_id: w.session_id,
    state: 'stopped', sessionPath, fileIdentity: `${file.dev}:${file.ino}` };
  const state = { owners: [{ publicKey: observer }], aclRevision: 1, projects: [project], slots: [slot] };
  const ctx = { accepting: () => true, unavailableProjects: new Set(), store: { state }, supervisor: { sessionsRoot: w.sessionsRoot } };
  const res = reassemble(CONTROL_HISTORY_FRAGMENT_BYTES);
  const controller = new AbortController(), cursors = new Set();
  let cursor, snapshot, nextSeq = 1;
  try {
    do {
      const request = decodeControlRequest(encodeControlRequest({ control_version: CONTROL_VERSION, type: 'read_session_history',
        request_id: randomUUID(), channel_id: 'stopped-history', slot_id: slot.slot_id, session_id: slot.session_id,
        ...(cursor ? { cursor } : { anchor_seq: 1 }) }));
      const result = await readSessionHistory(ctx, observer, request, controller.signal);
      const response = { control_version: CONTROL_VERSION, type: 'read_session_history_result', status: 'ok',
        in_reply_to: request.request_id, target_channel_id: request.channel_id, result };
      assert.ok(controlResponseFitsRelayFrame(response));
      const { result: page } = decodeControlResponse(encodeControlResponse(response));
      snapshot ??= page.snapshot_id;
      assert.equal(page.snapshot_id, snapshot);
      assert.equal(page.session_id, w.session_id);
      assert.equal(page.leaf_id, w.manager.getLeafId());
      assert.equal(page.start_seq, nextSeq);
      for (const event of page.events) res.accept(event);
      for (const part of page.fragments) res.fragment(part);
      if (!page.fragment_cursor) nextSeq = page.end_seq + 1;
      cursor = page.fragment_cursor ?? page.later_cursor;
      if (!cursor) assert.equal(page.end_seq, page.head_seq);
      else { assert.ok(!cursors.has(cursor) && cursors.size < 256); cursors.add(cursor); }
    } while (cursor);
    return res.finish();
  } finally { controller.abort(); }
}

for (const maxText of [false, true]) {
  test(`W47 20 份 32 KiB 缩略图配${maxText ? '最大编码正文' : '空正文'}：实时、撤回重发、停机逐页恢复`, { timeout: 30_000 }, async t => {
    const consumer = outputConsumer(t);
    const w = await worker(t, consumer.push, consumer.release);
    const { attachments, uploadScope } = await uploadAll(w);
    const ids = attachments.map(file => file.attachment_id);
    const request = w.request('user_message', { ...w.scope(), client_request_id: randomUUID(), text: '', attachment_ids: ids });
    if (maxText) request.text = maxWireText(request);
    assert.equal((await w.handle(request)).status, 'received');
    try {
      const heldBytes = await until(consumer.held, '未进入真实 Writable 消费端');
      await tick();
      assert.equal(consumer.pending(), heldBytes);
      assert.equal(consumer.frames[author].filter(timelineFrame).length, 1);
      assert.equal(consumer.frames[observer].filter(timelineFrame).length, 0);
    } finally { consumer.release(); }
    const receipt = await until(() => consumer.frames[author].find(frame => frame.in_reply_to === request.id), '缺少投递回执');
    assert.equal(receipt.status, 'committed');
    await until(() => w.conversation.canReplace, '原消息实时输出未完成');
    assert.ok(consumer.peak() <= Math.ceil(MAX_FRAGMENT_DECODE_BYTES / 3) * 4 + 1024);
    const initial = live(consumer.frames[author]);
    assert.deepEqual(live(consumer.frames[observer]), initial);
    const metadata = checkAttachmentEvents(initial, receipt.message_id, request.text, attachments);
    assert.ok(!Object.values(consumer.frames).flat().some(frame => frame.type === 'reset'));

    const withdraw = w.request('session_message_withdraw', { ...w.scope(), message_id: receipt.message_id });
    assert.equal((await w.handle(withdraw)).phase, 'accepted');
    const terminal = await until(() => consumer.frames[author].find(frame => frame.in_reply_to === withdraw.id), '未收到撤回终态');
    assert.partialDeepStrictEqual(terminal, { type: 'action_ok', phase: 'completed', message_id: receipt.message_id, target_channel_id: 'author' });
    assert.deepEqual(terminal.draft, { attachments_unavailable: false,
      attachments: { upload_scope: uploadScope, items: attachments.map(item => {
        const file = { ...item };
        delete file.preview;
        return file;
      }) } });
    assert.ok(!consumer.frames[observer].some(frame => frame.in_reply_to === withdraw.id));
    await until(() => consumer.frames[observer].find(frame => frame.type === 'reset' && frame.reason === 'branch_changed'), '旁观端未收到换支通知');
    const ready = await w.hello(author);
    assert.equal(ready.head_seq, 0, '撤回正文及其元数据不能保留在新分支');
    const resend = w.request('user_message', { ...w.scope(), client_request_id: randomUUID(),
      text: metadata.payload.data.text, attachment_ids: terminal.draft.attachments.items.map(item => item.attachment_id) });
    assert.equal((await w.handle(resend)).status, 'received');
    const resent = await until(() => consumer.frames[author].find(frame => frame.in_reply_to === resend.id), '回填后未收到重发回执');
    assert.equal(resent.status, 'committed');
    assert.notEqual(resent.message_id, receipt.message_id);
    await until(() => w.conversation.canReplace, '回填消息实时输出未完成');
    await w.stop();

    const path = w.manager.getSessionFile();
    const before = digest(await readFile(path));
    const history = await stoppedHistory(t, w);
    checkAttachmentEvents(history, resent.message_id, request.text, attachments);
    assert.deepEqual(history.events.filter(event => event.kind === 'user').map(event => event.message_id), [resent.message_id]);
    assert.equal(digest(await readFile(path)), before, '停机读历史不能改写原生会话');
  });
}
