import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FILE_PREVIEW_MAX_BYTES, PROTOCOL_VERSION } from '@pi-air/protocol/session';
import { inspectFile, isMp4File } from '../dist/worker/files/content-type.js';
import { discoverPosterTools } from '../dist/worker/files/poster-tools.js';
import { FileReaderRuntime } from '../dist/worker/files/reader.js';

const tag = value => Buffer.from(value, 'latin1');
const concat = (...parts) => Buffer.concat(parts);
function u32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}
function le32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}
function box(type, ...parts) {
  const payload = concat(...parts);
  return concat(u32(payload.length + 8), tag(type), payload);
}

function waveChunk(type, bytes) {
  return concat(tag(type), le32(bytes.length), bytes, Buffer.alloc(bytes.length % 2));
}
function pcmFormat() {
  const format = Buffer.alloc(16);
  format.writeUInt16LE(1, 0);
  format.writeUInt16LE(1, 2);
  format.writeUInt32LE(8000, 4);
  format.writeUInt32LE(16000, 8);
  format.writeUInt16LE(2, 12);
  format.writeUInt16LE(16, 14);
  return format;
}
function wave(...chunks) {
  const body = concat(tag('WAVE'), ...chunks);
  return concat(tag('RIFF'), le32(body.length), body);
}
const wav = (format = pcmFormat()) => wave(waveChunk('fmt ', format), waveChunk('data', Buffer.alloc(40)));

function mp3Frame(padded = false) {
  // MPEG-1 Layer III, 128 kb/s, 44.1 kHz; 无主数据/边信息的静音帧。
  const frame = Buffer.alloc(padded ? 418 : 417);
  frame.set([0xff, 0xfb, padded ? 0x92 : 0x90, 0]);
  return frame;
}
const mp3 = (...frames) => concat(...(frames.length ? frames : [mp3Frame(), mp3Frame(true), mp3Frame()]));
function id3(size, footer = false) {
  return Buffer.from([0x49, 0x44, 0x33, 4, 0, footer ? 0x10 : 0, ...[21, 14, 7, 0].map(shift => (size >> shift) & 0x7f)]);
}

function virtual(segments, calls = [], fill = 0) {
  return { async read(buffer, start, length, position) {
    assert.ok(Number.isSafeInteger(position) && position >= 0);
    calls.push([position, length]);
    buffer.fill(fill, start, start + length);
    for (const [at, bytes] of segments) {
      const begin = Math.max(at, position);
      const end = Math.min(at + bytes.length, position + length);
      if (begin < end) bytes.copy(buffer, start + begin - position, begin - at, end - at);
    }
    return { bytesRead: length };
  } };
}
const probe = (bytes, name = 'sample.bin') => inspectFile(virtual([[0, bytes]]), bytes.length, name, 'publication');

function timed(type, length, value = 1) {
  const bytes = Buffer.alloc(length);
  bytes.writeUInt32BE(value, 12);
  return box(type, bytes);
}
function track(handler, codec) {
  const video = handler === 'vide';
  const sampleEntry = Buffer.alloc(video ? 78 : 28);
  sampleEntry.writeUInt16BE(1, 6);
  if (video) {
    sampleEntry.writeUInt16BE(16, 24);
    sampleEntry.writeUInt16BE(16, 26);
  } else {
    sampleEntry.writeUInt16BE(2, 16);
    sampleEntry.writeUInt16BE(16, 18);
    sampleEntry.writeUInt16BE(44100, 24);
  }
  const esds = box('esds', u32(0), Buffer.from('0319000100041140150000000001f4000001f40005021210060102', 'hex'));
  const entry = box(codec, sampleEntry, ...(codec === 'mp4a' ? [esds] : []));
  const stsd = box('stsd', u32(0), u32(1), entry);
  const tables = video ? [] : [
    box('stts', u32(0), u32(1), u32(1), u32(1024)), box('stsc', u32(0), u32(1), u32(1), u32(1), u32(1)),
    box('stsz', u32(0), u32(6), u32(1)), box('stco', u32(0), u32(1), u32(28)),
  ];
  const dinf = box('dinf', box('dref', u32(0), u32(1), box('url ', u32(1))));
  const media = box('minf', box(video ? 'vmhd' : 'smhd', u32(video ? 1 : 0), Buffer.alloc(video ? 8 : 4)), dinf, box('stbl', stsd, ...tables));
  const hdlr = box('hdlr', u32(0), u32(0), tag(handler), Buffer.alloc(13));
  return box('trak', timed('tkhd', 84, video ? 2 : 1), box('mdia', timed('mdhd', 24), hdlr, media));
}
const fileType = brand => box('ftyp', tag(brand), u32(0), tag('isom'));
const movie = (...tracks) => box('moov', timed('mvhd', 100), ...tracks);
function iso(brand, ...tracks) {
  return concat(fileType(brand), box('mdat', Buffer.alloc(6)), movie(...tracks));
}

