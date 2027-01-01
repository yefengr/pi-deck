import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeServerFrameV2 } from '@pi-air/protocol/session';
import { Client, control, eventually, fixture, pair, readFileRange, session, sessionFrame, subscribe } from './fixture.mjs';

const PNG = readFileSync(fileURLToPath(new URL('../../pwa/public/app-icon-192.png', import.meta.url)));
const PNG_NAME = 'app-icon-192.png';
const PNG_SHA256 = createHash('sha256').update(PNG).digest('hex');

function inner(packet) {
  return packet.type === 'route' && packet.purpose === 'session' ? decodeServerFrameV2(Buffer.from(packet.ct, 'base64')) : null;
}

async function world(t, seed) {
  const f = await fixture(t);
  seed?.(f);
  const project = await f.cli('project', 'add', f.project);
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const p = await pair(f, owner);
  await subscribe(owner, f.device);
  const start = await control(owner, f, p.generation, 'start_slot', { project_id: project.project_id });
  return { f, owner, generation: p.generation, slot: start.slot };
}

/** 附件与文件帧不带 leaf_id；只有会话帧经由 sessionFrame 补充当前分支。 */
function direct(slot, type, fields = {}) {
  return { protocol_version: 3, type, id: randomUUID(), channel_id: 'healthy', session_id: slot.session_id, ...fields };
}

async function readHistory(owner, f, slot, leafId) {
  const request = sessionFrame(slot, 'session_sync', { leaf_id: leafId, before: null });
  const events = [];
  await session(owner, f, slot, request, { awaitResult: false });
  for (let index = 0; index < 20; index++) {
    const result = inner(await owner.next((packet) => inner(packet)?.in_reply_to === request.id, 8000));
    assert.equal(result.type, 'session_history_chunk');
    assert.equal(result.chunk_index, index);
    events.push(...result.events);
    if (result.final_chunk) return events;
  }
  assert.fail('missing terminal history response');
}

async function upload(owner, f, slot, scope, bytes, { uploadId = randomUUID(), fileName = PNG_NAME } = {}) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const begin = await session(owner, f, slot, direct(slot, 'attachment_begin', {
    upload_scope: scope, upload_id: uploadId, file_name: fileName, mime_type: 'image/png',
    byte_length: bytes.byteLength, sha256,
  }));
  assert.equal(begin.type, 'attachment_state');
  assert.equal(begin.status, 'receiving');
  assert.equal(begin.received_bytes, 0);
  const written = await session(owner, f, slot, direct(slot, 'upload', {
    upload_scope: scope, upload_id: uploadId, offset: 0, bytes,
  }));
  assert.equal(written.type, 'attachment_state');
  assert.equal(written.status, 'receiving');
  assert.equal(written.received_bytes, bytes.byteLength);
  const finished = await session(owner, f, slot, direct(slot, 'attachment_finish', { upload_scope: scope, upload_id: uploadId }));
  assert.equal(finished.type, 'attachment_state');
  assert.equal(finished.status, 'complete');
  assert.equal(finished.received_bytes, bytes.byteLength);
  assert.equal(finished.attachment.file_name, fileName);
  assert.equal(finished.attachment.mime_type, 'image/png');
  assert.equal(finished.attachment.byte_length, bytes.byteLength);
  assert.equal(finished.attachment.sha256, sha256);
  assert.equal(typeof finished.attachment.attachment_id, 'string');
  return { uploadId, attachmentId: finished.attachment.attachment_id, sha256 };
}

