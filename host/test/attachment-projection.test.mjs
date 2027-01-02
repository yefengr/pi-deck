import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import { CONTROL_VERSION } from '@pi-air/protocol/control';
import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE } from '@pi-air/protocol/session';
import { readSessionHistory } from '../dist/daemon/worktree-history.js';
import { branchAttachment } from '../dist/worker/files/attachment-source.js';
import { attachmentContent, attachmentUnavailableBlocks } from '../dist/worker/timeline/attachment_content.js';
import { TimelineHistoryPager } from '../dist/worker/timeline/history.js';
import { TIMELINE_MARKER, TimelineRuntime } from '../dist/worker/timeline/runtime.js';

const HOST_PATH = '/fixture/private-attachment-root/audio.m4a';
const MiB = 1024 * 1024;
const descriptor = { attachment_id: 'file-a', file_name: 'audio.m4a', mime_type: 'audio/mp4', byte_length: 3, sha256: 'a'.repeat(64) };
const marker = { version: 2, kind: 'user', group_id: 'g', origin: 'pwa', delivery: 'normal', sender_ref: 'owner-a' };
const user = (content) => ({ role: 'user', content, timestamp: 1 });
const unavailable = attachmentUnavailableBlocks();

function appendAttachment(manager, options = {}) {
  const record = { version: 1, sender_ref: 'owner-a', client_request_id: options.requestId ?? 'request' };
  const metadata = { ...record, text: '原稿', attachments: options.files ?? [descriptor], ...options.metadata };
  const metadataId = options.noMetadata ? undefined : manager.appendCustomEntry(ATTACHMENT_METADATA_TYPE, metadata);
  const markerId = options.noMarker ? undefined : manager.appendCustomEntry(TIMELINE_MARKER, { ...marker, ...options.marker });
  const binding = (messageId, change) => manager.appendCustomEntry(ATTACHMENT_MESSAGE_TYPE, { ...record, message_id: messageId, ...change });
  const before = options.bindBeforeUser && binding(markerId, options.binding);
  const content = options.content ?? attachmentContent(metadata.text, metadata.attachments.map((item) => ({ descriptor: item, path: HOST_PATH })));
  const nativeId = manager.appendMessage(user(content));
  const bindingId = before || (!options.noBinding && binding(options.bindNativeId ? nativeId : markerId, options.binding));
  return { metadata, metadataId, markerId, nativeId, bindingId, content };
}

function assertUnavailable(runtime, manager, nativeId, projectionId) {
  const events = runtime.recover(manager);
  const position = events.findIndex((event) => event.event_id === projectionId);
  assert.ok(position >= 0, '异常附件仍占据原历史位置');
  assert.deepEqual(events[position].blocks, unavailable);
  assert.equal(events[position].event_seq, position + 1);
  assert.doesNotMatch(JSON.stringify(events), /private-attachment-root/);
  assert.equal(runtime.resolveUserMessage(manager, projectionId), undefined);
  assert.equal(runtime.resolveUserMessage(manager, nativeId), undefined);
  assert.equal(branchAttachment(manager, descriptor.attachment_id), null);
  return events;
}

const abnormal = [
  ['缺 metadata（仍有正式 marker 和绑定）', { noMetadata: true, content: HOST_PATH }],
  ['metadata 含非法的宿主路径字段', { metadata: { path: HOST_PATH } }],
  ['metadata 包含重复文件 ID', { files: [descriptor, descriptor] }],
  ['缺 binding 的原生附件正文', { noBinding: true }],
  ['binding 版本不合法', { binding: { version: 0 }, content: HOST_PATH }],
  ['binding 含非法的宿主路径字段', { binding: { path: HOST_PATH } }],
  ['binding Owner 不匹配', { binding: { sender_ref: 'wrong-owner' }, content: HOST_PATH }],
  ['binding request 不匹配', { binding: { client_request_id: 'wrong-request' }, content: HOST_PATH }],
  ['binding 指向错误 marker', { binding: { message_id: 'missing-marker' } }],
  ['binding 指向原生 ID，不能冒充正式 marker', { bindNativeId: true, content: HOST_PATH }],
  ['marker 异常，按原生消息恢复时仍不暴露', { marker: { version: 0 }, content: HOST_PATH }],
  ['无任何记录但正文为可识别的原生附件', { noMetadata: true, noMarker: true, noBinding: true }],
];

