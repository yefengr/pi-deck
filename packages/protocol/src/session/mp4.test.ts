import { describe, expect, it, vi } from 'vitest';
import { inspectMp4, isMp4Video } from './index.js';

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

function timedHeader(type: string, length: number, version = 0, value = 1): Uint8Array {
  const payload = new Uint8Array(length + 12 * version);
  payload[0] = version;
  new DataView(payload.buffer).setUint32(version === 1 ? 20 : 12, value);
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

function track(type: string, info = mediaInfo(), id = 1): Uint8Array {
  return box('trak', timedHeader('tkhd', 84, 1, id), box('mdia', timedHeader('mdhd', 24), handler(type), info));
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

function readBytes(bytes: Uint8Array) {
  return async (offset: number, length: number) => bytes.subarray(offset, offset + length);
}

function detect(bytes: Uint8Array): Promise<boolean> {
  return isMp4Video(bytes.byteLength, readBytes(bytes));
}

function inspect(bytes: Uint8Array) {
  return inspectMp4(bytes.byteLength, readBytes(bytes));
}

function esds(config = Uint8Array.of(0x12, 0x10), indication = 0x40) {
  function descr(type: number, ...parts: Uint8Array[]) {
    const body = concat(...parts);
    return concat(Uint8Array.of(type, body.length), body);
  }
  const decoder = descr(4, Uint8Array.of(indication, 0x15), new Uint8Array(11), descr(5, config));
  return box('esds', u32(0), descr(3, Uint8Array.of(0, 1, 0), decoder, descr(6, Uint8Array.of(2))));
}

function audioEntry(type = 'mp4a', extensions = [esds()], reference = 1) {
  const body = new Uint8Array(28);
  const fields = new DataView(body.buffer);
  fields.setUint16(6, reference);
  fields.setUint16(16, 2);
  fields.setUint16(18, 16);
  fields.setUint16(24, 44100);
  return box(type, body, ...extensions);
}

function audioTrack(offset: number, options: {
  id?: number; entry?: Uint8Array; header?: Uint8Array; dref?: Uint8Array; tables?: Uint8Array[]; count?: number;
} = {}) {
  const descriptions = box('stsd', u32(0), u32(options.count ?? 1), options.entry ?? audioEntry());
  const tables = options.tables ?? [
    box('stts', u32(0), u32(1), u32(1), u32(1024)),
    box('stsc', u32(0), u32(1), u32(1), u32(1), u32(1)),
    box('stsz', u32(0), u32(3), u32(1)),
    box('co64', u32(0), u32(1), u64(BigInt(offset))),
  ];
  const reference = options.dref ?? box('url ', u32(1));
  const dinf = box('dinf', box('dref', u32(0), u32(1), reference));
  return track('soun', box('minf', options.header ?? box('smhd', new Uint8Array(8)), dinf, box('stbl', descriptions, ...tables)), options.id);
}

const M4A_TYPE = fileType('M4A ', 'isom');
const FIRST_SAMPLE = M4A_TYPE.byteLength + 8;
const AAC_TRACK = audioTrack(FIRST_SAMPLE);

function audioFile(...tracks: Uint8Array[]): Uint8Array {
  return concat(M4A_TYPE, MEDIA_DATA, movie(...tracks));
}

// 真实静音 AAC-LC：FFmpeg lavfi anullsrc (44.1 kHz mono, 30 ms) → AAC → iPod/M4A。
const REAL_M4A = [
  'AAAAHGZ0eXBNNEEgAAACAE00QSBpc29taXNvMgAAAAhmcmVlAAAAI21kYXTcAExhdmM2My4xLjEwMQACMEAOARggBwEYIAcAAAMG',
  'bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAACsRAAABSsAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAA',
  'AAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAjF0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAA',
  'BSsAAAAAAAAAAAAAAAEBAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAkZWR0cwAAABxl',
  'bHN0AAAAAAAAAAEAAAUrAAAEAAABAAAAAAGpbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAACsRAAACStVxAAAAAAALWhkbHIAAAAA',
  'AAAAAHNvdW4AAAAAAAAAAAAAAABTb3VuZEhhbmRsZXIAAAABVG1pbmYAAAAQc21oZAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAA',
  'AAAAAAABAAAADHVybCAAAAABAAABGHN0YmwAAABqc3RzZAAAAAAAAAABAAAAWm1wNGEAAAAAAAAAAQAAAAAAAAAAAAEAEAAAAACs',
  'RAAAAAAANmVzZHMAAAAAA4CAgCUAAQAEgICAF0AVAAAAAAENiAAAD9oFgICABRIIVuUABoCAgAECAAAAIHN0dHMAAAAAAAAAAgAA',
  'AAIAAAQAAAAAAQAAASsAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAMAAAABAAAAIHN0c3oAAAAAAAAAAAAAAAMAAAATAAAABAAAAAQA',
  'AAAUc3RjbwAAAAAAAAABAAAALAAAABpzZ3BkAQAAAHJvbGwAAAACAAAAAf//AAAAHHNiZ3AAAAAAcm9sbAAAAAEAAAADAAAAAQAA',
  'AGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRh',
  'AAAAAQAAAABMYXZmNjMuMS4xMDE=',
].join('');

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
    await expect(inspect(bytes)).resolves.toBe('video');
    await expect(detect(bytes.subarray(0, -1))).resolves.toBe(false);
    await expect(inspect(bytes.subarray(0, -1))).resolves.toBeUndefined();
  });

  it('接受正常主品牌、兼容品牌、索引在前和延伸到 EOF 的 mdat', async () => {
    await expect(detect(COMPLETE)).resolves.toBe(true);
    const withSound = sample(movie(AUDIO_TRACK, track('vide')), MEDIA_DATA);
    await expect(detect(withSound)).resolves.toBe(true);
    await expect(inspect(withSound)).resolves.toBe('video');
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
    ]) {
      const bytes = concat(brands, VIDEO_MOVIE, MEDIA_DATA);
      await expect(detect(bytes)).resolves.toBe(false);
      await expect(inspect(bytes)).resolves.toBeUndefined();
    }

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

