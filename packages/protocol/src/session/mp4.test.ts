import { describe, expect, it, vi } from 'vitest';
import { isMp4Video } from './mp4.js';

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

function u64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value);
  return bytes;
}

function tag(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function box(type: string, ...payload: Uint8Array[]): Uint8Array {
  return concat(u32(8 + payload.reduce((sum, bytes) => sum + bytes.byteLength, 0)), tag(type), ...payload);
}

function fileType(major = 'isom', ...compatible: string[]): Uint8Array {
  return box('ftyp', tag(major), u32(0), ...compatible.map(tag));
}

function timedHeader(type: string, length: number, version = 0): Uint8Array {
  const payload = new Uint8Array(length + 12 * version);
  payload[0] = version;
  new DataView(payload.buffer).setUint32(version === 1 ? 20 : 12, 1);
  return box(type, payload);
}

function handler(type: string): Uint8Array {
  return box('hdlr', u32(0), u32(0), tag(type), new Uint8Array(13));
}

function mediaInfo(): Uint8Array {
  const visual = new Uint8Array(78);
  const fields = new DataView(visual.buffer);
  fields.setUint16(6, 1);
  fields.setUint16(24, 16);
  fields.setUint16(26, 16);
  const descriptions = box('stsd', u32(0), u32(1), box('avc1', visual));
  return box('minf', box('vmhd', u32(1), new Uint8Array(8)), box('stbl', descriptions));
}

function track(type: string, info = mediaInfo()): Uint8Array {
  return box('trak', timedHeader('tkhd', 84, 1), box('mdia', timedHeader('mdhd', 24), handler(type), info));
}

function movie(...tracks: Uint8Array[]): Uint8Array {
  return box('moov', timedHeader('mvhd', 100), ...tracks);
}

function sample(...parts: Uint8Array[]): Uint8Array {
  return concat(fileType(), ...parts);
}

const MEDIA_DATA = box('mdat', Uint8Array.of(1, 2, 3));
const VIDEO_MOVIE = movie(track('vide'));
const AUDIO_TRACK = track('soun', box('minf', box('smhd', new Uint8Array(8))));
const COMPLETE = sample(VIDEO_MOVIE, MEDIA_DATA);

function detect(bytes: Uint8Array): Promise<boolean> {
  return isMp4Video(bytes.byteLength, async (offset, length) => bytes.subarray(offset, offset + length));
}

// 真实 16×16、单帧的 fragmented MP4：FFmpeg lavfi color → libx264，移除 SEI 以压缩夹具。
const REAL_MP4 = [
  'AAAAHGZ0eXBpc281AAACAGlzbzVpc282bXA0MQAAAuxtb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAAAAABAAABAAAA',
  'AAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAC',
  'AAAB73RyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAA',
  'AAEAAAAAAAAAAAAAAAAAAEAAAAAAEAAAABAAAAAAAYttZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAEAAAAAAAFXEAAAAAAAt',
  'aGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAE2bWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAA',
  'JGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAA9nN0YmwAAACqc3RzZAAAAAAAAAABAAAAmmF2YzEAAAAAAAAA',
  'AQAAAAAAAAAAAAAAAAAAAAAAEAAQAEgAAABIAAAAAAAAAAEUTGF2YzYzLjEuMTAxIGxpYngyNjQAAAAAAAAAAAAAAAAY//8A',
  'AAA0YXZjQwFkAAr/4QAXZ2QACqzZXsBEAAADAAQAAAMACDxIllgBAAZo6+PLIsD9+PgAAAAAEHBhc3AAAAABAAAAAQAAABBz',
  'dHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAAKG12ZXgA',
  'AAAgdHJleAAAAAAAAAABAAAAAQAAAAAAAAAAAAAAAAAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJh',
  'cHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZmNjMuMS4xMDEAAABobW9vZgAAABBtZmhk',
  'AAAAAAAAAAEAAABQdHJhZgAAABx0ZmhkAAIAOAAAAAEAAEAAAAAAGgEBAAAAAAAUdGZkdAEAAAAAAAAAAAAAAAAAABh0cnVu',
  'AAAABQAAAAEAAABwAgAAAAAAACJtZGF0AAAAFmWIhAAV//7sz34FNyA8i/WUCHS1b4EAAABDbWZyYQAAACt0ZnJhAQAAAAAA',
  'AAEAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAwgBAQEAAAAQbWZybwAAAAAAAABD',
].join('');

describe('isMp4Video', () => {
  it('识别真实含视频样本的 fragmented MP4', async () => {
    const bytes = Uint8Array.from(atob(REAL_MP4), (byte) => byte.charCodeAt(0));
    await expect(detect(bytes)).resolves.toBe(true);
    await expect(detect(bytes.subarray(0, -1))).resolves.toBe(false);
  });

  it('接受正常主品牌、兼容品牌、索引在前和延伸到 EOF 的 mdat', async () => {
    await expect(detect(COMPLETE)).resolves.toBe(true);
    await expect(detect(sample(movie(AUDIO_TRACK, track('vide')), MEDIA_DATA))).resolves.toBe(true);
    const compatible = concat(box('free'), fileType('test', 'mp42'), VIDEO_MOVIE, u32(0), tag('mdat'), Uint8Array.of(1));
    await expect(detect(compatible)).resolves.toBe(true);
  });

  it.each([512 * 1024, 2 ** 32 + 16])('仅检查 box 头，跳过大小为 %s 的 mdat 后找到索引', async (size) => {
    const prefix = concat(fileType(), size < 2 ** 32
      ? concat(u32(size), tag('mdat'))
      : concat(u32(1), tag('mdat'), u64(BigInt(size))));
    const index = fileType().byteLength + size;
    const read = vi.fn(async (offset: number, length: number) => {
      if (offset + length <= prefix.byteLength) return prefix.subarray(offset, offset + length);
      if (offset >= index) return VIDEO_MOVIE.subarray(offset - index, offset - index + length);
      throw new Error('不应读取 mdat 附带的数据');
    });
    await expect(isMp4Video(index + VIDEO_MOVIE.byteLength, read)).resolves.toBe(true);
    expect(read).toHaveBeenCalledWith(index, 8);
    expect(read.mock.calls.reduce((sum, [, length]) => sum + length, 0)).toBeLessThan(1024);
  });

  it('排除非 MP4 品牌、混有不支持品牌、纯音频和伪造视频轨', async () => {
    for (const brands of [
      fileType('test'), fileType('avif', 'isom'), fileType('heic', 'mp42'),
      fileType('qt  ', 'mp42'), fileType('isom', 'qt  '), fileType('M4A ', 'isom'),
    ]) await expect(detect(concat(brands, VIDEO_MOVIE, MEDIA_DATA))).resolves.toBe(false);

    const emptyEntry = box('stsd', u32(0), u32(1), box('avc1'));
    const invalidInfo = box('minf', box('vmhd', u32(1), new Uint8Array(8)), box('stbl', emptyEntry));
    for (const bytes of [
      fileType(), sample(MEDIA_DATA), sample(VIDEO_MOVIE),
      sample(movie(AUDIO_TRACK), MEDIA_DATA),
      sample(box('moov', tag('trakmdiavide')), MEDIA_DATA),
      sample(movie(track('vide', box('minf'))), MEDIA_DATA),
      sample(movie(track('vide', invalidInfo)), MEDIA_DATA),
    ]) await expect(detect(bytes)).resolves.toBe(false);
  });

  it('拒绝越出父容器、尺寸溢出、截断尾部和重复必需 box', async () => {
    const escaped = box('moov', timedHeader('mvhd', 100), u32(16), tag('trak'));
    for (const bytes of [
      sample(escaped, MEDIA_DATA), sample(VIDEO_MOVIE, MEDIA_DATA.subarray(0, -1)),
      sample(VIDEO_MOVIE, MEDIA_DATA, Uint8Array.of(0)), sample(VIDEO_MOVIE, MEDIA_DATA, VIDEO_MOVIE),
      sample(VIDEO_MOVIE, concat(u32(1), tag('mdat'), u64(2n ** 63n))),
      sample(VIDEO_MOVIE, box('mdat')), sample(VIDEO_MOVIE, MEDIA_DATA, fileType()),
      sample(box('moov', timedHeader('mvhd', 100), u32(0), tag('free')), MEDIA_DATA),
    ]) await expect(detect(bytes)).resolves.toBe(false);
    await expect(isMp4Video(COMPLETE.byteLength, async (offset, length) =>
      COMPLETE.subarray(offset, Math.min(offset + length, COMPLETE.byteLength - 1)))).resolves.toBe(false);
  });

  it('限制结构读取次数和元数据请求总量（短读也计费）', async () => {
    const manyBoxes = sample(...Array.from({ length: 5000 }, () => box('free')), VIDEO_MOVIE, MEDIA_DATA);
    const reads = vi.fn(async (offset: number, length: number) => manyBoxes.subarray(offset, offset + length));
    await expect(isMp4Video(manyBoxes.byteLength, reads)).resolves.toBe(false);
    expect(reads).toHaveBeenCalledTimes(4096);

    const manyBrands = concat(box('ftyp', tag('isom'), u32(0), new Uint8Array(60 * 1024)), VIDEO_MOVIE, MEDIA_DATA);
    const short = vi.fn(async (offset: number, length: number) => manyBrands.subarray(offset, offset + (length > 8 ? 1 : length)));
    await expect(isMp4Video(manyBrands.byteLength, short)).resolves.toBe(false);
    expect(short).toHaveBeenCalledTimes(2);
    expect(short.mock.calls.reduce((sum, [, length]) => sum + length, 0)).toBeLessThanOrEqual(64 * 1024);
  });

  it('拒绝不安全文件长度，支持正常短读并传递 IO 异常', async () => {
    const failure = new Error('IO');
    const read = vi.fn(async () => { throw failure; });
    for (const length of [Number.MAX_SAFE_INTEGER + 1, NaN, -1, 8.5]) await expect(isMp4Video(length, read)).resolves.toBe(false);
    expect(read).not.toHaveBeenCalled();
    await expect(isMp4Video(COMPLETE.byteLength, async (offset) => COMPLETE.subarray(offset, offset + 1))).resolves.toBe(true);
    await expect(isMp4Video(COMPLETE.byteLength, read)).rejects.toBe(failure);
  });
});