for (const [label, options] of abnormal) {
  test(`附件投影 fail closed：${label}`, () => {
    const manager = SessionManager.inMemory('/fixture');
    const runtime = new TimelineRuntime(parseSessionEntries);
    const { nativeId, markerId, bindingId, content } = appendAttachment(manager, options);
    const id = options.marker?.version === 0 ? nativeId : markerId ?? nativeId;
    const events = assertUnavailable(runtime, manager, nativeId, id);
    assert.ok(!bindingId || !events.some((event) => event.event_id === bindingId));
    assert.deepEqual(manager.getEntry(nativeId).message.content, content);
  });
}

test('附件重复记录内容相同仍可用；重复记录冲突时不回退到任一正文或元数据', () => {
  const manager = SessionManager.inMemory('/fixture');
  const runtime = new TimelineRuntime(parseSessionEntries);
  const { metadata, markerId, nativeId } = appendAttachment(manager, { content: HOST_PATH });
  const binding = { version: 1, sender_ref: metadata.sender_ref, client_request_id: metadata.client_request_id, message_id: markerId };
  manager.appendCustomEntry(ATTACHMENT_METADATA_TYPE, { ...metadata });
  manager.appendCustomEntry(ATTACHMENT_MESSAGE_TYPE, binding);
  assert.deepEqual(runtime.resolveUserMessage(manager, markerId)?.attachment, metadata);
  const validLeaf = manager.getLeafId();
  manager.appendCustomEntry(ATTACHMENT_METADATA_TYPE, { ...metadata, text: '冲突' });
  assertUnavailable(runtime, manager, nativeId, markerId);

  manager.branch(validLeaf);
  const newKey = { ...metadata, client_request_id: 'second' };
  manager.appendCustomEntry(ATTACHMENT_METADATA_TYPE, newKey);
  manager.appendCustomEntry(ATTACHMENT_MESSAGE_TYPE, { ...binding, client_request_id: newKey.client_request_id });
  assertUnavailable(runtime, manager, nativeId, markerId);
});

test('旁支上的正式绑定不能为当前叶上的同一原生消息授权', () => {
  const manager = SessionManager.inMemory('/fixture');
  const runtime = new TimelineRuntime(parseSessionEntries);
  const { nativeId, markerId, metadata } = appendAttachment(manager);
  assert.deepEqual(runtime.resolveUserMessage(manager, markerId)?.attachment, metadata);
  manager.branch(nativeId);
  manager.appendMessage(user('新分支'));
  assertUnavailable(runtime, manager, nativeId, markerId);
});

test('实时开始、正式发布及会话同步不发送缺绑定的多块附件正文；普通路径文本不受影响', () => {
  const manager = SessionManager.inMemory('/fixture');
  const published = [];
  const runtime = new TimelineRuntime(parseSessionEntries, { onPublished: (event) => published.push(event) });
  const message = user([{ type: 'text', text: '原稿' }, { type: 'text', text: attachmentContent('', [{ descriptor, path: HOST_PATH }]) }]);
  const started = runtime.onMessageStart(message, manager);
  assert.deepEqual(started.blocks, unavailable);
  runtime.onMessageEnd(message, manager);
  const nativeId = manager.appendMessage(message);
  runtime.onTurnEnd(manager);
  assert.deepEqual(published.find((event) => event.event_id === started.eventId)?.blocks, unavailable);
  manager.appendMessage(user('请检查 /fixture/ordinary-path.txt'));
  const events = assertUnavailable(runtime, manager, nativeId, started.eventId);
  const pager = new TimelineHistoryPager(manager, (source) => runtime.recover(source));
  const frames = pager.sync({ requestId: 'request', targetChannelId: 'channel', leafId: null, before: null });
  assert.ok(frames.every((frame) => frame.type === 'session_history_chunk'));
  assert.deepEqual(frames.flatMap((frame) => frame.events), events);
  assert.deepEqual(events.at(-1).blocks, [{ type: 'text', text: '请检查 /fixture/ordinary-path.txt' }]);
});

