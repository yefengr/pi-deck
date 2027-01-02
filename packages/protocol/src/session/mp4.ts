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
  'heif', 'heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'M4B ', 'M4P ', 'F4A ', 'F4B ',
]);
const LEADING_PADDING = new Set(['free', 'skip', 'wide']);

type Read = (offset: number, length: number) => Promise<Uint8Array>;
type Box = { type: string; payload: number; end: number };
type MediaTrack = { id: number; handler: string; info: Box };
type Movie = { kind: 'video' } | { kind: 'audio'; infos: Box[] };
type Mp4Kind = Movie['kind'];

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

async function mp4Brand(reader: StructureReader, box: Box): Promise<'mp4' | 'm4a' | undefined> {
  const length = box.end - box.payload;
  if (length < 8 || length % 4 !== 0) return undefined;
  const bytes = await reader.get(box.payload, length);
  if (!bytes) return undefined;
  let mp4 = false;
  let m4a = false;
  for (let offset = 0; offset < length; offset += 4) {
    if (offset === 4) continue; // minor_version 不是 compatible_brand。
    const brand = fourCC(bytes, offset);
    if (EXCLUDED_BRANDS.has(brand)) return undefined;
    mp4 ||= MP4_BRANDS.has(brand);
    m4a ||= brand === 'M4A ';
  }
  // 保留既有视频品牌门槛；M4A 品牌只进入音频分支。
  return m4a ? 'm4a' : mp4 ? 'mp4' : undefined;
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

async function timedHeaderValue(reader: StructureReader, box: Box | undefined, versionZeroBytes: number): Promise<number> {
  if (!box || box.end - box.payload < versionZeroBytes) return 0;
  const bytes = await reader.get(box.payload, 24);
  if (!bytes || bytes[0] > 1 || box.end - box.payload < versionZeroBytes + 12 * bytes[0]) return 0;
  // version 1 的时间字段扩宽；三种头的 timescale 或 track_ID 都必须非零。
  return view(bytes).getUint32(bytes[0] === 1 ? 20 : 12);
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

async function mediaTrack(reader: StructureReader, track: Box): Promise<MediaTrack | undefined> {
  const trackChildren = await children(reader, track);
  const id = trackChildren && await timedHeaderValue(reader, unique(trackChildren, 'tkhd'), 84);
  if (!trackChildren || !id) return undefined;
  const media = unique(trackChildren, 'mdia');
  const mediaChildren = media && await children(reader, media);
  if (!mediaChildren || !await timedHeaderValue(reader, unique(mediaChildren, 'mdhd'), 24)) return undefined;
  const handler = unique(mediaChildren, 'hdlr');
  const info = unique(mediaChildren, 'minf');
  if (!handler || handler.end - handler.payload < 24 || !info) return undefined;
  const bytes = await reader.get(handler.payload, 24);
  if (!bytes || view(bytes).getUint32(0) !== 0 || view(bytes).getUint32(4) !== 0) return undefined;
  return { id, handler: fourCC(bytes, 8), info };
}

// ESDS 是 MPEG-4 描述符流，不是 ISO BMFF box；每个描述符的长度最多占四字节。
function descriptor(bytes: Uint8Array, start: number, end: number, tag: number): { payload: number; end: number } | undefined {
  if (start >= end || bytes[start++] !== tag) return undefined;
  let length = 0;
  for (let i = 0; i < 4 && start < end; i++) {
    const octet = bytes[start++];
    length = length * 128 + (octet & 0x7f);
    if ((octet & 0x80) === 0) return length <= end - start ? { payload: start, end: start + length } : undefined;
  }
  return undefined;
}

class ConfigBits {
  private position = 0;
  constructor(private readonly bytes: Uint8Array) {}

  take(count: number): number | undefined {
    if (count > this.bytes.length * 8 - this.position) return undefined;
    let value = 0;
    for (let i = 0; i < count; i++, this.position++) {
      value = value * 2 + ((this.bytes[this.position >> 3] >> (7 - (this.position & 7))) & 1);
    }
    return value;
  }

  skip(count: number): boolean {
    if (count > this.bytes.length * 8 - this.position) return false;
    this.position += count;
    return true;
  }

  align(): void { this.position = Math.ceil(this.position / 8) * 8; }
  get remaining(): number { return this.bytes.length * 8 - this.position; }
}

function validAacFrequency(bits: ConfigBits): boolean {
  const index = bits.take(4);
  if (index === undefined) return false;
  return index <= 12 || (index === 15 && (bits.take(24) ?? 0) > 0);
}

function validProgramConfig(bits: ConfigBits): boolean {
  if (!bits.skip(4) || bits.take(2) === 3 || (bits.take(4) ?? 15) > 12) return false;
  const front = bits.take(4);
  const side = bits.take(4);
  const back = bits.take(4);
  const lfe = bits.take(2);
  const assoc = bits.take(3);
  const cc = bits.take(4);
  if (front === undefined || side === undefined || back === undefined || lfe === undefined || assoc === undefined || cc === undefined) return false;
  if (front + side + back + lfe === 0) return false;
  for (const length of [4, 4, 3]) {
    const present = bits.take(1);
    if (present === undefined || (present && !bits.skip(length))) return false;
  }
  if (!bits.skip(5 * (front + side + back + cc) + 4 * (lfe + assoc))) return false;
  bits.align();
  const comment = bits.take(8);
  return comment !== undefined && bits.skip(8 * comment);
}

const AAC_GENERAL_AUDIO_TYPES = new Set([1, 2, 3, 4, 6, 17, 19, 20, 23]);

function validAacSyncExtension(bits: ConfigBits): boolean {
  if (bits.remaining >= 11) {
    if (bits.take(11) !== 0x2b7 || bits.take(5) !== 5) return false;
    const sbr = bits.take(1);
    if (sbr === undefined || (sbr && !validAacFrequency(bits))) return false;
    if (bits.remaining >= 11 && (bits.take(11) !== 0x548 || bits.take(1) === undefined)) return false;
  }
  return bits.remaining < 8 && bits.take(bits.remaining) === 0;
}

function validAacConfig(bytes: Uint8Array, indication: number): boolean {
  const bits = new ConfigBits(bytes);
  let objectType = bits.take(5);
  if (!validAacFrequency(bits)) return false;
  const channels = bits.take(4);
  if (channels === undefined || channels > 7) return false;
  // HE-AAC / HE-AAC v2 显式 SBR/PS 后仍须包含有效的 AAC 核心配置。
  const explicitSbr = objectType === 5 || objectType === 29;
  if (explicitSbr) {
    if (!validAacFrequency(bits)) return false;
    objectType = bits.take(5);
  }
  if (objectType === undefined || !AAC_GENERAL_AUDIO_TYPES.has(objectType)) return false;
  if (indication !== 0x40 && indication !== 0x65 + objectType) return false;
  if (!bits.skip(1)) return false; // frameLengthFlag
  const dependsOnCore = bits.take(1);
  if (dependsOnCore === undefined || (dependsOnCore && !bits.skip(14))) return false;
  const extension = bits.take(1);
  if (extension === undefined || (channels === 0 && !validProgramConfig(bits))) return false;
  if ((objectType === 6 || objectType === 20) && !bits.skip(3)) return false;
  if (extension) {
    if ([17, 19, 20, 23].includes(objectType) && !bits.skip(3)) return false;
    if (bits.take(1) !== 0) return false;
  }
  // 不把需要额外错误保护配置的截断描述符当成完整的 AAC 配置。
  if ([17, 19, 20, 23].includes(objectType) && (bits.take(2) ?? 3) > 1) return false;
  return explicitSbr ? bits.remaining < 8 && bits.take(bits.remaining) === 0 : validAacSyncExtension(bits);
}

async function hasAacDescriptor(reader: StructureReader, box: Box): Promise<boolean> {
  const bytes = await reader.get(box.payload, box.end - box.payload);
  if (!bytes || bytes.length < 4 || view(bytes).getUint32(0) !== 0) return false;
  const es = descriptor(bytes, 4, bytes.length, 0x03);
  if (!es || es.end !== bytes.length || es.end - es.payload < 3) return false;
  const flags = bytes[es.payload + 2];
  if (flags & 0x40) return false; // 拒绝 URL_Flag 指向的外部流。
  const config = descriptor(bytes, es.payload + 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x20 ? 2 : 0), es.end, 0x04);
  if (!config || config.end - config.payload < 13) return false;
  const indication = bytes[config.payload];
  if (![0x40, 0x66, 0x67, 0x68].includes(indication) || bytes[config.payload + 1] !== 0x15) return false;
  const specific = descriptor(bytes, config.payload + 13, config.end, 0x05);
  if (!specific || !validAacConfig(bytes.subarray(specific.payload, specific.end), indication)) return false;
  for (let offset = specific.end; offset < config.end;) {
    const profile = descriptor(bytes, offset, config.end, 0x14);
    if (!profile || profile.end - profile.payload !== 1) return false;
    offset = profile.end;
  }
  const sl = descriptor(bytes, config.end, es.end, 0x06);
  return !!sl && sl.end === es.end && sl.end - sl.payload === 1 && bytes[sl.payload] === 2;
}

async function listCount(reader: StructureReader, box: Box): Promise<number> {
  if (box.end - box.payload < 8) return 0;
  const bytes = await reader.get(box.payload, 8);
  return bytes && view(bytes).getUint32(0) === 0 ? view(bytes).getUint32(4) : 0;
}

async function localDataReferences(reader: StructureReader, info: Box[]): Promise<number> {
  const dinf = unique(info, 'dinf');
  const data = dinf && await children(reader, dinf);
  const dref = data && unique(data, 'dref');
  if (!dref) return 0;
  const count = await listCount(reader, dref);
  if (!count) return 0;
  let seen = 0;
  for await (const ref of reader.boxes(dref.payload + 8, dref.end)) {
    if (!ref || ++seen > count || ref.type !== 'url ' || ref.end - ref.payload !== 4) return 0;
    const flags = await reader.get(ref.payload, 4);
    if (!flags || view(flags).getUint32(0) !== 1) return 0;
  }
  return seen === count ? count : 0;
}

async function aacEntries(reader: StructureReader, stsd: Box, references: number): Promise<number> {
  const count = await listCount(reader, stsd);
  if (!count) return 0;
  let seen = 0;
  for await (const entry of reader.boxes(stsd.payload + 8, stsd.end)) {
    if (!entry || ++seen > count || entry.type !== 'mp4a' || entry.end - entry.payload < 28) return 0;
    const bytes = await reader.get(entry.payload, 28);
    if (!bytes) return 0;
    const fields = view(bytes);
    const reference = fields.getUint16(6);
    if (fields.getUint32(0) !== 0 || fields.getUint16(4) !== 0 || !reference || reference > references) return 0;
    if (fields.getUint32(8) !== 0 || fields.getUint32(12) !== 0 || !fields.getUint16(16)) return 0;
    const extensions = await children(reader, { ...entry, payload: entry.payload + 28 });
    if (!extensions || !extensions.every(({ type }) => ['esds', 'btrt', 'chan', 'chnl'].includes(type))) return 0;
    const esds = unique(extensions, 'esds');
    if (!esds || !await hasAacDescriptor(reader, esds)) return 0;
  }
  return seen === count ? count : 0;
}

async function sampleSizes(reader: StructureReader, box: Box): Promise<{ count: number; minimumSize: number; firstSize: number } | undefined> {
  if (box.end - box.payload < 12) return undefined;
  const bytes = await reader.get(box.payload, 12);
  if (!bytes || view(bytes).getUint32(0) !== 0) return undefined;
  const count = view(bytes).getUint32(8);
  if (!count) return undefined;
  const field = view(bytes).getUint32(4);
  const compact = box.type === 'stz2';
  if (compact && ![4, 8, 16].includes(field)) return undefined;
  const bits = compact ? field : field ? 0 : 32;
  if (box.end - box.payload !== 12 + Math.ceil(count * bits / 8)) return undefined;
  if (!bits) return { count, minimumSize: field, firstSize: field };
  const first = await reader.get(box.payload + 12, Math.ceil(bits / 8));
  if (!first) return undefined;
  const firstSize = bits === 32 ? view(first).getUint32(0) : bits === 16 ? view(first).getUint16(0) : bits === 8 ? first[0] : first[0] >> 4;
  return firstSize ? { count, minimumSize: 1, firstSize } : undefined;
}

async function tableRows(reader: StructureReader, box: Box, width: number): Promise<Uint8Array | undefined> {
  const count = await listCount(reader, box);
  if (!count || box.end - box.payload !== 8 + width * count) return undefined;
  return reader.get(box.payload + 8, width * count);
}

async function validSampleTables(reader: StructureReader, tables: Box[], descriptions: number, mdat: Box[]): Promise<boolean> {
  const sizeBoxes = tables.filter(({ type }) => type === 'stsz' || type === 'stz2');
  const chunkBoxes = tables.filter(({ type }) => type === 'stco' || type === 'co64');
  const stts = unique(tables, 'stts');
  const stsc = unique(tables, 'stsc');
  if (sizeBoxes.length !== 1 || chunkBoxes.length !== 1 || !stts || !stsc) return false;
  const sizes = await sampleSizes(reader, sizeBoxes[0]);
  if (!sizes) return false;
  const mediaBytes = mdat.reduce((sum, box) => sum + (box.end - box.payload), 0);
  if (sizes.minimumSize * (sizes.count - 1) + sizes.firstSize > mediaBytes) return false;
  const offsets = chunkBoxes[0];
  const offsetWidth = offsets.type === 'stco' ? 4 : 8;
  const chunkCount = await listCount(reader, offsets);
  if (!chunkCount || offsets.end - offsets.payload !== 8 + chunkCount * offsetWidth) return false;
  const timing = await tableRows(reader, stts, 8);
  const mapping = await tableRows(reader, stsc, 12);
  if (!timing || !mapping) return false;
  let timedSamples = 0;
  const times = view(timing);
  for (let i = 0; i < timing.length; i += 8) {
    const runs = times.getUint32(i);
    if (!runs || !times.getUint32(i + 4) || (timedSamples += runs) > sizes.count) return false;
  }
  if (timedSamples !== sizes.count) return false;
  let mappedSamples = 0;
  const map = view(mapping);
  if (map.getUint32(0) !== 1) return false;
  for (let i = 0; i < mapping.length; i += 12) {
    const next = i + 12 < mapping.length ? map.getUint32(i + 12) : chunkCount + 1;
    const run = next - map.getUint32(i);
    const perChunk = map.getUint32(i + 4);
    const description = map.getUint32(i + 8);
    if (next > chunkCount + 1 || run <= 0 || !perChunk || !description || description > descriptions) return false;
    if ((mappedSamples += run * perChunk) > sizes.count) return false;
  }
  if (mappedSamples !== sizes.count) return false;
  // 大文件的逐样本表可很长；只按偏移核验样本入口及尾块，不扫全表或解码。
  async function inMedia(index: number, bytes: number): Promise<boolean> {
    const raw = await reader.get(offsets.payload + 8 + index * offsetWidth, offsetWidth);
    if (!raw) return false;
    const offset = offsetWidth === 4 ? view(raw).getUint32(0) : Number(view(raw).getBigUint64(0));
    return Number.isSafeInteger(offset) && mdat.some((box) => offset >= box.payload && bytes <= box.end - offset);
  }
  const firstChunkMinimum = sizes.firstSize + (map.getUint32(4) - 1) * sizes.minimumSize;
  const lastChunkMinimum = map.getUint32(mapping.length - 8) * sizes.minimumSize;
  return await inMedia(0, firstChunkMinimum) && (chunkCount === 1 || await inMedia(chunkCount - 1, lastChunkMinimum));
}

async function validAacTrack(reader: StructureReader, mediaInfo: Box, mdat: Box[]): Promise<boolean> {
  const info = await children(reader, mediaInfo);
  if (!info || info.some(({ type }) => ['vmhd', 'hmhd', 'nmhd', 'sthd'].includes(type))) return false;
  const header = unique(info, 'smhd');
  const stbl = unique(info, 'stbl');
  if (!header || header.end - header.payload !== 8 || !stbl) return false;
  const bytes = await reader.get(header.payload, 8);
  if (!bytes || view(bytes).getUint32(0) !== 0 || view(bytes).getUint16(6) !== 0) return false;
  const references = await localDataReferences(reader, info);
  if (!references) return false;
  const tables = await children(reader, stbl);
  const stsd = tables && unique(tables, 'stsd');
  if (!tables || !stsd) return false;
  for (const box of tables) {
    if (['senc', 'saio', 'saiz'].includes(box.type)) return false;
    if (box.type === 'sgpd' || box.type === 'sbgp') {
      if (box.end - box.payload < 8) return false;
      const grouping = await reader.get(box.payload + 4, 4);
      if (!grouping || fourCC(grouping, 0) === 'seig') return false;
    }
  }
  const count = await aacEntries(reader, stsd, references);
  return count > 0 && await validSampleTables(reader, tables, count, mdat);
}

async function validVideoTrack(reader: StructureReader, mediaInfo: Box): Promise<boolean> {
  const info = await children(reader, mediaInfo);
  const videoHeader = info && unique(info, 'vmhd');
  const sampleTable = info && unique(info, 'stbl');
  if (!videoHeader || videoHeader.end - videoHeader.payload < 12 || !sampleTable) return false;
  const fields = await reader.get(videoHeader.payload, 4);
  if (!fields || view(fields).getUint32(0) !== 1) return false;
  const tables = await children(reader, sampleTable);
  const descriptions = tables && unique(tables, 'stsd');
  return descriptions ? hasVisualSampleEntry(reader, descriptions) : false;
}

async function inspectMovie(reader: StructureReader, movie: Box, allowAudio: boolean): Promise<Movie | undefined> {
  const boxes = await children(reader, movie);
  if (!boxes || !await timedHeaderValue(reader, unique(boxes, 'mvhd'), 100)) return undefined;
  const audioTracks = new Map<number, Box>();
  // 音频资格要求可由普通样本表核验；分片与加密标记不影响原有视频规则。
  let pureAudio = allowAudio && !boxes.some((box) => box.type === 'pssh' || box.type === 'mvex');
  let video = false;
  for (const track of boxes) {
    if (track.type !== 'trak') continue;
    const media = await mediaTrack(reader, track);
    if (!media) return undefined;
    if (media.handler === 'vide') {
      if (!await validVideoTrack(reader, media.info)) return undefined;
      video = true;
    }
    if (media.handler !== 'soun' || audioTracks.has(media.id)) pureAudio = false;
    if (pureAudio) audioTracks.set(media.id, media.info);
  }
  if (video) return { kind: 'video' };
  if (pureAudio && audioTracks.size) return { kind: 'audio', infos: [...audioTracks.values()] };
  return undefined;
}

async function inspect(byteLength: number, read: Read, allowAudio: boolean): Promise<Mp4Kind | undefined> {
  if (!Number.isSafeInteger(byteLength) || byteLength < BOX_HEADER_BYTES) return undefined;
  const reader = new StructureReader(byteLength, read);
  let fileType: 'mp4' | 'm4a' | undefined;
  let movie: Movie | undefined;
  let audioExcluded = false;
  const mediaData: Box[] = [];
  for await (const box of reader.boxes(0, byteLength, true)) {
    if (!box) return undefined;
    if (box.type === 'ftyp') {
      if (fileType) return undefined;
      fileType = await mp4Brand(reader, box);
      if (!fileType || (!allowAudio && fileType === 'm4a')) return undefined;
    } else if (!fileType) {
      if (!LEADING_PADDING.has(box.type)) return undefined;
    } else if (box.type === 'moov') {
      if (movie) return undefined;
      movie = await inspectMovie(reader, box, allowAudio);
      if (!movie || (fileType === 'm4a' && movie.kind === 'video')) return undefined;
    } else if (box.type === 'mdat' && box.end > box.payload) {
      mediaData.push(box);
    } else if (box.type === 'pssh' || box.type === 'moof') {
      audioExcluded = true;
    }
  }
  if (!movie || !mediaData.length) return undefined;
  if (movie.kind === 'audio') {
    if (audioExcluded) return undefined;
    for (const info of movie.infos) {
      if (!await validAacTrack(reader, info, mediaData)) return undefined;
    }
  }
  // 按长度跳过尾部数据块时，也确认调用方声明的最后一个字节可读。
  return await reader.get(byteLength - 1, 1) ? movie.kind : undefined;
}

/** 按偏移识别原有 MP4 视频或纯 AAC 的 M4A 结构；不读取媒体样本，不保证可解码。 */
export function inspectMp4(byteLength: number, read: Read): Promise<'video' | 'audio' | undefined> {
  return inspect(byteLength, read, true);
}

/** 视频专用入口不读取 AAC 轨的额外元数据。 */
export async function isMp4Video(byteLength: number, read: Read): Promise<boolean> {
  return await inspect(byteLength, read, false) === 'video';
}