const scope = { ownerId: 'owner', channelId: 'channel', deviceId: 'device', slotId: 'slot', projectId: 'project', sessionId: 'session', aclRevision: 0 };
const sources = [
  { type: 'file_open', publication_id: 'publication' },
  { type: 'file_attachment_open', attachment_id: 'attachment' },
  { type: 'file_reference_open', reference: { event_id: 'message', block_index: 0, offset: 0 } },
];

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pi-air-audio-preview-'));
  const path = join(root, 'unknown.bin');
  let expected;
  let id = 0;
  const reader = new FileReaderRuntime({ isCurrent: () => true,
    resolve: (_scope, source) => ({ sourcePath: path, recheck: async () => {},
      ...(source.kind === 'attachment' && { byteLength: expected.length, sha256: createHash('sha256').update(expected).digest('hex') }) }) });
  const request = frame => reader.handle({ protocol_version: PROTOCOL_VERSION, id: `audio-${++id}`,
    channel_id: scope.channelId, session_id: scope.sessionId, ...frame }, scope);
  t.after(async () => { await reader.dispose(); await rm(root, { force: true, recursive: true }); });
  return { root, path, reader, request, put: async bytes => { expected = bytes; await writeFile(path, bytes); } };
}

async function checkSources(f, bytes, mimeType, kind) {
  await f.put(bytes);
  assert.equal((await f.reader.inspectForPublication(f.path)).mimeType, mimeType);
  for (const frame of sources) {
    const opened = await f.request(frame);
    const expected = kind === 'audio' && frame.type !== 'file_open' ? 'none' : kind;
    assert.equal(opened.type, 'file_opened');
    assert.deepEqual(opened.preview, { kind: expected });
    if (expected !== 'none') assert.equal(opened.mime_type, mimeType);
    if (frame.type === 'file_attachment_open') {
      assert.deepEqual(await f.reader.readRange({ transfer_id: opened.transfer_id, offset: 0, length: 8 }, scope), { code: 'permission_denied' });
      assert.equal((await f.request({ type: 'file_digest', transfer_id: opened.transfer_id })).type, 'file_digest_result');
    }
    const leading = await f.reader.readRange({ transfer_id: opened.transfer_id, offset: 0, length: 8 }, scope);
    assert.deepEqual(leading.bytes, bytes.subarray(0, 8));
    assert.equal((await f.request({ type: 'file_close', transfer_id: opened.transfer_id })).type, 'file_closed');
  }
}

