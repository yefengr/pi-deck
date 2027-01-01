import { expect, test } from "vitest";
import { encodeBase64, encodeUtf8 } from "../encoding.js";
import { encodeOuter } from "../outer/codec.js";
import { MAX_ROUTE_TOKEN_CHARS } from "../outer/fields.js";
import { LIMITS } from "../outer/limits.js";
import { decodeServerFrameV2 } from "../session/codec.js";
import { FILE_MAX_BYTES } from "../session/files.js";
import { MAX_ID_CHARS } from "../session/schema.js";
import {
  CONTROL_VERSION, RESOURCE_CHUNK_BYTES, controlEventFitsRelayFrame, controlRequestFitsRelayFrame, controlResponseFitsRelayFrame,
  decodeControlEvent, decodeControlRequest, decodeControlResponse, encodeControlEvent, encodeControlRequest,
  encodeControlResponse, matchesSessionResourceResponse, type SessionResourceEvent,
} from "./index.js";

const SLOT = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";
const ANCHOR = "abcdefab-1234-4234-8234-abcdefabcdef";
const FILE_VERSION = "a".repeat(64);
const SHA256 = "f".repeat(64);
const CHANNEL = "c".repeat(MAX_ROUTE_TOKEN_CHARS);
// Session id 字段允许完整 UTF-16 字符范围。用 JSON 转义最长的输入测两层封包。
const INNER_ID = "\0".repeat(MAX_ID_CHARS);
const TARGET = { slot_id: SLOT, session_id: SESSION } as const;
const INNER = { protocol_version: 3, session_id: SESSION } as const;
const TX_HEAD = { ...INNER, id: INNER_ID, channel_id: CHANNEL } as const;
const RX_HEAD = { ...INNER, in_reply_to: INNER_ID, target_channel_id: CHANNEL } as const;
const REQUEST = { ...TARGET, type: "session_resource", control_version: CONTROL_VERSION, request_id: "r".repeat(MAX_ROUTE_TOKEN_CHARS), channel_id: CHANNEL } as const;
const RESPONSE = { type: "session_resource_result", control_version: CONTROL_VERSION, in_reply_to: REQUEST.request_id, target_channel_id: CHANNEL, status: "ok" } as const;
const EVENT = { ...TARGET, type: "session_resource_event", control_version: CONTROL_VERSION, target_channel_id: CHANNEL } as const;
const TOOL_REF = { call_entry_id: INNER_ID, tool_call_id: INNER_ID };
const TOOL_OPEN = { ...TX_HEAD, type: "tool_details_open", leaf_id: "leaf", group_id: "group", tool_ref: { call_entry_id: "entry", tool_call_id: "call" } } as const;
const TOOL_RX = { ...RX_HEAD, leaf_id: INNER_ID, group_id: INNER_ID, tool_ref: TOOL_REF, revision: Number.MAX_SAFE_INTEGER } as const;
const DIGEST = { ...REQUEST, frame: { ...TX_HEAD, type: "file_digest", transfer_id: INNER_ID } } as const;
const DIGEST_RESULT = { ...RX_HEAD, type: "file_digest_result", transfer_id: INNER_ID, file_version: FILE_VERSION,
  byte_length: FILE_MAX_BYTES, sha256: SHA256 } as const;