test('裸技能配附件由 SDK 展开，实时和历史只展示原调用与文件名', async (t) => {
  const { f, owner, slot } = await world(t, ({ agentDir }) => {
    const dir = join(agentDir, 'skills', 'inspect-file');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: inspect-file\ndescription: 检查附件\n---\nprivate fixture skill body');
  });
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const caps = await session(owner, f, slot, sessionFrame(slot, 'attachment_capabilities_request', { leaf_id: ready.leaf_id }));
  const sent = await upload(owner, f, slot, caps.upload_scope, PNG);
  const text = '/skill:inspect-file';
  const request = sessionFrame(slot, 'user_message', {
    leaf_id: ready.leaf_id, text, client_request_id: randomUUID(), attachment_ids: [sent.attachmentId],
  });
  assert.equal((await session(owner, f, slot, request)).status, 'received');
  const committed = inner(await owner.next((packet) => inner(packet)?.in_reply_to === request.id, 8000));
  assert.equal(committed.status, 'committed');
  const event = async (kind) => inner(await owner.next((packet) => {
    const frame = inner(packet);
    return frame?.type === 'timeline_event' && frame.event.group_id === committed.group_id && frame.event.kind === kind;
  }, 8000));
  const live = (await event('user')).event;
  const end = await event('run_end');
  assert.equal(live.skill_ref, true);
  assert.deepEqual(live.blocks, [{ type: 'text', text: `${text}\n${PNG_NAME}` }]);
  const events = await readHistory(owner, f, slot, end.leaf_id);
  const restored = events.find((item) => item.event_id === committed.message_id);
  assert.deepEqual(restored.blocks, live.blocks);
  assert.equal(restored.skill_ref, true);
  assert.doesNotMatch(JSON.stringify(events), /private fixture skill body|SKILL\.md|"path"/);
  assert.equal(f.inputs.length, 1);
  assert.match(f.inputs[0].text, /private fixture skill body/);
  assert.ok(f.inputs[0].text.includes(PNG_NAME));
});