test('发布和 publication 打开认可内容，不给附件、正文或旧候选类型音频资格；有音轨的视频保持视频', async t => {
  const f = await fixture(t);
  await checkSources(f, mp3(), 'audio/mpeg', 'audio');
  await checkSources(f, wav(), 'audio/wav', 'audio');
  await checkSources(f, iso('M4A ', track('soun', 'mp4a')), 'audio/mp4', 'audio');
  const video = iso('isom', track('soun', 'mp4a'), track('vide', 'avc1'));
  await checkSources(f, video, 'video/mp4', 'video');
  assert.equal(await isMp4File(virtual([[0, video]]), video.length), true);
  const m4a = iso('M4A ', track('soun', 'mp4a'));
  assert.equal(await isMp4File(virtual([[0, m4a]]), m4a.length), false);

  const original = wav();
  await f.put(original);
  assert.equal((await f.reader.inspectForPublication(f.path)).mimeType, 'audio/wav');
  await f.put(Buffer.alloc(original.length, 'x'));
  const replacement = await f.request(sources[0]);
  assert.equal(replacement.mime_type, 'text/plain');
  assert.deepEqual(replacement.preview, { kind: 'text' });
});

test('MP3 验证标签、连续帧及 VBR/padding，WAV 验证块和参数；后缀不授试听', async () => {
  const header = id3(4, true);
  const tagged = concat(header, Buffer.alloc(4), tag('3DI'), header.subarray(3), mp3(), tag('TAG'), Buffer.alloc(125));
  assert.deepEqual((await probe(tagged)).preview, { kind: 'audio' });
  const vbr = Buffer.alloc(522); // MPEG-1 Layer III, 160 kb/s，仍为同一采样率。
  vbr.set([0xff, 0xfb, 0xa0, 0]);
  assert.deepEqual((await probe(mp3(mp3Frame(), vbr))).preview, { kind: 'audio' });
  const junk = waveChunk('JUNK', tag('x'));
  assert.deepEqual((await probe(wave(junk, waveChunk('fmt ', pcmFormat()), waveChunk('data', Buffer.alloc(12))))).preview, { kind: 'audio' });
  const extensible = concat(pcmFormat(), Buffer.from('16001000040000000100000000001000800000aa00389b71', 'hex'));
  extensible.writeUInt16LE(0xfffe, 0);
  assert.deepEqual((await probe(wav(extensible))).preview, { kind: 'audio' });
  const badSyncSafe = id3(0);
  badSyncSafe[9] = 0x80;
  const badRate = pcmFormat(); badRate.writeUInt32LE(16001, 8);
  const nonPcm = pcmFormat(); nonPcm.writeUInt16LE(3, 0);
  const highBit = wav(); highBit[0] |= 0x80;
  for (const [name, bytes] of [
    ['spoof.wav', tag('not an audio file')], ['tag-only.mp3', id3(0)], ['bad-tag.mp3', concat(badSyncSafe, mp3())],
    ['false-tag-footer.mp3', concat(id3(0, true), mp3())], ['one-frame.mp3', mp3Frame()], ['cut.mp3', mp3().subarray(0, -1)],
    ['bad-boundary.mp3', concat(mp3Frame(), Buffer.of(0), mp3())], ['pcm-cut.wav', wav().subarray(0, -1)], ['high-bit.wav', highBit],
    ['rate.wav', wav(badRate)], ['float.wav', wav(nonPcm)], ['empty.wav', wave(waveChunk('fmt ', pcmFormat()), waveChunk('data', Buffer.alloc(0)))],
    ['unaligned.wav', wave(waveChunk('fmt ', pcmFormat()), waveChunk('data', Buffer.alloc(1)))],
    ['aac.mp3', Buffer.from('fff15080017ffc0000000000fff15080017ffc0000000000', 'hex')],
    ['alac.m4a', iso('M4A ', track('soun', 'alac'))], ['protected.m4a', iso('M4A ', track('soun', 'enca'))],
    ['unknown-track.m4a', iso('M4A ', track('soun', 'mp4a'), track('meta', 'mett'))],
    ['cut.m4a', iso('M4A ', track('soun', 'mp4a')).subarray(0, -1)],
  ]) assert.notEqual((await probe(bytes, name)).preview.kind, 'audio', name);
});

