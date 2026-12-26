import type { FileHandle } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import {
  ATTACHMENT_PREVIEW_MAX_BYTES, ATTACHMENT_PREVIEW_MAX_DIMENSION, FILE_MAX_IMAGE_PIXELS,
  attachmentPreviewSchema, type AttachmentPreview,
} from '@pi-deck/protocol/session';
import { jpegDimensions } from './content-type.js';
import { readPosterTool, type PosterTools } from './poster-tools.js';

const POSTER_TIMEOUT_MS = 3_000;
const MAX_SINGLE_ALLOCATION = 64 * 1024 * 1024;
const DURATION_MAX_OUTPUT_BYTES = 64;

function inputArgs(byteLength: number): string[] {
  // 子进程继承的是同一个打开文件描述，偏移也共享。subfile 只包装 fd:，每次从 0 寻址，并限制在已核验的长度内。
  return ['-protocol_whitelist', 'subfile,fd', '-enable_drefs', '0', '-use_absolute_path', '0', '-f', 'mov',
    '-i', `subfile,,start,0,end,${byteLength},,:fd:`];
}

function jpegPreview(bytes: Buffer): AttachmentPreview | undefined {
  const dimensions = jpegDimensions(bytes);
  if (!dimensions || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9 || !bytes.includes(Buffer.from([0xff, 0xda]))) return undefined;
  const checked = attachmentPreviewSchema.safeParse({ mime_type: 'image/jpeg', ...dimensions,
    byte_length: bytes.length, data: bytes.toString('base64') });
  return checked.success ? checked.data : undefined;
}

function durationMs(output: Buffer | undefined): number | undefined {
  const raw = output?.toString('utf8').trim();
  if (!raw || !/^\d+(?:\.\d+)?$/u.test(raw)) return undefined;
  const milliseconds = Math.round(Number(raw) * 1_000);
  return Number.isSafeInteger(milliseconds) && milliseconds > 0 ? milliseconds : undefined;
}

export async function extractVideoPoster(handle: FileHandle, byteLength: number, tools: PosterTools,
  signal: AbortSignal, timeoutMs = POSTER_TIMEOUT_MS): Promise<AttachmentPreview | undefined> {
  if (!tools.ffmpeg || signal.aborted || !Number.isSafeInteger(byteLength) || byteLength <= 0) return undefined;
  const deadline = performance.now() + timeoutMs;
  const decoder = ['-v', 'error', '-max_alloc', String(MAX_SINGLE_ALLOCATION), '-threads', '1', '-max_pixels', String(FILE_MAX_IMAGE_PIXELS)];
  const max = ATTACHMENT_PREVIEW_MAX_DIMENSION;
  const scale = `scale=w=min(${max}\\,iw):h=min(${max}\\,ih):force_original_aspect_ratio=decrease:reset_sar=1`;
  const jpeg = await readPosterTool(tools.ffmpeg, ['-nostdin', '-filter_threads', '1', ...decoder, ...inputArgs(byteLength),
    '-map', '0:V:0', '-an', '-sn', '-dn', '-frames:v', '1', '-vf', scale,
    '-c:v', 'mjpeg', '-threads', '1', '-q:v', '5', '-f', 'image2pipe', 'pipe:1'],
  handle.fd, ATTACHMENT_PREVIEW_MAX_BYTES, deadline, signal);
  const poster = jpeg && jpegPreview(jpeg);
  if (!poster || signal.aborted) return undefined;
  if (!tools.ffprobe) return poster;
  const output = await readPosterTool(tools.ffprobe, [...decoder, ...inputArgs(byteLength),
    '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1'], handle.fd, DURATION_MAX_OUTPUT_BYTES, deadline, signal);
  if (signal.aborted) return undefined;
  const duration_ms = durationMs(output);
  return duration_ms === undefined ? poster : { ...poster, duration_ms };
}