describe('inspectMp4 音频', () => {
  it('按 stsc 的实际分段接受短尾块，拒绝与样本表矛盾的分段', async () => {
    // ISO BMFF stsc 的每行给出这一段中每个块的样本数；末块更短时有独立一行。
    const file = (mapping: Uint8Array) => concat(M4A_TYPE, box('mdat', new Uint8Array(15)), movie(audioTrack(FIRST_SAMPLE, { tables: [
      box('stts', u32(0), u32(1), u32(5), u32(1024)), mapping,
      box('stsz', u32(0), u32(3), u32(5)),
      box('stco', u32(0), u32(2), u32(FIRST_SAMPLE), u32(FIRST_SAMPLE + 9)),
    ] })));
    const first = concat(u32(1), u32(3), u32(1));
    const last = concat(u32(2), u32(2), u32(1));
    await expect(inspect(file(box('stsc', u32(0), u32(2), first, last)))).resolves.toBe('audio');
    await expect(inspect(file(box('stsc', u32(0), u32(1), first)))).resolves.toBeUndefined();
  });

  it('核对 ER AAC Scalable 的 layerNr 和扩展标志，不把它当成 ER BSAC', async () => {
    // AOT 20, 44.1 kHz, stereo, extensionFlag=1, layerNr/resilience/extensionFlag3/epConfig=0。
    const entry = audioEntry('mp4a', [esds(Uint8Array.of(0xa2, 0x11, 0, 0))]);
    await expect(inspect(audioFile(audioTrack(FIRST_SAMPLE, { entry })))).resolves.toBe('audio');
  });

  it('识别真实静音 M4A、通用 MP4 品牌、HE-AAC 配置和多个完整 AAC 音轨', async () => {
    const bytes = Uint8Array.from(atob(REAL_M4A), (byte) => byte.charCodeAt(0));
    await expect(inspect(bytes)).resolves.toBe('audio');
    await expect(detect(bytes)).resolves.toBe(false);
    await expect(inspect(bytes.subarray(0, -1))).resolves.toBeUndefined();

    const generic = fileType('isom', 'mp42');
    const offset = generic.byteLength + 8 + movie(AAC_TRACK).byteLength;
    const earlyIndex = concat(generic, movie(audioTrack(offset)), MEDIA_DATA);
    await expect(inspect(earlyIndex)).resolves.toBe('audio');

    const heAac = audioEntry('mp4a', [esds(Uint8Array.of(0x2b, 0x92, 0x08, 0x00))]);
    await expect(inspect(audioFile(AAC_TRACK, audioTrack(FIRST_SAMPLE, { id: 2, entry: heAac })))).resolves.toBe('audio');
  });

  it('不把含视频、未知轨或异常轨的文件降级成纯音频', async () => {
    const generic = fileType('isom', 'mp42');
    const withVideo = concat(generic, MEDIA_DATA, movie(AAC_TRACK, track('vide', mediaInfo(), 2)));
    await expect(inspect(withVideo)).resolves.toBe('video');
    await expect(detect(withVideo)).resolves.toBe(true);
    for (const bytes of [
      audioFile(AAC_TRACK, track('vide', mediaInfo(), 2)),
      concat(generic, MEDIA_DATA, movie(AAC_TRACK, track('vide', box('minf'), 2))),
      audioFile(AAC_TRACK, track('text', box('minf'), 2)),
      audioFile(AAC_TRACK, AUDIO_TRACK), audioFile(AAC_TRACK, AAC_TRACK),
      audioFile(AAC_TRACK, box('trak', timedHeader('tkhd', 84, 1, 2))),
      audioFile(audioTrack(FIRST_SAMPLE, { header: box('smhd', u32(1), u32(0)) })),
    ]) await expect(inspect(bytes)).resolves.toBeUndefined();
  });

  it('拒绝 ALAC、保护音轨、错误和截断的 AAC 描述符以及外部数据引用', async () => {
    const clipped = esds().subarray(8, -1);
    const badLength = esds().slice(8);
    badLength[5] = 0x7f;
    const protections = box('sinf', box('frma', tag('mp4a')));
    for (const entry of [
      audioEntry('alac', [box('alac', new Uint8Array(28))]), audioEntry('enca', [protections]),
      audioEntry('mp4a', [esds(), protections]), audioEntry('mp4a', [esds(), esds()]),
      audioEntry('mp4a', []), audioEntry('mp4a', [box('esds', clipped)]), audioEntry('mp4a', [box('esds', badLength)]),
      audioEntry('mp4a', [esds(Uint8Array.of(0x12))]), audioEntry('mp4a', [esds(Uint8Array.of(0x16, 0x90))]),
      audioEntry('mp4a', [esds(Uint8Array.of(0x42, 0x10))]), audioEntry('mp4a', [esds(undefined, 0x6b)]),
      audioEntry('mp4a', [esds(Uint8Array.of(0x12, 0x10, 0x56, 0xe5, 0xf8))]), // SBR 标记有效但频率配置截断
      audioEntry('mp4a', [esds()], 2),
    ]) {
      await expect(inspect(audioFile(audioTrack(FIRST_SAMPLE, { entry })))).resolves.toBeUndefined();
    }
    await expect(inspect(audioFile(audioTrack(FIRST_SAMPLE, { dref: box('url ', u32(0), tag('external\0')) })))).resolves.toBeUndefined();
    await expect(inspect(concat(audioFile(AAC_TRACK), box('pssh')))).resolves.toBeUndefined();
  });

  it('拒绝空媒体、缺失或错误样本索引及不受支持的容器品牌', async () => {
    const complete = movie(AAC_TRACK);
    const inconsistent = [
      box('stts', u32(0), u32(1), u32(2), u32(1024)),
      box('stsc', u32(0), u32(1), u32(1), u32(2), u32(1)),
      box('stsz', u32(0), u32(2), u32(2)),
      box('stco', u32(0), u32(1), u32(FIRST_SAMPLE)),
    ];
    for (const bytes of [
      concat(M4A_TYPE, box('mdat'), complete),
      audioFile(audioTrack(FIRST_SAMPLE - 1)), audioFile(audioTrack(FIRST_SAMPLE + 1)),
      audioFile(audioTrack(FIRST_SAMPLE, { tables: [] })), audioFile(audioTrack(FIRST_SAMPLE, { count: 2 })),
      audioFile(audioTrack(FIRST_SAMPLE, { tables: inconsistent })), // 两个 2 字节样本超出 3 字节的 mdat
      concat(fileType('M4P ', 'isom'), MEDIA_DATA, complete),
      concat(fileType('M4A ', 'qt  '), MEDIA_DATA, complete),
      concat(audioFile(AAC_TRACK), box('mdat', Uint8Array.of(1)).subarray(0, -1)),
      concat(audioFile(AAC_TRACK), movie(AAC_TRACK)),
      tag('M4A soun mp4a'), Uint8Array.of(0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc),
    ]) await expect(inspect(bytes)).resolves.toBeUndefined();
  });

  it('跳过大 mdat，用同一份读取预算核验尾部音频索引', async () => {
    const size = 2 ** 32 + 16;
    const prefix = concat(M4A_TYPE, u32(1), tag('mdat'), u64(BigInt(size)));
    const index = M4A_TYPE.byteLength + size;
    const moov = movie(audioTrack(prefix.byteLength));
    const read = vi.fn(async (offset: number, length: number) => {
      if (offset + length <= prefix.byteLength) return prefix.subarray(offset, offset + length);
      if (offset >= index) return moov.subarray(offset - index, offset - index + length);
      throw new Error('不应读取媒体样本');
    });
    await expect(inspectMp4(index + moov.byteLength, read)).resolves.toBe('audio');
    expect(read.mock.calls.reduce((sum, [, length]) => sum + length, 0)).toBeLessThan(1024);

    const padded = concat(audioFile(AAC_TRACK), ...Array.from({ length: 4075 }, () => box('free')));
    const bounded = vi.fn(readBytes(padded));
    await expect(inspectMp4(padded.byteLength, bounded)).resolves.toBeUndefined();
    expect(bounded).toHaveBeenCalledTimes(4096);

    const large = audioFile(audioTrack(FIRST_SAMPLE, { entry: audioEntry('mp4a', [box('esds', new Uint8Array(64 * 1024))]) }));
    const limited = vi.fn(readBytes(large));
    await expect(inspectMp4(large.byteLength, limited)).resolves.toBeUndefined();
    expect(limited.mock.calls.reduce((sum, [, length]) => sum + length, 0)).toBeLessThanOrEqual(64 * 1024);
  });

  it('保留正常短读、尾部不可读和 I/O 异常语义', async () => {
    const bytes = audioFile(AAC_TRACK);
    await expect(inspectMp4(bytes.byteLength, async (offset) => bytes.subarray(offset, offset + 1))).resolves.toBe('audio');
    await expect(inspectMp4(bytes.byteLength, readBytes(bytes.subarray(0, -1)))).resolves.toBeUndefined();
    const failure = new Error('I/O');
    await expect(inspectMp4(bytes.byteLength, async () => { throw failure; })).rejects.toBe(failure);
  });
});