test('超 50 MiB 的试听仅稀疏识别合格交付音频，不突破普通预览门禁和元数据预算', async () => {
  const length = FILE_PREVIEW_MAX_BYTES + 2;
  const wavHeader = concat(tag('RIFF'), le32(length - 8), tag('WAVE'), waveChunk('fmt ', pcmFormat()), tag('data'), le32(length - 44));
  const frames = mp3();
  const endOfTag = length - frames.length;
  const streams = [
    ['audio/wav', [[0, wavHeader]]],
    ['audio/mpeg', [[0, id3(endOfTag - 10)], [endOfTag, frames]]],
  ];
  for (const [mimeType, segments] of streams) {
    const calls = [];
    const handle = virtual(segments, calls);
    assert.deepEqual(await inspectFile(handle, length, 'fake.txt', 'publication'), { mimeType, preview: { kind: 'audio' } });
    assert.ok(calls.length <= 10);
    assert.ok(calls.reduce((total, [, size]) => total + size, 0) < 1024);
    assert.ok(calls.some(([position]) => position >= length - frames.length));
    for (const source of ['attachment', 'reference']) {
      assert.deepEqual((await inspectFile(handle, length, 'fake.txt', source)).preview, { kind: 'none' });
    }
  }
  for (const [kind, brand, tracks] of [
    ['audio', 'M4A ', [track('soun', 'mp4a')]], ['video', 'isom', [track('soun', 'mp4a'), track('vide', 'avc1')]],
  ]) {
    const moov = movie(...tracks);
    const at = length - moov.length;
    const calls = [];
    const handle = virtual([[0, concat(fileType(brand), u32(at - 20), tag('mdat'))], [at, moov]], calls);
    for (const source of ['publication', 'attachment', 'reference']) {
      const expected = source === 'publication' || kind === 'video' ? kind : 'none';
      assert.deepEqual((await inspectFile(handle, length, 'unknown.bin', source)).preview, { kind: expected });
    }
    assert.ok(calls.every(([position, size]) => position + size <= 28 || position >= at));
    assert.ok(calls.reduce((total, [, size]) => total + size, 0) < 4 * 1024);
  }
  const excessChunks = wave(waveChunk('fmt ', pcmFormat()), ...Array.from({ length: 160 }, () => waveChunk('JUNK', Buffer.alloc(0))),
    waveChunk('data', Buffer.alloc(2)));
  assert.equal((await probe(excessChunks)).preview.kind, 'none');
  const calls = [];
  const textHandle = virtual([], calls, 0x61);
  assert.equal((await inspectFile(textHandle, length, 'sample.txt', 'publication')).preview.kind, 'none');
  assert.ok(calls.reduce((total, [, size]) => total + size, 0) <= 64 * 1024);
  assert.equal((await inspectFile(textHandle, FILE_PREVIEW_MAX_BYTES, 'sample.txt', 'publication')).preview.kind, 'text');
});

test('FFmpeg 生成的隔离静音样本可解码且被识别，不依赖文件后缀', async t => {
  const f = await fixture(t);
  const tools = await discoverPosterTools(process.env.PATH, [f.root]);
  if (!tools.ffmpeg) return t.skip('installed FFmpeg unavailable');
  const ffmpeg = (...args) => execFileSync(tools.ffmpeg, ['-nostdin', '-v', 'error', ...args],
    { cwd: f.root, env: { HOME: f.root, LC_ALL: 'C' }, timeout: 5000 });
  for (const [name, codec, mimeType, kind] of [
    ['sample.wav', 'pcm_s16le', 'audio/wav', 'audio'], ['sample.mp3', 'libmp3lame', 'audio/mpeg', 'audio'],
    ['sample.m4a', 'aac', 'audio/mp4', 'audio'], ['video.mp4', 'aac', 'video/mp4', 'video'],
  ]) {
    const path = join(f.root, name);
    ffmpeg('-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
      ...(kind === 'video' ? ['-f', 'lavfi', '-i', 'color=black:s=32x32:r=10', '-c:v', 'mpeg4'] : []),
      '-t', '0.25', '-c:a', codec, path);
    ffmpeg('-i', path, '-f', 'null', '-');
    await checkSources(f, await readFile(path), mimeType, kind);
  }
});
