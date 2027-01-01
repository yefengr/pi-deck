import { JsonScanner } from "../json-scanner.js";
import { WIRE_VERSIONS } from "../wire-versions.js";
import { OuterError } from "./codec.js";
import {
  FILE_BLOCK_BYTES, FILE_BUSINESS_HEADER_BYTES, FILE_FRAME_BYTES, FILE_PREFIX_BYTES, FILE_ROUTE_HEADER_BYTES,
} from "./file-limits.js";
import { fileHeaderSchemas, fileRouteSchemas, rejectionSchemas, type FileFrame, type FileRoute, type FileRouteFrame } from "./file-schema.js";
import type { Direction } from "./schema.js";

const textEncoder = new TextEncoder();
// 保留 BOM 给扫描器拒绝；不能在解析前悄悄吞掉未知字节。
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const FILE_MAGIC = 0x41495246; // AIRF
const VERSION_AT = 4;
const ROUTE_LENGTH_AT = 5;
const HEADER_LENGTH_AT = 7;

function checkInteger(source: string): void {
  if (!/^(?:0|[1-9][0-9]{0,15})$/.test(source) || !Number.isSafeInteger(Number(source))) {
    throw new SyntaxError("invalid wire integer");
  }
}

function parseHeaderJson(bytes: Uint8Array): unknown {
  try {
    const text = textDecoder.decode(bytes);
    new JsonScanner(text, checkInteger).scan();
    return JSON.parse(text) as unknown;
  } catch {
    throw new OuterError("invalid", "invalid AIRF header JSON");
  }
}

/** 畸形业务帧只允许用无歧义的关联号结束请求，不读取未验证的数据或错误码。 */
export function rejectedFileReply(header: Uint8Array): string | undefined {
  if (header.length > FILE_BUSINESS_HEADER_BYTES) return;
  try {
    const value = parseHeaderJson(header);
    if (value && typeof value === "object" && Object.hasOwn(value, "in_reply_to") && "in_reply_to" in value
      && typeof value.in_reply_to === "string") return value.in_reply_to;
  } catch { /* 非法 JSON 或重复键不能用于匹配。 */ }
}

export function rejectedFileRequest({ route, header }: FileRouteFrame<"relayToHost">) {
  if (header.length > FILE_BUSINESS_HEADER_BYTES) return;
  try {
    const value = parseHeaderJson(header);
    if (route.op === "read") return { op: route.op, ...rejectionSchemas.read.parse(value) };
    return { op: route.op, ...rejectionSchemas.upload.parse(value) };
  } catch { /* 无法唯一核对关联字段，不发回包。 */ }
}

function parseRoute<D extends Direction>(direction: D, value: unknown): FileRoute<D> {
  if (typeof direction !== "string" || !Object.hasOwn(fileRouteSchemas, direction)) {
    throw new OuterError("direction", "unknown AIRF direction");
  }
  const result = fileRouteSchemas[direction].safeParse(value);
  if (!result.success) throw new OuterError("schema", "invalid AIRF route for direction");
  return result.data as FileRoute<D>;
}

function checkHeaderLengths(routeLength: number, headerLength: number): void {
  if (routeLength < 1 || routeLength > FILE_ROUTE_HEADER_BYTES || headerLength < 1 || headerLength > FILE_BUSINESS_HEADER_BYTES) {
    throw new OuterError("size", "AIRF header length out of bounds");
  }
}

function checkBody(op: FileRoute<Direction>["op"], bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array)) throw new OuterError("invalid", "AIRF body must be bytes");
  const hasBlock = op === "upload" || op === "data";
  if (hasBlock ? bytes.byteLength < 1 || bytes.byteLength > FILE_BLOCK_BYTES : bytes.byteLength !== 0) {
    throw new OuterError("size", "AIRF body length out of bounds for operation");
  }
}

function parseBusinessHeader<D extends Direction>(route: FileRoute<D>, value: unknown, bytes: Uint8Array): FileFrame<D>["header"] {
  const result = fileHeaderSchemas[route.op].safeParse(value);
  if (!result.success) throw new OuterError("schema", "invalid AIRF business header for operation");
  const header = result.data;
  if ((header.type === "upload" || header.type === "data") && header.length !== bytes.byteLength) {
    throw new OuterError("size", "AIRF body length does not match the business header");
  }
  return header as FileFrame<D>["header"];
}