test('停机历史跨 Owner 保留合法旧小件和 20 件/单件 200 MiB/合计 400 MiB，破损记录不输出路径', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'air-attachment-projection-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'project');
  const sessionsRoot = join(root, 'sessions');
  await Promise.all([mkdir(cwd), mkdir(sessionsRoot)]);
  const manager = SessionManager.create(cwd, join(sessionsRoot, 'native'));
  const runtime = new TimelineRuntime(parseSessionEntries);
  const files = Array.from({ length: 20 }, (_, index) => ({ ...descriptor, attachment_id: `large-${index}`,
    file_name: `large-${index}.m4a`, byte_length: index < 2 ? 200 * MiB : 0 }));
  const old = appendAttachment(manager, { requestId: 'old' });
  const large = appendAttachment(manager, { requestId: 'large', files, bindBeforeUser: true });
  const broken = appendAttachment(manager, { requestId: 'broken', metadata: { path: HOST_PATH } });
  manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: '完成' }], stopReason: 'stop', timestamp: 2 });
  const sessionPath = manager.getSessionFile();
  const [before, dir, file] = await Promise.all([readFile(sessionPath), lstat(cwd, { bigint: true }), lstat(sessionPath, { bigint: true })]);
  const project = { project_id: 'project', cwd, name: 'project', dev: String(dir.dev), ino: String(dir.ino) };
  const slot = { slot_id: crypto.randomUUID(), project_id: project.project_id, session_id: manager.getSessionId(),
    state: 'stopped', sessionPath, fileIdentity: `${file.dev}:${file.ino}` };
  const state = { owners: [{ publicKey: 'owner-a' }, { publicKey: 'owner-b' }], aclRevision: 1, projects: [project], slots: [slot] };
  const ctx = { accepting: () => true, unavailableProjects: new Set(), store: { state }, supervisor: { sessionsRoot } };
  const request = { type: 'read_session_history', control_version: CONTROL_VERSION, request_id: 'r', channel_id: 'c',
    slot_id: slot.slot_id, session_id: slot.session_id };
  const expected = runtime.recover(manager);
  for (const owner of ['owner-a', 'owner-b']) {
    const page = await readSessionHistory(ctx, owner, request, new AbortController().signal);
    assert.deepEqual(page.events, expected);
    assert.deepEqual(page.fragments, []);
    assert.doesNotMatch(JSON.stringify(page), /private-attachment-root/);
    const find = (id) => page.events.find((event) => event.event_id === id);
    assert.deepEqual(find(old.markerId).blocks, [{ type: 'text', text: '原稿\naudio.m4a' }]);
    assert.deepEqual(find(large.metadataId).payload.data.attachments, files);
    assert.match(find(large.markerId).blocks[0].text, /large-19\.m4a/);
    assert.deepEqual(find(broken.markerId).blocks, unavailable);
    assert.equal(find(broken.metadataId), undefined);
    assert.equal(find(broken.bindingId), undefined);
  }
  assert.equal(runtime.resolveUserMessage(manager, large.markerId)?.nativeId, large.nativeId);
  assert.deepEqual(branchAttachment(manager, files[0].attachment_id), files[0]);
  assert.deepEqual(await readFile(sessionPath), before);
});

test('合法撤回的父链保留原生记录，但移除分支上的正文、附件元信息和绑定', () => {
  const manager = SessionManager.inMemory('/fixture');
  const runtime = new TimelineRuntime(parseSessionEntries);
  const independent = manager.appendCustomEntry(ATTACHMENT_METADATA_TYPE, {
    version: 1, sender_ref: 'owner-b', client_request_id: 'independent', text: '', attachments: [{ ...descriptor, attachment_id: 'independent' }],
  });
  const { nativeId, markerId, bindingId, metadata } = appendAttachment(manager, { bindBeforeUser: true });
  const target = runtime.resolveUserMessage(manager, markerId);
  assert.deepEqual(target?.attachment, metadata);
  assert.equal(target.parentId, bindingId);
  manager.branch(target.parentId);
  assert.deepEqual(runtime.recover(manager).map((event) => event.event_id), [independent]);
  assert.equal(branchAttachment(manager, descriptor.attachment_id), null);
  assert.equal(manager.getEntry(nativeId).message.role, 'user');
});
