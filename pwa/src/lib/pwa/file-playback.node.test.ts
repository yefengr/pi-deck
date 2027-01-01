import { expect, test, vi } from 'vitest';
import { PROTOCOL_VERSION, type PublishedFileDescriptor } from '@pi-air/protocol/session';
import { FileTransferController, type FileOpened } from './file-transfer';
import type { FileTransferSend } from './file-transfer-types';

const file: PublishedFileDescriptor = { publication_id: 'voice', tool_call_id: 'publish', file_name: 'sample.wav', byte_length: 4096, mime_type: 'audio/wav' };
const scope = { deviceId: 'device', selfSenderRef: 'sender', endpointId: 'slot', sessionId: 'current', channelId: 'channel' };
const png = { mime_type: 'image/png', preview: { kind: 'image', width: 16, height: 16 } } as const;
const audio = { mime_type: 'audio/wav', preview: { kind: 'audio' } } as const;

function harness() {
  const files = new FileTransferController();
  const opening = Promise.withResolvers<FileOpened>();
  const seen = Promise.withResolvers<string>();
  const send = vi.fn<FileTransferSend>(frame => {
    if (frame.type === 'file_open') { seen.resolve(frame.id); return opening.promise; }
  });
  const read = vi.fn(async () => new Uint8Array(0));
  files.connect(scope, send, undefined, read);
  const reply = async (type: typeof png | typeof audio) => {
    opening.resolve({ type: 'file_opened', protocol_version: PROTOCOL_VERSION, in_reply_to: await seen.promise,
      session_id: scope.sessionId, target_channel_id: scope.channelId, transfer_id: 'lease', publication_id: file.publication_id,
      resume_anchor: crypto.randomUUID(), file_version: 'a'.repeat(64), byte_length: 4096, file_name: file.file_name, ...type });
  };
  return { files, seen, read, reply, frames: () => send.mock.calls.map(([frame]) => frame.type) };
}

test.each(['view', 'download'] as const)('MP4 的 %s 先开始，另一个操作不等待整件传完，也不共用句柄', async first => {
  const files = new FileTransferController();
  const clip = { ...file, file_name: 'movie.mp4', mime_type: 'video/mp4' };
  const ops: string[] = [];
  let opens = 0;
  files.connect(scope, frame => {
    if (frame.type !== 'file_open') { ops.push(`${frame.type}:${'transfer_id' in frame ? frame.transfer_id : ''}`); return; }
    const transfer_id = `open-${++opens}`;
    ops.push(transfer_id);
    return Promise.resolve({ type: 'file_opened', protocol_version: PROTOCOL_VERSION, in_reply_to: frame.id, session_id: scope.sessionId,
      target_channel_id: scope.channelId, transfer_id, publication_id: clip.publication_id, resume_anchor: crypto.randomUUID(),
      file_version: 'a'.repeat(64), byte_length: 4096, file_name: clip.file_name, mime_type: clip.mime_type, preview: { kind: 'video' } });
  }, undefined, async () => new Uint8Array(0));
  try {
    void files.open(clip, first);
    if (first === 'download') await vi.waitFor(() => expect(ops).toContain('file_digest:open-1'));
    void files.open(clip, first === 'view' ? 'download' : 'view');
    await vi.waitFor(() => expect(opens).toBe(2));
    // Node 环境没有 SW，播放失败必须仅关闭自己的句柄。
    await vi.waitFor(() => expect(files.playback(clip.publication_id)?.error).toBe('media_unavailable'));
    expect(ops).toContain('file_close:open-2');
    expect(ops).not.toContain('file_close:open-1');
    expect(files.snapshot().activeIntent).toBe('download');
    files.cancel(clip.publication_id, 'card');
    expect(ops).toContain('file_close:open-1');
  } finally { files.dispose(); }
});

test('试听核权发现已换成图片，只更新预览信息，不自动拉取图片或保存', async () => {
  const h = harness();
  try {
    h.files.listen(file);
    await h.reply(png);
    await vi.waitFor(() => expect(h.files.playback(file.publication_id)?.error).toBe('file_changed'));
    expect(h.files.snapshot().files.get(file.publication_id)).toMatchObject({ phase: 'manual', current: png });
    expect(h.frames()).toEqual(['file_open', 'file_close']);
    expect(h.read).not.toHaveBeenCalled();
  } finally { h.files.dispose(); }
});

test.each(['view', 'auto'] as const)('图片在 %s 时发现交付物改为音频，只展示新资格，不自动试听', async intent => {
  const h = harness();
  try {
    const pending = h.files.open({ ...file, mime_type: png.mime_type, file_name: 'old.png' }, intent);
    await h.reply(audio);
    await pending;
    expect(h.files.snapshot().files.get(file.publication_id)).toMatchObject({ phase: 'manual', current: audio });
    expect(h.files.playback(file.publication_id)).toBeUndefined();
    expect(h.frames()).toEqual(['file_open', 'file_close']);
    expect(h.read).not.toHaveBeenCalled();
  } finally { h.files.dispose(); }
});

test.each(['close', 'reset'] as const)('音频元数据迟到不复活已终止的试听（%s）', async reason => {
  const h = harness();
  try {
    h.files.listen(file);
    await h.seen.promise;
    if (reason === 'close') h.files.stopMedia(); else h.files.reset();
    await h.reply(audio);
    await vi.waitFor(() => expect(h.frames()).toEqual(['file_open', 'file_close']));
    expect(h.files.playback(file.publication_id)).toBeUndefined();
    expect(h.read).not.toHaveBeenCalled();
    expect(h.files.protected).toBe(false);
  } finally { h.files.dispose(); }
});
