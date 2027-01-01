import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { ATTACHMENT_PREVIEW_MAX_BYTES, decodeServerFrameV2, encodeClientFrameV2, MAX_FRAME_BYTES, MAX_QUEUED_BYTES, PROTOCOL_VERSION } from '@pi-air/protocol/session';
import { Client, pair, session, sessionFrame, subscribe } from './fixture.mjs';

const jpegSample = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAxAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAHAQEBAAAAAAAAAAAAAAAAAAAFBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAgAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AI4Av4p//9k=', 'base64');

export function jpeg(index) {
  // 在真实 JPEG 的 SOI 后插入合法 COM 段；各图有独立原件摘要。
  const comment = Buffer.alloc(ATTACHMENT_PREVIEW_MAX_BYTES - jpegSample.length, 65 + index);
  comment.writeUInt16BE(0xfffe);
  comment.writeUInt16BE(comment.length - 2, 2);
  return Buffer.concat([jpegSample.subarray(0, 2), comment, jpegSample.subarray(2)]);
}

export function maxWireText(request) {
  const prefix = '中文 "引号" \\ 😀\n';
  const remaining = MAX_FRAME_BYTES - Buffer.byteLength(JSON.stringify({ ...request, text: prefix }));
  // 同时打满 Session 编码预算且不超 Host 既有的未编码队列预算。
  const text = prefix + '\u0000'.repeat(Math.floor(remaining / 6)) + 'a'.repeat(remaining % 6);
  assert.ok(Buffer.byteLength(text) <= MAX_QUEUED_BYTES);
  const frame = { ...request, text };
  assert.equal(encodeClientFrameV2(frame).byteLength, MAX_FRAME_BYTES);
  assert.throws(() => encodeClientFrameV2({ ...frame, text: text + 'a' }), { code: 'size' });
  return text;
}

/** 独立发送端：按协议上限构造预览和正文，不受浏览器重新压缩、输入框规范化影响。 */
export async function sendLargeMessage(world, slot, maximum) {
  const owner = await Client.connect(world.server.port, 'owner');
  try {
    await pair(world, owner);
    await subscribe(owner, world.device);
    const send = frame => session(owner, world, slot, frame);
    const { leaf_id } = await send(sessionFrame(slot, 'session_hello', { tool_details: 1 }));
    const caps = await send(sessionFrame(slot, 'attachment_capabilities_request', { leaf_id }));
    assert.equal(caps.max_attachments, 20);
    const attachment_ids = [];
    for (let i = 0; i < caps.max_attachments; ++i) {
      const bytes = jpeg(i);
      const mime_type = 'image/jpeg';
      const common = { protocol_version: PROTOCOL_VERSION, channel_id: 'healthy', session_id: slot.session_id,
        upload_scope: caps.upload_scope, upload_id: randomUUID() };
      const upload = (type, args) => send({ type, id: randomUUID(), ...common, ...args });
      const descriptor = { file_name: `图-${i + 1}.jpg`, mime_type, byte_length: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        preview: { mime_type, byte_length: bytes.length, width: 16, height: 8, data: bytes.toString('base64') } };
      assert.equal((await upload('attachment_begin', descriptor)).status, 'receiving');
      assert.equal((await upload('upload', { offset: 0, bytes })).received_bytes, bytes.length);
      const done = await upload('attachment_finish', {});
      assert.equal(done.status, 'complete');
      assert.deepEqual(done.attachment, { ...descriptor, attachment_id: done.attachment.attachment_id });
      attachment_ids.push(done.attachment.attachment_id);
    }
    const frame = sessionFrame(slot, 'user_message', { leaf_id, text: '', client_request_id: randomUUID(), attachment_ids });
    if (maximum) frame.text = maxWireText(frame);
    assert.equal((await send(frame)).status, 'received');
    // 保持发送端在线直到正式投递，避免把 received 当作 committed。
    const packet = await owner.next(value => value.type === 'route' && value.purpose === 'session'
      && decodeServerFrameV2(Buffer.from(value.ct, 'base64')).in_reply_to === frame.id, 15_000);
    const receipt = decodeServerFrameV2(Buffer.from(packet.ct, 'base64'));
    assert.equal(receipt.status, 'committed', `delivery: ${receipt.type} ${receipt.status} ${receipt.code ?? ''}`);
    return attachment_ids;
  } finally { await owner.close(); }
}
