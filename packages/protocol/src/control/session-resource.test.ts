import { expect, test } from "vitest";
import { encodeBase64, encodeUtf8 } from "../encoding.js";
import { encodeOuter } from "../outer/codec.js";
import { MAX_ROUTE_TOKEN_CHARS } from "../outer/fields.js";
import { LIMITS } from "../outer/limits.js";
import { decodeServerFrameV2 } from "../session/codec.js";
import { MAX_ID_CHARS } from "../session/schema.js";
import {
  CONTROL_VERSION, RESOURCE_CHUNK_BYTES, controlEventFitsRelayFrame, controlRequestFitsRelayFrame, controlResponseFitsRelayFrame,
  decodeControlEvent, decodeControlRequest, decodeControlResponse, encodeControlEvent, encodeControlRequest,
  encodeControlResponse, matchesSessionResourceResponse, type SessionResourceEvent,
} from "./index.js";

const SLOT = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";
const CHANNEL = "c".repeat(MAX_ROUTE_TOKEN_CHARS);
// Session id 字段允许完整 UTF-16 字符范围。用 JSON 转义最长的输入测两层封包。
const INNER_ID = "\0".repeat(MAX_ID_CHARS);
const TARGET = { slot_id: SLOT, session_id: SESSION } as const;
const INNER = { protocol_version: 2, session_id: SESSION } as const;
const TX_HEAD = { ...INNER, id: INNER_ID, channel_id: CHANNEL } as const;
const RX_HEAD = { ...INNER, in_reply_to: INNER_ID, target_channel_id: CHANNEL } as const;
const REQUEST = { ...TARGET, type: "session_resource", control_version: CONTROL_VERSION, request_id: "r".repeat(MAX_ROUTE_TOKEN_CHARS), channel_id: CHANNEL } as const;
const RESPONSE = { type: "session_resource_result", control_version: CONTROL_VERSION, in_reply_to: REQUEST.request_id, target_channel_id: CHANNEL, status: "ok" } as const;
const EVENT = { ...TARGET, type: "session_resource_event", control_version: CONTROL_VERSION, target_channel_id: CHANNEL } as const;
const TOOL_REF = { call_entry_id: INNER_ID, tool_call_id: INNER_ID };
const TOOL_OPEN = { ...TX_HEAD, type: "tool_details_open", leaf_id: "leaf", group_id: "group", tool_ref: { call_entry_id: "entry", tool_call_id: "call" } } as const;
const TOOL_RX = { ...RX_HEAD, leaf_id: INNER_ID, group_id: INNER_ID, tool_ref: TOOL_REF, revision: Number.MAX_SAFE_INTEGER } as const;
const READ = { ...REQUEST, frame: { ...TX_HEAD, type: "file_read", transfer_id: INNER_ID, offset: 3 } } as const;
const OPENED = { ...RX_HEAD, type: "file_opened", publication_id: "publication", transfer_id: "transfer", file_name: "note.txt",
  mime_type: "text/plain", byte_length: 0, preview: { kind: "text" } } as const;
const CHUNK = { ...RX_HEAD, type: "file_chunk", transfer_id: INNER_ID, offset: 3, final: true,
  data_base64: encodeBase64(new Uint8Array(RESOURCE_CHUNK_BYTES), "standard"), total_bytes: 3 + RESOURCE_CHUNK_BYTES,
  sha256: "f".repeat(64) } as const;
const REPLY = { ...RESPONSE, result: { ...TARGET, frame: CHUNK } } as const;
const DETAILS = { ...EVENT, frame: { ...TOOL_RX, type: "tool_details_chunk", index: Number.MAX_SAFE_INTEGER, final: true,
  total_bytes: RESOURCE_CHUNK_BYTES, data_base64: CHUNK.data_base64, sha256: CHUNK.sha256 } } as const satisfies SessionResourceEvent;
const raw = (value: unknown) => encodeBase64(encodeUtf8(JSON.stringify(value)), "standard");

function checkDownlink(ct: string): void {
  const identity = encodeBase64(new Uint8Array(32), "standard");
  const route = { type: "route", device_id: identity, target_owner_id: identity, route_id: REQUEST.request_id,
    target: { kind: "control", control_runtime_id: SLOT }, purpose: "control", traffic_class: "control", ct } as const;
  expect(encodeUtf8(encodeOuter("hostToRelay", route)).byteLength).toBeLessThan(LIMITS.controlDownBytes);
  expect(encodeUtf8(encodeOuter("relayToOwner", { ...route, delivery_id: CHANNEL })).byteLength).toBeLessThan(LIMITS.controlDownBytes);
}

