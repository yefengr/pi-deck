import type { ImageStructureReader } from './image-structure.js';

const WAV_MAX_CHUNKS = 128;
const WAV_PCM = 0x0001;
const WAV_EXTENSIBLE = 0xfffe;
const PCM_SUBFORMAT = Buffer.from('0100000000001000800000aa00389b71', 'hex');
const MPEG1_LAYER3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_LAYER3_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MPEG_SAMPLE_RATES = [44_100, 48_000, 32_000];
const MP3_MIN_FRAMES = 2;
const MP3_MAX_FRAME_BYTES = 1441; // 低采样率下的最大合法码率及一个 padding 字节。
const ID3V1_BYTES = 128;
const ID3V2_HEADER_BYTES = 10;

type MimeType = 'audio/mpeg' | 'audio/wav';
type Mp3Frame = { length: number; version: number; sampleRate: number };

export async function inspectAudio(reader: ImageStructureReader): Promise<MimeType | undefined> {
  if (reader.byteLength < 4) return undefined;
  const head = await reader.get(0, Math.min(12, reader.byteLength));
  if (!head) return undefined;
  if (head.length === 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WAVE') {
    return await wav(reader, head) ? 'audio/wav' : undefined;
  }
  if (head.toString('latin1', 0, 3) === 'ID3' || mp3Frame(head, 0)) {
    return await mp3(reader, head) ? 'audio/mpeg' : undefined;
  }
  return undefined;
}

async function pcmAlignment(reader: ImageStructureReader, position: number, size: number): Promise<number | undefined> {
  if (size < 16) return undefined;
  const fmt = await reader.get(position, Math.min(size, 40));
  if (!fmt) return undefined;
  const format = fmt.readUInt16LE(0);
  const channels = fmt.readUInt16LE(2);
  const sampleRate = fmt.readUInt32LE(4);
  const byteRate = fmt.readUInt32LE(8);
  const alignment = fmt.readUInt16LE(12);
  const bits = fmt.readUInt16LE(14);
  if (!channels || !sampleRate || ![8, 16, 24, 32].includes(bits)
    || alignment !== channels * bits / 8 || byteRate !== sampleRate * alignment) return undefined;
  if (format === WAV_PCM && (size === 16 || (size === 18 && fmt.readUInt16LE(16) === 0))) return alignment;
  if (format !== WAV_EXTENSIBLE || size < 40 || fmt.readUInt16LE(16) + 18 !== size) return undefined;
  const validBits = fmt.readUInt16LE(18);
  return validBits > 0 && validBits <= bits && fmt.subarray(24, 40).equals(PCM_SUBFORMAT) ? alignment : undefined;
}

async function wav(reader: ImageStructureReader, head: Buffer): Promise<boolean> {
  if (head.readUInt32LE(4) + 8 !== reader.byteLength) return false;
  let alignment = 0;
  let data = false;
  let chunks = 0;
  for (let position = 12; position < reader.byteLength;) {
    if (++chunks > WAV_MAX_CHUNKS) return false;
    const header = await reader.get(position, 8);
    if (!header) return false;
    const size = header.readUInt32LE(4);
    const payload = position + 8;
    const next = payload + size + (size % 2);
    if (next > reader.byteLength) return false;
    switch (header.toString('latin1', 0, 4)) {
      case 'fmt ':
        if (alignment) return false;
        alignment = (await pcmAlignment(reader, payload, size)) ?? 0;
        if (!alignment) return false;
        break;
      case 'data':
        if (data || !alignment || !size || size % alignment !== 0) return false;
        data = true;
        break;
    }
    // 按偶数字节对齐跳过内容，不读取大块 PCM 或附带数据。
    position = next;
  }
  return data && Boolean(await reader.get(reader.byteLength - 1, 1));
}

function syncSafe(bytes: Buffer): number | undefined {
  if (bytes.length !== 4 || bytes.some(byte => byte >= 0x80)) return undefined;
  return bytes.reduce((value, byte) => value * 128 + byte, 0);
}

async function validId3Extension(reader: ImageStructureReader, version: number, tagSize: number): Promise<boolean> {
  if (tagSize < 6) return false;
  const ext = await reader.get(ID3V2_HEADER_BYTES, Math.min(tagSize, 15));
  if (!ext) return false;
  if (version === 3) {
    const length = ext.readUInt32BE(0);
    const flags = ext.readUInt16BE(4);
    return (flags === 0 || flags === 0x8000) && length === (flags ? 10 : 6)
      && length + 4 <= tagSize && ext.readUInt32BE(6) <= tagSize - length - 4;
  }
  const length = syncSafe(ext.subarray(0, 4));
  const flags = ext[5]!;
  if (!length || length > ext.length || ext[4] !== 1 || (flags & ~0x70)) return false;
  let cursor = 6;
  for (const [flag, size] of [[0x40, 0], [0x20, 5], [0x10, 1]] as const) {
    if (!(flags & flag)) continue;
    if (ext[cursor] !== size || cursor + 1 + size > length) return false;
    if (flag === 0x20 && (ext[cursor + 1]! > 0x0f || syncSafe(ext.subarray(cursor + 2, cursor + 6)) === undefined)) return false;
    cursor += 1 + size;
  }
  return cursor === length;
}

