import { expect, test } from "vitest";
import { encodeBase64, encodeUtf8 } from "../encoding.js";
import { MAX_ROUTE_TOKEN_CHARS } from "../outer/fields.js";
import { LIMITS } from "../outer/limits.js";
import { MAX_ID_CHARS } from "../session/schema.js";
import {
  CONTROL_VERSION, MAX_NOTIFICATION_PAYLOAD_BYTES, controlEventFitsRelayFrame, controlRequestFitsRelayFrame,
  controlResponseFitsRelayFrame, decodeControlEvent, decodeControlRequest, decodeControlResponse, decodePairOk,
  decodePairReply, encodeControlEvent, encodeControlRequest, encodeControlResponse, encodePairOk, encodePairReply,
  matchesControlResponse, matchesNotificationResponse, notificationPayloadSchema, pushSubscriptionDataSchema,
  type CompletionRecord, type ControlRequest, type ControlResponse, type NotificationPayload,
} from "./index.js";

const uuid = (value: number) => `10000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const device = encodeBase64(new Uint8Array(32), "standard");
const publicKey = encodeBase64(new Uint8Array(65).fill(255), "url");
const auth = encodeBase64(new Uint8Array(16).fill(255), "url");
const raw = (value: unknown) => encodeBase64(encodeUtf8(JSON.stringify(value)), "standard");
const requestHead = { control_version: CONTROL_VERSION, request_id: "r".repeat(MAX_ROUTE_TOKEN_CHARS), channel_id: "c".repeat(MAX_ROUTE_TOKEN_CHARS) } as const;
const replyHead = { control_version: CONTROL_VERSION, in_reply_to: requestHead.request_id, target_channel_id: requestHead.channel_id } as const;
const ok = { ...replyHead, status: "ok" } as const;
const identity = { project_id: uuid(1), slot_id: uuid(2), session_id: uuid(3) };
const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/example", p256dh: publicKey, auth };
const binding = { pairing_id: uuid(4), version: 8, key_id: uuid(5), public_key: publicKey, binding_id: uuid(6), configured: true };
const mutate = { pairing_id: binding.pairing_id, expected_version: binding.version - 1, mutation_id: uuid(7) };
const put = { ...requestHead, type: "notification_binding", operation: { kind: "put", ...mutate,
  key_id: binding.key_id, binding_id: binding.binding_id, subscription } } as const;
const bindingReply = { ...ok, type: "notification_binding_result", result: binding } as const;
const probe = { ...requestHead, type: "page_activity", sequence: 1, idle_ms: 300_000, active: false } as const;
const active = { ...probe, sequence: 2, idle_ms: 0, active: true, pairing_id: uuid(8) } as const;
const activityReply = { ...ok, type: "page_activity_result", result: { revision: 0, pairing_id: active.pairing_id } } as const;
const record = { ...identity, kind: "run", status: "complete", group_id: "group", result_id: "run-end", revision: 1,
  unread: true, completed_at: 0, empty: false } as const satisfies CompletionRecord;
const fault = { ...identity, kind: "fault", reason: "blocked", result_id: uuid(9), revision: 2,
  unread: false, completed_at: 1 } as const satisfies CompletionRecord;
const list = { ...requestHead, type: "completion_list" } as const;
const listReply = { ...ok, type: "completion_list_result", result: { revision: 2, items: [fault] } } satisfies ControlResponse;
const read = { ...requestHead, type: "completion_read", slot_id: record.slot_id, session_id: record.session_id,
  result_id: record.result_id, revision: record.revision } as const;
const readReply = { ...listReply, type: "completion_read_result" } as const;
const changed = { type: "completions_changed", control_version: CONTROL_VERSION, revision: 2 } as const;

const requestRoundTrip = (request: ControlRequest) =>
  expect(decodeControlRequest(encodeControlRequest(request))).toEqual(request);
const responseRoundTrip = (response: ControlResponse) =>
  expect(decodeControlResponse(encodeControlResponse(response))).toEqual(response);

test("Control 3 通知操作、广播和两种配对回执独立往返，旧版不兼容", () => {
  expect(CONTROL_VERSION).toBe(3);
  expect(() => decodeControlRequest(raw({ ...put, control_version: 2 }))).toThrow();
  for (const request of [put, { ...put, operation: { kind: "get" } }, { ...put, operation: { kind: "delete", ...mutate } },
    probe, active, { ...active, sequence: 3, active: false }, list, { ...list, cursor: record.slot_id },
    { ...list, slot_ids: [record.slot_id] }, read] satisfies ControlRequest[]) requestRoundTrip(request);
  for (const response of [bindingReply, { ...bindingReply, result: { pairing_id: uuid(4), version: 0,
    key_id: binding.key_id, public_key: publicKey, configured: false } }, activityReply,
    { ...listReply, result: { revision: 1, items: [record], next_cursor: record.slot_id } }, readReply,
    { ...readReply, result: { revision: 2, items: [] } }] satisfies ControlResponse[]) responseRoundTrip(response);
  for (const type of ["notification_binding_result", "page_activity_result", "completion_list_result", "completion_read_result"] as const) {
    for (const code of ["notification_storage", "notification_unconfigured", "stale"] as const) {
      responseRoundTrip({ ...replyHead, type, status: "error", error: { code } });
    }
  }
  expect(decodeControlEvent(encodeControlEvent(changed))).toEqual(changed);
  expect(() => decodeControlResponse(encodeControlEvent(changed))).toThrow();
  expect(() => decodeControlRequest(encodeControlEvent(changed))).toThrow();
  expect(() => decodeControlRequest(raw({ ...put, control_version: 1 }))).toThrow();
  expect(() => decodeControlResponse(raw({ ...bindingReply, control_version: 1 }))).toThrow();
  expect(() => decodeControlEvent(raw({ ...changed, control_version: 1 }))).toThrow();

  const pair = { control_version: CONTROL_VERSION, in_reply_to: "pair-attempt", device_id: device } as const;
  const pairOk = { ...pair, type: "pair_ok", hostname: "测试" } as const;
  const pairError = { ...pair, type: "pair_error", code: "notification_storage" } as const;
  expect(encodePairOk(pairOk)).toBe(encodePairReply(pairOk));
  expect(decodePairOk(encodePairReply(pairOk))).toEqual(pairOk);
  expect(decodePairReply(encodePairOk(pairOk))).toEqual(pairOk);
  expect(decodePairReply(encodePairReply(pairError))).toEqual(pairError);
  expect(() => decodePairOk(encodePairReply(pairError))).toThrow();
  expect(() => decodeControlResponse(encodePairReply(pairError))).toThrow();
  for (const extra of [{ control_version: 1 }, { code: "notification_unconfigured" }, { device_id: auth }, { hostname: "unknown" }]) {
    expect(() => decodePairReply(raw({ ...pairError, ...extra }))).toThrow();
  }
});

test("订阅仅接受扁平形状、绝对 HTTPS 且无用户信息与片段，密钥长度和编码唯一", () => {
  expect(pushSubscriptionDataSchema.parse(subscription)).toEqual(subscription);
  for (const endpoint of ["/relative", "//example.invalid/path", "http://example.invalid/", "https:example.invalid", "https://",
    "https:///example.invalid", "https://u:p@example.invalid/", "https://@example.invalid/", "https://example.invalid/#",
    "https://example.invalid/#x", "https://example.invalid/a\tb", "https://example.invalid\\x",
    "https://example.invalid/" + "x".repeat(2048)]) {
    expect(pushSubscriptionDataSchema.safeParse({ ...subscription, endpoint }).success, endpoint).toBe(false);
  }
  for (const value of [{ keys: { auth, p256dh: publicKey } }, { p256dh: publicKey + "=" }, { p256dh: auth },
    { auth: publicKey }, { auth: auth.replaceAll("_", "/") }, { auth: auth.slice(0, -1) + "x" }]) {
    expect(pushSubscriptionDataSchema.safeParse({ ...subscription, ...value }).success).toBe(false);
  }
  for (const operation of [{ ...put.operation, expected_version: -1 }, { ...put.operation, mutation_id: "bad" },
    { ...put.operation, pairing_id: "bad" }, { ...put.operation, key_id: "bad" },
    { ...put.operation, binding_id: "bad" }, { kind: "get", subscription }, { kind: "delete", ...mutate, subscription }]) {
    expect(() => decodeControlRequest(raw({ ...put, operation }))).toThrow();
  }
  for (const result of [{ ...binding, subscription }, { ...binding, version: Number.MAX_SAFE_INTEGER + 1 },
    { ...binding, public_key: auth }]) expect(() => decodeControlResponse(raw({ ...bindingReply, result }))).toThrow();
});

test("活动探测不能续约，列表、已读和事件均拒绝多余信息或不合法修订", () => {
  for (const invalid of [
    { ...probe, active: true }, { ...probe, sequence: 0 }, { ...probe, sequence: 1.5 }, { ...active, pairing_id: "bad" },
    { ...active, idle_ms: -1 }, { ...active, idle_ms: 300_001 }, { ...active, timestamp: 42 },
    { ...list, cursor: record.slot_id, slot_ids: [record.slot_id] }, { ...list, cursor: "bad" }, { ...list, slot_ids: [] },
    { ...list, slot_ids: [record.slot_id, record.slot_id] }, { ...list, slot_ids: Array.from({ length: 33 }, (_, i) => uuid(i)) },
    { ...read, revision: -1 }, { ...read, result_id: "" }, { ...read, result_id: "x".repeat(MAX_ID_CHARS + 1) },
    { ...read, session_id: "bad" }, { ...read, active: true },
  ]) expect(() => decodeControlRequest(raw(invalid))).toThrow();
  for (const item of [{ ...record, preview: "private" }, { ...fault, group_id: "g" }, { ...record, reason: "startup" },
    { ...fault, reason: "runtime error" }, { ...record, empty: undefined }, { ...record, revision: 0 }, { ...record, completed_at: -1 }]) {
    expect(() => decodeControlResponse(raw({ ...listReply, result: { revision: 2, items: [item] } }))).toThrow();
  }
  for (const result of [{ ...listReply.result, revision: -1 }, { ...listReply.result, next_cursor: uuid(40) },
    { ...listReply.result, items: Array.from({ length: 33 }, (_, i) => ({ ...record, slot_id: uuid(i) })) }]) {
    expect(() => decodeControlResponse(raw({ ...listReply, result }))).toThrow();
  }
  expect(() => decodeControlResponse(raw({ ...readReply, result: { revision: 2, items: [record, fault] } }))).toThrow();
  expect(() => decodeControlResponse(raw({ ...readReply, result: { ...readReply.result, next_cursor: fault.slot_id } }))).toThrow();
  expect(() => decodeControlResponse(raw({ ...activityReply, result: { ...activityReply.result, pairing_id: "bad" } }))).toThrow();
  for (const extra of [{ revision: -1 }, { revision: Number.MAX_SAFE_INTEGER + 1 }, { except_channel_id: requestHead.channel_id }]) {
    expect(() => decodeControlEvent(raw({ ...changed, ...extra }))).toThrow();
  }
});

test("通知回包核对路由与资源；旧已读可以得到同一会话的新结果", () => {
  const route = { device_id: device, control_runtime_id: uuid(10), request_id: put.request_id, channel_id: put.channel_id };
  expect(matchesControlResponse(route, route, bindingReply)).toBe(true);
  expect(matchesControlResponse(route, { ...route, control_runtime_id: uuid(11) }, bindingReply)).toBe(false);
  expect(matchesNotificationResponse(put, bindingReply)).toBe(true);
  expect(matchesNotificationResponse(put, { ...bindingReply, target_channel_id: "other" })).toBe(false);
  expect(matchesNotificationResponse(put, { ...bindingReply, in_reply_to: "other" })).toBe(false);
  expect(matchesNotificationResponse(put, activityReply)).toBe(false);
  for (const field of ["pairing_id", "key_id", "binding_id"] as const) {
    expect(matchesNotificationResponse(put, { ...bindingReply, result: { ...binding, [field]: uuid(50) } })).toBe(false);
  }
  expect(matchesNotificationResponse({ ...put, operation: { kind: "delete", ...mutate } }, bindingReply)).toBe(false);
  expect(matchesNotificationResponse(probe, activityReply)).toBe(true);
  expect(matchesNotificationResponse(active, activityReply)).toBe(true);
  expect(matchesNotificationResponse({ ...active, pairing_id: binding.pairing_id }, activityReply)).toBe(false);
  expect(matchesNotificationResponse({ ...list, slot_ids: [record.slot_id] }, listReply)).toBe(true);
  expect(matchesNotificationResponse({ ...list, slot_ids: [uuid(11)] }, listReply)).toBe(false);
  expect(matchesNotificationResponse(read, readReply)).toBe(true);
  expect(matchesNotificationResponse({ ...read, session_id: uuid(11) }, readReply)).toBe(false);
  expect(matchesNotificationResponse({ ...read, slot_id: uuid(11) }, readReply)).toBe(false);
});

test("通知控制消息沿用 Relay 双跳及配对预算", () => {
  const prefix = "https://fcm.googleapis.com/";
  const maximumEndpoint = prefix + "x".repeat(2048 - prefix.length);
  const maximumPut = { ...put, operation: { ...put.operation, subscription: { ...subscription, endpoint: maximumEndpoint } } };
  requestRoundTrip(maximumPut);
  // 订阅长度与完整外层帧是独立上限；典型 UUID 路由令牌可容纳该订阅。
  expect(controlRequestFitsRelayFrame({ ...maximumPut, request_id: `request_${uuid(11)}`, channel_id: `channel_${uuid(12)}` })).toBe(true);
  expect(controlRequestFitsRelayFrame(maximumPut)).toBe(false);
  expect(controlRequestFitsRelayFrame({ ...list, slot_ids: Array.from({ length: 32 }, (_, i) => uuid(i)) })).toBe(true);
  expect(controlRequestFitsRelayFrame({ ...read, result_id: "\0".repeat(MAX_ID_CHARS) })).toBe(true);
  const items = Array.from({ length: 32 }, (_, index) => ({ ...record, slot_id: uuid(index),
    group_id: uuid(index + 100), result_id: uuid(index + 200) }));
  expect(controlResponseFitsRelayFrame({ ...listReply, result: { revision: 2, items, next_cursor: items.at(-1)!.slot_id } })).toBe(true);
  const extreme = { ...record, group_id: "\0".repeat(MAX_ID_CHARS), result_id: "\0".repeat(MAX_ID_CHARS) };
  expect(controlResponseFitsRelayFrame({ ...readReply, result: { revision: 2, items: [extreme] } })).toBe(true);
  expect(controlResponseFitsRelayFrame({ ...listReply, result: { revision: 2,
    items: items.map(({ slot_id }) => ({ ...extreme, slot_id })) } })).toBe(false);
  expect(controlEventFitsRelayFrame({ ...changed, revision: Number.MAX_SAFE_INTEGER })).toBe(true);
  expect(() => decodePairReply(encodeBase64(new Uint8Array(LIMITS.pairingBytes + 1), "standard")))
    .toThrow(expect.objectContaining({ code: "size" }));
});

test("Web Push 明文校验严格字段、长度与 JSON UTF-8 字节预算", () => {
  const payload: NotificationPayload = { v: 1, device_id: device, ...identity, pairing_id: binding.pairing_id,
    binding_id: binding.binding_id, result_id: record.result_id, title: "测试", body: "处理完成" };
  expect(notificationPayloadSchema.parse(payload)).toEqual(payload);
  for (const extra of [{ device_id: auth }, { slot_id: "bad" }, { v: 2 }, { url: "/app" }, { result_id: "" },
    { title: "" }, { title: "x".repeat(241) }, { body: "" }, { body: "x".repeat(1401) }]) {
    expect(notificationPayloadSchema.safeParse({ ...payload, ...extra }).success).toBe(false);
  }
  const baseBytes = encodeUtf8(JSON.stringify({ ...payload, body: "" })).byteLength;
  const available = MAX_NOTIFICATION_PAYLOAD_BYTES - baseBytes;
  const body = "测".repeat(Math.floor(available / 3)) + "x".repeat(available % 3);
  expect(notificationPayloadSchema.safeParse({ ...payload, body }).success).toBe(true);
  expect(notificationPayloadSchema.safeParse({ ...payload, body: body + "x" }).success).toBe(false);
  expect(notificationPayloadSchema.safeParse({ ...payload, body: "\0".repeat(800) }).success).toBe(false);
});