/** 只解析路由；业务头及原始块是指向输入的视图，不复制内容。 */
export function decodeFileRoute<D extends Direction>(direction: D, frame: Uint8Array): FileRouteFrame<D> {
  if (!(frame instanceof Uint8Array)) throw new OuterError("invalid", "AIRF frame must be bytes");
  if (frame.byteLength < FILE_PREFIX_BYTES || frame.byteLength > FILE_FRAME_BYTES) {
    throw new OuterError("size", "AIRF frame length out of bounds");
  }
  const prefix = new DataView(frame.buffer, frame.byteOffset, FILE_PREFIX_BYTES);
  if (prefix.getUint32(0) !== FILE_MAGIC) throw new OuterError("invalid", "invalid AIRF magic");
  if (prefix.getUint8(VERSION_AT) !== WIRE_VERSIONS.outer) throw new OuterError("version", "invalid AIRF version");
  const routeLength = prefix.getUint16(ROUTE_LENGTH_AT);
  const headerLength = prefix.getUint16(HEADER_LENGTH_AT);
  checkHeaderLengths(routeLength, headerLength);
  const headerAt = FILE_PREFIX_BYTES + routeLength;
  const bodyAt = headerAt + headerLength;
  if (bodyAt > frame.byteLength || frame.byteLength - bodyAt > FILE_BLOCK_BYTES) {
    throw new OuterError("size", "AIRF headers or body do not fit the frame");
  }
  const route = parseRoute(direction, parseHeaderJson(frame.subarray(FILE_PREFIX_BYTES, headerAt)));
  const bytes = frame.subarray(bodyAt);
  checkBody(route.op, bytes);
  return { route, header: frame.subarray(headerAt, bodyAt), bytes };
}

function packFrame(route: FileRoute<Direction>, header: Uint8Array, bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!(header instanceof Uint8Array)) throw new OuterError("invalid", "AIRF business header must be bytes");
  const routeBytes = textEncoder.encode(JSON.stringify(route));
  checkHeaderLengths(routeBytes.byteLength, header.byteLength);
  const headerAt = FILE_PREFIX_BYTES + routeBytes.byteLength;
  const bodyAt = headerAt + header.byteLength;
  // 三段独立限额之和恰为 FILE_FRAME_BYTES；只为实际帧长分配一次。
  const frame = new Uint8Array(bodyAt + bytes.byteLength);
  const prefix = new DataView(frame.buffer, 0, FILE_PREFIX_BYTES);
  prefix.setUint32(0, FILE_MAGIC);
  prefix.setUint8(VERSION_AT, WIRE_VERSIONS.outer);
  prefix.setUint16(ROUTE_LENGTH_AT, routeBytes.byteLength);
  prefix.setUint16(HEADER_LENGTH_AT, header.byteLength);
  frame.set(routeBytes, FILE_PREFIX_BYTES);
  frame.set(header, headerAt);
  frame.set(bytes, bodyAt);
  return frame;
}

/** Relay 注入/移除逐跳字段后重封，原样保留业务头与原始块。 */
export function encodeFileRoute<D extends Direction>(direction: D, frame: FileRouteFrame<D>): Uint8Array<ArrayBuffer> {
  const route = parseRoute(direction, frame.route);
  checkBody(route.op, frame.bytes);
  return packFrame(route, frame.header, frame.bytes);
}

/** 端点再检查业务头及其声明的长度；SHA-256 在业务消费前另行核对。 */
export function decodeFileFrame<D extends Direction>(direction: D, frame: Uint8Array): FileFrame<D> {
  return decodeFilePayload(decodeFileRoute(direction, frame));
}

/** 端点先认领逐跳票据。即使业务头非法也能按已验证的路由归还 credit。 */
export function decodeFilePayload<D extends Direction>({ route, header, bytes }: FileRouteFrame<D>): FileFrame<D> {
  return { route, header: parseBusinessHeader(route, parseHeaderJson(header), bytes), bytes };
}

export function encodeFileFrame<D extends Direction>(direction: D, frame: FileFrame<D>): Uint8Array<ArrayBuffer> {
  const route = parseRoute(direction, frame.route);
  checkBody(route.op, frame.bytes);
  const header = parseBusinessHeader(route, frame.header, frame.bytes);
  return packFrame(route, textEncoder.encode(JSON.stringify(header)), frame.bytes);
}