async function id3End(reader: ImageStructureReader, head: Buffer): Promise<number | undefined> {
  if (head.toString('latin1', 0, 3) !== 'ID3') return 0;
  if (head.length < ID3V2_HEADER_BYTES) return undefined;
  const version = head[3]!;
  const flags = head[5]!;
  const validFlags = version === 2 ? 0xc0 : version === 3 ? 0xe0 : 0xf0;
  const tagSize = syncSafe(head.subarray(6, ID3V2_HEADER_BYTES));
  if (version < 2 || version > 4 || head[4] === 0xff || (flags & ~validFlags) || tagSize === undefined) return undefined;
  const bodyEnd = ID3V2_HEADER_BYTES + tagSize;
  if (bodyEnd > reader.byteLength) return undefined;
  if (version !== 2 && (flags & 0x40) && !await validId3Extension(reader, version, tagSize)) return undefined;
  if (!(flags & 0x10)) return bodyEnd;
  const footer = await reader.get(bodyEnd, ID3V2_HEADER_BYTES);
  return footer?.toString('latin1', 0, 3) === '3DI' && footer.subarray(3).equals(head.subarray(3, ID3V2_HEADER_BYTES))
    ? bodyEnd + ID3V2_HEADER_BYTES : undefined;
}

function mp3Frame(bytes: Buffer, offset: number): Mp3Frame | undefined {
  if (offset + 4 > bytes.length || bytes[offset] !== 0xff) return undefined;
  const info = bytes[offset + 1]!;
  const version = (info >> 3) & 3;
  if ((info & 0xe0) !== 0xe0 || version === 1 || ((info >> 1) & 3) !== 1) return undefined;
  const rateInfo = bytes[offset + 2]!;
  const fields = bytes[offset + 3]!;
  const mpeg1 = version === 3;
  const kbps = (mpeg1 ? MPEG1_LAYER3_KBPS : MPEG2_LAYER3_KBPS)[rateInfo >> 4];
  const rate = MPEG_SAMPLE_RATES[(rateInfo >> 2) & 3];
  if (!kbps || !rate || (fields & 3) === 2) return undefined;
  const sampleRate = rate / (mpeg1 ? 1 : version === 2 ? 2 : 4);
  const length = Math.floor((mpeg1 ? 144_000 : 72_000) * kbps / sampleRate) + ((rateInfo >> 1) & 1);
  const mono = (fields >> 6) === 3;
  const sideInfo = mpeg1 ? (mono ? 17 : 32) : (mono ? 9 : 17);
  if (length < 4 + (info & 1 ? 0 : 2) + sideInfo) return undefined;
  return { length, version, sampleRate };
}

function matchingFrame(bytes: Buffer, offset: number, expected: Mp3Frame): number {
  const frame = mp3Frame(bytes, offset);
  return frame?.version === expected.version && frame.sampleRate === expected.sampleRate ? frame.length : 0;
}

function validMp3Tail(tail: Buffer, end: number, prefixAdjacent: boolean, first: Mp3Frame): boolean {
  if (prefixAdjacent) {
    let offset = 0;
    while (offset < end) {
      const length = matchingFrame(tail, offset, first);
      if (!length) return false;
      offset += length;
    }
    return offset === end;
  }
  // 中段不预扫；在有界尾窗查找两个连续帧直达 EOF，避免放行明显的尾帧截断。
  for (let offset = 0; offset + 8 <= end; offset++) {
    const length = matchingFrame(tail, offset, first);
    if (!length || length + offset + 4 > end) continue;
    const next = matchingFrame(tail, offset + length, first);
    if (next && offset + length + next === end) return true;
  }
  return false;
}

async function mp3(reader: ImageStructureReader, head: Buffer): Promise<boolean> {
  const start = await id3End(reader, head);
  if (start === undefined) return false;
  let offset = start;
  let first: Mp3Frame | undefined;
  for (let i = 0; i < MP3_MIN_FRAMES; i++) {
    const bytes = await reader.get(offset, 4);
    if (!bytes) return false;
    const frame = mp3Frame(bytes, 0);
    if (!frame || (first && (frame.version !== first.version || frame.sampleRate !== first.sampleRate))) return false;
    first ??= frame;
    offset += frame.length;
  }
  if (offset > reader.byteLength || !first) return false;
  if (offset === reader.byteLength) return Boolean(await reader.get(offset - 1, 1));
  const tailStart = Math.max(offset, reader.byteLength - (MP3_MIN_FRAMES * MP3_MAX_FRAME_BYTES + ID3V1_BYTES));
  const tail = await reader.get(tailStart, reader.byteLength - tailStart);
  if (!tail) return false;
  if (validMp3Tail(tail, tail.length, tailStart === offset, first)) return true;
  const tagStart = tail.length - ID3V1_BYTES;
  return tagStart >= 0 && tail.toString('latin1', tagStart, tagStart + 3) === 'TAG'
    && validMp3Tail(tail, tagStart, tailStart === offset, first);
}