test("资源请求、文件回包、续租和工具事件严格往返", () => {
  const ping = { ...REQUEST, frame: { ...TX_HEAD, type: "ping", leaf_id: null } } as const;
  const close = { ...REQUEST, frame: { ...TX_HEAD, type: "tool_details_close", leaf_id: null, subscription_id: "sub" } } as const;
  for (const request of [READ, ping, close, { ...REQUEST, frame: TOOL_OPEN }]) {
    expect(decodeControlRequest(encodeControlRequest(request))).toEqual(request);
  }
  const pong = { ...RESPONSE, result: { ...TARGET, frame: { protocol_version: 2, type: "pong", in_reply_to: INNER_ID, target_channel_id: CHANNEL } } } as const;
  const ack = { ...RESPONSE, result: TARGET } as const;
  for (const response of [REPLY, pong, ack]) {
    const ct = encodeControlResponse(response);
    expect(decodeControlResponse(ct)).toEqual(response);
    expect(() => decodeControlEvent(ct)).toThrow();
  }
  expect(matchesSessionResourceResponse(ping, pong)).toBe(true);
  expect(matchesSessionResourceResponse(close, ack)).toBe(true);
  const error = { ...EVENT, frame: { ...TOOL_RX, type: "tool_details_error", code: "unavailable", terminal: false, retryable: true } } as const;
  for (const event of [DETAILS, error]) {
    const ct = encodeControlEvent(event);
    expect(decodeControlEvent(ct)).toEqual(event);
    expect(() => decodeControlResponse(ct)).toThrow();
  }
});

test("拒绝陌生帧、未知字段、跨通道会话及混淆的内外请求 ID", () => {
  for (const frame of [
    { ...READ.frame, type: "attachment_chunk" }, { ...READ.frame, protocol_version: 1 },
    { ...READ.frame, leaf_id: null }, { ...READ.frame, offset: -1 }, { ...READ.frame, channel_id: "other" },
    { ...READ.frame, session_id: SLOT }, { ...READ.frame, id: REQUEST.request_id },
  ]) expect(() => decodeControlRequest(raw({ ...REQUEST, frame }))).toThrow();
  for (const frame of [
    DETAILS.frame, { ...CHUNK, sha256: "digest" }, { ...CHUNK, session_id: SLOT },
    { ...CHUNK, target_channel_id: "other" }, { ...CHUNK, total_bytes: CHUNK.total_bytes + 1 }, { ...CHUNK, source_path: "/tmp" },
  ]) expect(() => decodeControlResponse(raw({ ...REPLY, result: { ...TARGET, frame } }))).toThrow();
  for (const frame of [
    OPENED, { ...DETAILS.frame, target_channel_id: "other" }, { ...DETAILS.frame, session_id: SLOT },
    { ...DETAILS.frame, data_base64: "//==" }, { ...DETAILS.frame, tool_ref: { ...TOOL_REF, extra: true } },
  ]) expect(() => decodeControlEvent(raw({ ...EVENT, frame }))).toThrow();
});

test("直接成功回包须匹配内外请求标识、槽位、会话及具体操作", () => {
  expect(matchesSessionResourceResponse(READ, REPLY)).toBe(true);
  for (const forged of [
    { ...REPLY, in_reply_to: "other-request" },
    { ...REPLY, result: { ...REPLY.result, slot_id: SESSION } },
    { ...REPLY, result: { ...REPLY.result, session_id: SLOT } },
    { ...REPLY, result: TARGET },
    { ...REPLY, result: { ...TARGET, frame: OPENED } },
    { ...REPLY, result: { ...TARGET, frame: { ...CHUNK, in_reply_to: REPLY.in_reply_to } } },
    { ...REPLY, result: { ...TARGET, frame: { ...CHUNK, transfer_id: "other-transfer" } } },
    { ...REPLY, result: { ...TARGET, frame: { ...CHUNK, offset: 0 } } },
  ]) expect(matchesSessionResourceResponse(READ, forged)).toBe(false);
  const open = { ...REQUEST, frame: { ...TX_HEAD, type: "file_open", publication_id: OPENED.publication_id } } as const;
  expect(matchesSessionResourceResponse(open, { ...REPLY, result: { ...TARGET, frame: OPENED } })).toBe(true);
  expect(matchesSessionResourceResponse({ ...REQUEST, frame: TOOL_OPEN }, REPLY)).toBe(false);
});

test("24 KiB 分块在最长嵌套标识下通过完整两跳预算，不改 Session 上限", () => {
  expect(RESOURCE_CHUNK_BYTES).toBe(24 * 1024);
  expect(controlResponseFitsRelayFrame(REPLY)).toBe(true);
  expect(controlEventFitsRelayFrame(DETAILS)).toBe(true);
  checkDownlink(encodeControlResponse(REPLY));
  checkDownlink(encodeControlEvent(DETAILS));
  const data_base64 = encodeBase64(new Uint8Array(RESOURCE_CHUNK_BYTES + 1), "standard");
  const file = { ...CHUNK, data_base64, total_bytes: CHUNK.total_bytes + 1 };
  const tool = { ...DETAILS.frame, data_base64, total_bytes: DETAILS.frame.total_bytes + 1 };
  expect(decodeServerFrameV2(file)).toEqual(file);
  expect(decodeServerFrameV2(tool)).toEqual(tool);
  expect(controlResponseFitsRelayFrame({ ...REPLY, result: { ...TARGET, frame: file } })).toBe(false);
  expect(controlEventFitsRelayFrame({ ...DETAILS, frame: tool })).toBe(false);
});

test("请求明文若能编码但完整 Relay 投影超限，也必须拒绝", () => {
  expect(controlRequestFitsRelayFrame({ ...REQUEST, frame: TOOL_OPEN })).toBe(true);
  const frame = { ...TOOL_OPEN, group_id: INNER_ID };
  const request = { ...REQUEST, frame };
  expect(() => encodeControlRequest(request)).not.toThrow();
  expect(controlRequestFitsRelayFrame(request)).toBe(false);
});
