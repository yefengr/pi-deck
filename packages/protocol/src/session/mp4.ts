// 与 Host 图像结构识别采用相同的元数据预算；头部和尾部使用同一份预算。
const MAX_READS = 4096;
const MAX_METADATA_BYTES = 64 * 1024;
const BOX_HEADER_BYTES = 8;
const MP4_BRANDS = new Set([
  'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9', 'isoA', 'isoB',
  'mp41', 'mp42', 'avc1', 'M4V ', 'M4VH', 'M4VP', 'F4V ', 'F4P ', 'dash', 'msdh', 'msix', 'cmfc', 'cmfs',
]);
// 通用 ISO BMFF 品牌也可能出现在这些文件中，不能仅凭它把文件升级为 MP4 视频。
const EXCLUDED_BRANDS = new Set([
  'qt  ', 'avif', 'avis', 'mif1', 'msf1', 'mif2', 'msf2', 'miaf', 'MiHA', 'MiHB', 'MiHE', 'MiPr', 'MiAn',
  'heif', 'heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B ',
]);
const LEADING_PADDING = new Set(['free', 'skip', 'wide']);

type Read = (offset: number, length: number) => Promise<Uint8Array>;
type Box = { type: string; payload: number; end: number };

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function fourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

class StructureReader {
  private reads = 0;
  private requestedBytes = 0;

  constructor(readonly byteLength: number, private readonly read: Read) {}

  async get(offset: number, length: number): Promise<Uint8Array | undefined> {
    if (!Number.isSafeInteger(offset) || offset < 0 || length <= 0 || length > this.byteLength - offset) return undefined;
    let output: Uint8Array | undefined;
    let written = 0;
    while (written < length) {
      const requested = length - written;
      // 按请求量计费；短读不能绕过预算，读取抛出的异常由调用方处理。
      if (this.reads >= MAX_READS || requested > MAX_METADATA_BYTES - this.requestedBytes) return undefined;
      this.reads++;
      this.requestedBytes += requested;
      const bytes = await this.read(offset + written, requested);
      if (!bytes.byteLength || bytes.byteLength > requested) return undefined;
      if (!written && bytes.byteLength === length) return bytes;
      output ??= new Uint8Array(length);
      output.set(bytes, written);
      written += bytes.byteLength;
    }
    return output;
  }

  async *boxes(start: number, end: number, topLevel = false): AsyncGenerator<Box | undefined> {
    for (let position = start; position < end;) {
      const box = await this.box(position, end, topLevel);
      yield box;
      if (!box) return;
      // 只读 box 头，按已核对的长度跳过 mdat 等 payload。
      position = box.end;
    }
  }

  private async box(position: number, end: number, topLevel: boolean): Promise<Box | undefined> {
    const remaining = end - position;
    if (remaining < BOX_HEADER_BYTES) return undefined;
    const header = await this.get(position, BOX_HEADER_BYTES);
    if (!header) return undefined;
    const type = fourCC(header, 4);
    let size = view(header).getUint32(0);
    let headerBytes = BOX_HEADER_BYTES;
    if (size === 0) {
      if (!topLevel) return undefined;
      size = remaining;
    } else if (size === 1) {
      headerBytes += 8;
      if (remaining < headerBytes) return undefined;
      const extended = await this.get(position + BOX_HEADER_BYTES, 8);
      if (!extended) return undefined;
      const extendedSize = view(extended).getBigUint64(0);
      if (extendedSize > BigInt(remaining)) return undefined;
      size = Number(extendedSize);
    }
    if (type === 'uuid') headerBytes += 16;
    if (size < headerBytes || size > remaining) return undefined;
    return { type, payload: position + headerBytes, end: position + size };
  }
}

async function hasMp4Brand(reader: StructureReader, box: Box): Promise<boolean> {
  const length = box.end - box.payload;
  if (length < 8 || length % 4 !== 0) return false;
  const bytes = await reader.get(box.payload, length);
  if (!bytes) return false;
  const major = fourCC(bytes, 0);
  if (EXCLUDED_BRANDS.has(major)) return false;
  let supported = MP4_BRANDS.has(major);
  // 第 2 个字是 minor_version，而不是 compatible_brand。
  for (let offset = 8; offset < length; offset += 4) {
    const brand = fourCC(bytes, offset);
    if (EXCLUDED_BRANDS.has(brand)) return false;
    if (MP4_BRANDS.has(brand)) supported = true;
  }
  return supported;
}

async function children(reader: StructureReader, parent: Box): Promise<Box[] | undefined> {
  const result: Box[] = [];
  for await (const box of reader.boxes(parent.payload, parent.end)) {
    if (!box) return undefined;
    result.push(box);
  }
  return result;
}