test('附件经上传、发送、历史与原件下载保持同一内容且不暴露源路径', async (t) => {
  const { f, owner, generation, slot } = await world(t);
  const file = async (type, fields) => {
    const frame = direct(slot, type, fields);
    const result = await control(owner, f, generation, 'session_resource', { slot_id: slot.slot_id, session_id: slot.session_id, frame });
    assert.equal(result.frame?.in_reply_to, frame.id, JSON.stringify(result));
    return result.frame;
  };

  // 高级握手后才能拿到真实 leaf 与工具详情能力；SDK 初始 leaf 允许非 null。
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  assert.equal(ready.type, 'session_ready');
  assert.ok(ready.leaf_id === null || typeof ready.leaf_id === 'string');
  assert.equal(ready.tool_details, 1);

  const capabilities = await session(owner, f, slot, sessionFrame(slot, 'attachment_capabilities_request', { leaf_id: ready.leaf_id }));
  assert.equal(capabilities.type, 'attachment_capabilities');
  assert.equal(typeof capabilities.upload_scope, 'string');
  assert.ok(capabilities.upload_scope.length > 0);
  assert.ok(capabilities.chunk_bytes >= PNG.byteLength);

  const sent = await upload(owner, f, slot, capabilities.upload_scope, PNG);
  assert.equal(sent.sha256, PNG_SHA256);

  // 上传完成先收到 received，随后同一请求才推送 committed。
  const request = sessionFrame(slot, 'user_message', {
    leaf_id: ready.leaf_id, text: '请查看附件', client_request_id: randomUUID(), attachment_ids: [sent.attachmentId],
  });
  const received = await session(owner, f, slot, request);
  assert.equal(received.type, 'user_message_status');
  assert.equal(received.status, 'received');
  const committed = inner(await owner.next((packet) => inner(packet)?.in_reply_to === request.id, 8000));
  assert.equal(committed.type, 'user_message_status');
  assert.equal(committed.status, 'committed');

  // 提交回执不等整轮；历史同步需要本轮实际完成后的当前叶。
  const end = inner(await owner.next((packet) => {
    const frame = inner(packet);
    return frame?.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === committed.group_id;
  }));
  assert.equal((await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }))).session_name, '请查看附件');
  // 正式历史只展示原文件名与正文，绝不带原件路径。
  const events = await readHistory(owner, f, slot, end.leaf_id);
  const message = events.find((event) => event.kind === 'user' && event.event_id === committed.message_id);
  assert.ok(message, 'sent user message must be in committed history');
  const display = message.blocks.map((block) => block.text).join('\n');
  assert.match(display, /请查看附件/);
  assert.ok(display.includes(PNG_NAME));
  const wire = JSON.stringify(events);
  assert.ok(!wire.includes(f.scratch));
  assert.ok(!wire.includes('"path"'));
  assert.ok(!wire.includes('source_path'));

  // 模型只拿到原件路径，不下发图片本体。
  assert.equal(f.inputs.length, 1);
  assert.ok(f.inputs[0].text.includes(PNG_NAME));
  assert.ok(f.inputs[0].text.includes(f.scratch));
  assert.ok(!f.inputs[0].text.includes(PNG.toString('base64')));

  // 打开只返回元数据；正式摘要、原始字节都必须与上传时一致。
  const deniedDirect = await session(owner, f, slot, direct(slot, 'file_attachment_open', { attachment_id: sent.attachmentId }));
  assert.partialDeepStrictEqual(deniedDirect, { type: 'protocol_error', code: 'unsupported_type' });
  const opened = await file('file_attachment_open', { attachment_id: sent.attachmentId });
  assert.equal(opened.type, 'file_opened');
  assert.equal(opened.attachment_id, sent.attachmentId);
  assert.equal(opened.file_name, PNG_NAME);
  assert.equal(opened.mime_type, 'image/png');
  assert.equal(opened.byte_length, PNG.byteLength);
  assert.equal(opened.preview.kind, 'image');
  assert.ok(opened.preview.width > 0 && opened.preview.height > 0);
  const { transfer_id, resume_anchor, file_version } = opened;
  assert.ok(resume_anchor && file_version);
  for (const type of ['file_digest', 'file_close']) {
    const request = direct(slot, type, { transfer_id });
    assert.partialDeepStrictEqual(await session(owner, f, slot, request), { type: 'protocol_error', code: 'unsupported_type' });
  }
  const read = (offset, length) => readFileRange(owner, f, generation, slot, { transfer_id, offset, length });
  assert.partialDeepStrictEqual((await read(0, 1)).header, { type: 'read_error', code: 'permission_denied' });
  const digest = await file('file_digest', { transfer_id });
  assert.partialDeepStrictEqual(digest, { type: 'file_digest_result', transfer_id, file_version, byte_length: PNG.byteLength, sha256: PNG_SHA256 });

  // 可先读尾部再补前缀；有效的二进制请求一旦越过文件末尾就不能返回任何字节。
  const tail = await read(1, PNG.byteLength - 1);
  assert.equal(tail.header.type, 'data');
  assert.deepEqual(Buffer.from(tail.bytes), PNG.subarray(1));
  assert.partialDeepStrictEqual((await read(PNG.byteLength - 1, 2)).header, { type: 'read_error', code: 'offset_mismatch' });
  const whole = await read(0, PNG.byteLength);
  assert.equal(whole.header.type, 'data');
  assert.equal(whole.header.sha256, PNG_SHA256);
  assert.deepEqual(Buffer.from(whole.bytes), PNG);

  // 读完整件也不会自动关闭；手动关闭后同一传输不能再读。
  assert.partialDeepStrictEqual(await file('file_close', { transfer_id }), { type: 'file_closed', transfer_id });
  assert.partialDeepStrictEqual((await read(0, 1)).header, { type: 'read_error', code: 'invalid_transfer' });

  // 已完成但从未随消息提交的附件不属于当前分支，不能按 ID 读取。
  const unsent = await upload(owner, f, slot, capabilities.upload_scope, PNG, { fileName: 'unsent.png' });
  const denied = await file('file_attachment_open', { attachment_id: unsent.attachmentId });
  assert.equal(denied.type, 'file_error');
  assert.equal(denied.code, 'not_available');
});