const REPLY = { ...RESPONSE, result: { ...TARGET, frame: DIGEST_RESULT } } as const;
const OPEN = { ...TX_HEAD, type: "file_open", publication_id: "publication" } as const;
const OPENED_FIELDS = {
  ...RX_HEAD, type: "file_opened", transfer_id: "transfer", resume_anchor: ANCHOR,
  file_version: FILE_VERSION, file_name: "note.txt", mime_type: "text/plain", byte_length: 0, preview: { kind: "text" },
} as const;
const OPENED = { ...OPENED_FIELDS, publication_id: OPEN.publication_id };
const DETAILS = { ...EVENT, frame: { ...TOOL_RX, type: "tool_details_chunk", index: Number.MAX_SAFE_INTEGER, final: true,
  total_bytes: RESOURCE_CHUNK_BYTES, data_base64: encodeBase64(new Uint8Array(RESOURCE_CHUNK_BYTES), "standard"),
  sha256: SHA256 } } as const satisfies SessionResourceEvent;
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
  for (const request of [DIGEST, ping, close, { ...REQUEST, frame: { ...OPEN, resume_anchor: ANCHOR } }, { ...REQUEST, frame: TOOL_OPEN }]) {
    expect(decodeControlRequest(encodeControlRequest(request))).toEqual(request);
  }
  const pong = { ...RESPONSE, result: { ...TARGET, frame: { protocol_version: 3, type: "pong", in_reply_to: INNER_ID, target_channel_id: CHANNEL } } } as const;
  const ack = { ...RESPONSE, result: TARGET } as const;
  for (const response of [REPLY, { ...REPLY, result: { ...TARGET, frame: OPENED } }, pong, ack]) {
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
    { ...DIGEST.frame, type: "attachment_chunk" }, { ...DIGEST.frame, type: "file_read", offset: 0 }, DIGEST_RESULT,
    { ...DIGEST.frame, protocol_version: 1 }, { ...DIGEST.frame, leaf_id: null }, { ...DIGEST.frame, offset: 0 },
    { ...DIGEST.frame, channel_id: "other" }, { ...DIGEST.frame, session_id: SLOT }, { ...DIGEST.frame, id: REQUEST.request_id },
    { ...OPEN, resume_anchor: ANCHOR.toUpperCase() },
  ]) expect(() => decodeControlRequest(raw({ ...REQUEST, frame }))).toThrow();
  for (const frame of [
    DETAILS.frame, DIGEST.frame, { ...RX_HEAD, type: "file_chunk", transfer_id: INNER_ID, offset: 0, final: false, data_base64: "aGk=" },
    { ...DIGEST_RESULT, sha256: "digest" }, { ...DIGEST_RESULT, session_id: SLOT }, { ...DIGEST_RESULT, target_channel_id: "other" },
    { ...DIGEST_RESULT, byte_length: FILE_MAX_BYTES + 1 }, { ...DIGEST_RESULT, total_bytes: 0 }, { ...DIGEST_RESULT, source_path: "/tmp" },
    { ...OPENED, resume_anchor: undefined }, { ...OPENED, file_version: undefined },
  ]) expect(() => decodeControlResponse(raw({ ...REPLY, result: { ...TARGET, frame } }))).toThrow();
  for (const frame of [
    OPENED, DIGEST_RESULT, { ...DETAILS.frame, target_channel_id: "other" }, { ...DETAILS.frame, session_id: SLOT },
    { ...DETAILS.frame, data_base64: "//==" }, { ...DETAILS.frame, tool_ref: { ...TOOL_REF, extra: true } },
  ]) expect(() => decodeControlEvent(raw({ ...EVENT, frame }))).toThrow();
});

test("直接成功回包须匹配内外请求标识、槽位、会话及具体操作", () => {
  expect(matchesSessionResourceResponse(DIGEST, REPLY)).toBe(true);
  for (const forged of [
    { ...REPLY, in_reply_to: "other-request" },
    { ...REPLY, target_channel_id: "other-channel" },
    { ...REPLY, result: { ...REPLY.result, slot_id: SESSION } },
    { ...REPLY, result: { ...REPLY.result, session_id: SLOT } },
    { ...REPLY, result: TARGET },
    { ...REPLY, result: { ...TARGET, frame: OPENED } },
    { ...REPLY, result: { ...TARGET, frame: { ...RX_HEAD, type: "file_closed" as const, transfer_id: INNER_ID } } },
    { ...REPLY, result: { ...TARGET, frame: { ...DIGEST_RESULT, in_reply_to: REPLY.in_reply_to } } },
    { ...REPLY, result: { ...TARGET, frame: { ...DIGEST_RESULT, target_channel_id: "other-channel" } } },
    { ...REPLY, result: { ...TARGET, frame: { ...DIGEST_RESULT, session_id: SLOT } } },
    { ...REPLY, result: { ...TARGET, frame: { ...DIGEST_RESULT, transfer_id: "other-transfer" } } },
  ]) expect(matchesSessionResourceResponse(DIGEST, forged)).toBe(false);
  expect(matchesSessionResourceResponse({ ...REQUEST, frame: TOOL_OPEN }, REPLY)).toBe(false);
});