function unique(boxes: readonly Box[], type: string): Box | undefined {
  const matches = boxes.filter((box) => box.type === type);
  return matches.length === 1 ? matches[0] : undefined;
}

async function validTimedHeader(reader: StructureReader, box: Box | undefined, versionZeroBytes: number): Promise<boolean> {
  if (!box || box.end - box.payload < versionZeroBytes) return false;
  const bytes = await reader.get(box.payload, 24);
  if (!bytes || bytes[0] > 1 || box.end - box.payload < versionZeroBytes + 12 * bytes[0]) return false;
  // version 1 的时间字段扩宽；三种头的 timescale 或 track_ID 都必须非零。
  return view(bytes).getUint32(bytes[0] === 1 ? 20 : 12) !== 0;
}

async function hasVisualSampleEntry(reader: StructureReader, sampleDescriptions: Box): Promise<boolean> {
  if (sampleDescriptions.end - sampleDescriptions.payload < 8) return false;
  const header = await reader.get(sampleDescriptions.payload, 8);
  if (!header || view(header).getUint32(0) !== 0) return false;
  const count = view(header).getUint32(4);
  let entries = 0;
  for await (const entry of reader.boxes(sampleDescriptions.payload + 8, sampleDescriptions.end)) {
    // 仅核对 VisualSampleEntry 的公共结构，不限定编码器，也不验证其私有数据。
    if (!entry || ++entries > count || entry.end - entry.payload < 78) return false;
    const visual = await reader.get(entry.payload, 28);
    if (!visual) return false;
    const fields = view(visual);
    if (!fields.getUint16(6) || !fields.getUint16(24) || !fields.getUint16(26)) return false;
  }
  return count > 0 && count === entries;
}

async function videoTrack(reader: StructureReader, track: Box): Promise<boolean | undefined> {
  const trackChildren = await children(reader, track);
  if (!trackChildren || !await validTimedHeader(reader, unique(trackChildren, 'tkhd'), 84)) return undefined;
  const media = unique(trackChildren, 'mdia');
  const mediaChildren = media && await children(reader, media);
  if (!mediaChildren || !await validTimedHeader(reader, unique(mediaChildren, 'mdhd'), 24)) return undefined;
  const handler = unique(mediaChildren, 'hdlr');
  const mediaInfo = unique(mediaChildren, 'minf');
  if (!handler || handler.end - handler.payload < 24 || !mediaInfo) return undefined;
  const bytes = await reader.get(handler.payload, 24);
  if (!bytes || view(bytes).getUint32(0) !== 0 || view(bytes).getUint32(4) !== 0) return undefined;
  if (fourCC(bytes, 8) !== 'vide') return false;

  const info = await children(reader, mediaInfo);
  const videoHeader = info && unique(info, 'vmhd');
  const sampleTable = info && unique(info, 'stbl');
  if (!videoHeader || videoHeader.end - videoHeader.payload < 12 || !sampleTable) return undefined;
  const fields = await reader.get(videoHeader.payload, 4);
  if (!fields || view(fields).getUint32(0) !== 1) return undefined;
  const tables = await children(reader, sampleTable);
  const descriptions = tables && unique(tables, 'stsd');
  return descriptions && await hasVisualSampleEntry(reader, descriptions) ? true : undefined;
}

async function hasVideoTrack(reader: StructureReader, movie: Box): Promise<boolean> {
  const boxes = await children(reader, movie);
  if (!boxes || !await validTimedHeader(reader, unique(boxes, 'mvhd'), 100)) return false;
  let video = false;
  for (const track of boxes) {
    if (track.type !== 'trak') continue;
    const detected = await videoTrack(reader, track);
    if (detected === undefined) return false;
    if (detected) video = true;
  }
  return video;
}

/** 按偏移识别 MP4 视频结构；不读取媒体样本，也不保证浏览器可解码。 */
export async function isMp4Video(byteLength: number, read: Read): Promise<boolean> {
  if (!Number.isSafeInteger(byteLength) || byteLength < BOX_HEADER_BYTES) return false;
  const reader = new StructureReader(byteLength, read);
  let fileType = false;
  let movie = false;
  let mediaData = false;
  for await (const box of reader.boxes(0, byteLength, true)) {
    if (!box) return false;
    if (box.type === 'ftyp') {
      if (fileType || !await hasMp4Brand(reader, box)) return false;
      fileType = true;
    } else if (!fileType) {
      if (!LEADING_PADDING.has(box.type)) return false;
    } else if (box.type === 'moov') {
      if (movie || !await hasVideoTrack(reader, box)) return false;
      movie = true;
    } else if (box.type === 'mdat' && box.end > box.payload) {
      mediaData = true;
    }
  }
  // 按长度跳过尾部数据块时，也确认调用方声明的最后一个字节可读。
  return fileType && movie && mediaData && Boolean(await reader.get(byteLength - 1, 1));
}