test("打开回包匹配三类来源，续开必须回显原锚", () => {
  const reference = { event_id: "assistant", block_index: 1, offset: 2 };
  const attachment_id = "attachment";
  const sources = [
    [OPEN, OPENED, { ...OPENED, publication_id: "other" }],
    [{ ...TX_HEAD, type: "file_attachment_open", attachment_id }, { ...OPENED_FIELDS, attachment_id }, { ...OPENED_FIELDS, attachment_id: "other" }],
    [{ ...TX_HEAD, type: "file_reference_open", reference }, { ...OPENED_FIELDS, reference },
      { ...OPENED_FIELDS, reference: { ...reference, offset: 3 } }],
  ] as const;
  for (const [input, opened, wrongSource] of sources) {
    const open = { ...REQUEST, frame: input };
    const resumed = { ...REQUEST, frame: { ...input, resume_anchor: ANCHOR } };
    const reply = { ...RESPONSE, result: { ...TARGET, frame: opened } };
    expect(matchesSessionResourceResponse(open, reply)).toBe(true);
    expect(matchesSessionResourceResponse(resumed, reply)).toBe(true);
    expect(matchesSessionResourceResponse(resumed, { ...RESPONSE, result: { ...TARGET, frame: wrongSource } })).toBe(false);
    expect(matchesSessionResourceResponse(resumed, { ...RESPONSE, result: { ...TARGET, frame: { ...opened, resume_anchor: SLOT } } })).toBe(false);
  }
  expect(matchesSessionResourceResponse({ ...REQUEST, frame: OPEN }, REPLY)).toBe(false);
  expect(matchesSessionResourceResponse({ ...REQUEST, frame: sources[1][0] }, { ...RESPONSE, result: { ...TARGET, frame: OPENED } })).toBe(false);
});

test("文件错误严格匹配请求，只有已指定 transfer 的操作回带同一 transfer ID", () => {
  const error = { ...RX_HEAD, type: "file_error", code: "invalid_transfer" } as const;
  const failure = (frame: typeof error & { transfer_id?: string }) => ({ ...RESPONSE, result: { ...TARGET, frame } });
  const close = { ...REQUEST, frame: { ...TX_HEAD, type: "file_close", transfer_id: INNER_ID } } as const;
  const open = { ...REQUEST, frame: OPEN };
  const withTransfer = { ...error, transfer_id: INNER_ID };
  for (const request of [DIGEST, close]) {
    expect(matchesSessionResourceResponse(request, failure(withTransfer))).toBe(true);
    expect(matchesSessionResourceResponse(request, failure(error))).toBe(false);
    expect(matchesSessionResourceResponse(request, failure({ ...error, transfer_id: "other-transfer" }))).toBe(false);
    expect(matchesSessionResourceResponse(request, failure({ ...withTransfer, in_reply_to: "other-request" }))).toBe(false);
  }
  expect(matchesSessionResourceResponse(open, failure(error))).toBe(true);
  expect(matchesSessionResourceResponse(open, failure(withTransfer))).toBe(false);
});

test("文件摘要和 24 KiB 详情在完整两跳预算内，详情仍受原分块上限限制", () => {
  expect(RESOURCE_CHUNK_BYTES).toBe(24 * 1024);
  expect(controlRequestFitsRelayFrame({ ...DIGEST, frame: { ...DIGEST.frame, id: "digest-request" } })).toBe(true);
  expect(controlResponseFitsRelayFrame(REPLY)).toBe(true);
  expect(controlEventFitsRelayFrame(DETAILS)).toBe(true);
  checkDownlink(encodeControlResponse(REPLY));
  checkDownlink(encodeControlEvent(DETAILS));
  const data_base64 = encodeBase64(new Uint8Array(RESOURCE_CHUNK_BYTES + 1), "standard");
  const tool = { ...DETAILS.frame, data_base64, total_bytes: DETAILS.frame.total_bytes + 1 };
  expect(decodeServerFrameV2(tool)).toEqual(tool);
  expect(controlEventFitsRelayFrame({ ...DETAILS, frame: tool })).toBe(false);
});

test("请求明文若能编码但完整 Relay 投影超限，也必须拒绝", () => {
  expect(controlRequestFitsRelayFrame({ ...REQUEST, frame: TOOL_OPEN })).toBe(true);
  const frame = { ...TOOL_OPEN, group_id: INNER_ID };
  const request = { ...REQUEST, frame };
  expect(() => encodeControlRequest(request)).not.toThrow();
  expect(controlRequestFitsRelayFrame(request)).toBe(false);
});
