import { expect, test } from "vitest";
import { encodeOuter, LIMITS, type RouteToOwner } from "../outer/index.js";
import {
  controlRequestSchema,
  controlResponseFitsRelayFrame,
  controlResponseSchema,
  decodeControlRequest,
  decodeControlResponse,
  encodeControlRequest,
  encodeControlResponse,
  launchWireCommandSchema,
  launchWireModelSchema,
  MAX_CONTROL_PAGE_ITEMS,
  MAX_LAUNCH_COMMANDS,
  type ControlRequest,
  type ControlResponse,
  type LaunchWireModel,
} from "./index.js";

const uuid = "10000000-0000-4000-8000-000000000001";
const identity = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const model: LaunchWireModel = {
  id: "anthropic/claude-sonnet-4:thinking",
  name: '模型"标\\尾😀',
  provider: "openrouter",
  reasoning: true,
  context_window: 200_000,
  vision: true,
  available_thinking_levels: ["off", "high", "xhigh"],
  thinking_level: "high",
};
const requestHead = { control_version: 1, request_id: "request", channel_id: "channel" } as const;
const responseHead = {
  control_version: 1,
  in_reply_to: "r".repeat(96),
  target_channel_id: "c".repeat(96),
  status: "ok",
} as const;
const response = (items: LaunchWireModel[]): ControlResponse => ({
  ...responseHead,
  type: "list_project_models_result",
  result: { items, next_cursor: "snapshot:offset_120" },
});
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const route = (reply: ControlResponse): RouteToOwner => ({
  type: "route",
  device_id: identity,
  purpose: "control",
  target: { kind: "control", control_runtime_id: uuid },
  route_id: "r".repeat(96),
  traffic_class: "control",
  ct: encodeControlResponse(reply),
  target_owner_id: identity,
  delivery_id: "d".repeat(96),
});

test("slot names are display-safe and a full page stays within the Relay frame budget", () => {
  const result = (session_name: string) => ({
    ...responseHead, type: "list_slots_result", result: { items: Array.from({ length: MAX_CONTROL_PAGE_ITEMS }, (_, index) => ({
      slot_id: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`, project_id: uuid, session_id: uuid,
      state: "running" as const, runtime_instance_id: uuid, session_name,
    })), next_cursor: uuid },
  } as const);
  const named = result('"'.repeat(96));
  expect(controlResponseFitsRelayFrame(named)).toBe(true);
  expect(decodeControlResponse(encodeControlResponse(named))).toEqual(named);
  for (const invalid of ["", "/tmp/file", "换\n行", "字".repeat(33)]) {
    expect(controlResponseFitsRelayFrame(result(invalid))).toBe(false);
  }
});

// 同一个合法页面仅改变名称，便于定位真实 Base64 + 完整信封预算的边界。
function paddedResponse(padding: number, unit: string): ControlResponse {
  return response(Array.from({ length: 120 }, (_, index) => {
    const take = Math.min(128, padding);
    padding -= take;
    return { ...model, id: `model-${index}`, name: unit.repeat(take) };
  }));
}

test("launch model preserves identities and uses UTF-16 limits with session model capabilities", () => {
  expect(launchWireModelSchema.parse(model)).toEqual(model);
  expect(launchWireModelSchema.safeParse({
    ...model, id: "😀".repeat(128), name: "😀".repeat(128), provider: "😀".repeat(64),
  }).success).toBe(true);
  for (const invalid of [
    { id: "x".repeat(257) }, { name: "😀".repeat(129) }, { provider: "x".repeat(129) },
    { id: "" }, { provider: "" }, { reasoning: "true" }, { vision: 1 },
    { context_window: -1 }, { context_window: 1.5 }, { context_window: Infinity },
    { available_thinking_levels: [] }, { available_thinking_levels: ["off", "off"] },
    { available_thinking_levels: ["unsupported"] }, { thinking_level: "minimal" },
    { thinking_level: "unsupported" }, { local_path: "/fixture" },
  ]) expect(launchWireModelSchema.safeParse({ ...model, ...invalid }).success, JSON.stringify(invalid)).toBe(false);
  expect(launchWireModelSchema.safeParse({ ...model, context_window: 0 }).success).toBe(true);
  for (const field of ["id", "name", "provider"] as const) {
    for (const unsafe of ["/Users/fixture/model", "C:\\Users\\fixture", "\\\\server\\model", "Model /home/fixture", "a\u0000b", "a\u001fb", "a\u007fb", "a\u0085b", "a\u009fb"]) {
      expect(launchWireModelSchema.safeParse({ ...model, [field]: unsafe }).success).toBe(false);
    }
  }
});

test("launch commands reuse session name rules and exclude extension commands", () => {
  expect(MAX_LAUNCH_COMMANDS).toBe(256);
  for (const source of ["skill", "prompt"] as const) {
    expect(launchWireCommandSchema.parse({ name: "命令".repeat(64), source })).toEqual({ name: "命令".repeat(64), source });
  }
  for (const name of ["", "x".repeat(129), "a/b", "C:\\Users\\private", "a b", "a\nb", "a\u0000b", "a\u0085b"]) {
    expect(launchWireCommandSchema.safeParse({ name, source: "skill" }).success).toBe(false);
  }
  expect(launchWireCommandSchema.safeParse({ name: "ok", source: "extension" }).success).toBe(false);
  expect(launchWireCommandSchema.safeParse({ name: "ok", source: "prompt", path: "/fixture" }).success).toBe(false);
});

test("launch requests round trip and reject unknown fields, versions and invalid cursor tokens", () => {
  const requests: ControlRequest[] = [
    { ...requestHead, type: "inspect_project_launch", project_id: uuid },
    { ...requestHead, type: "list_project_models", project_id: uuid, cursor: "snapshot:offset_32" },
    { ...requestHead, type: "list_project_commands", project_id: uuid },
  ];
  for (const request of requests) {
    expect(decodeControlRequest(encodeControlRequest(request))).toEqual(request);
    for (const extra of [{ path: "/fixture" }, { control_version: 2 }, { project_id: "not-uuid" }]) {
      expect(controlRequestSchema.safeParse({ ...request, ...extra }).success).toBe(false);
    }
  }
  for (const cursor of ["", "x".repeat(97), "opaque/token", "with space"]) {
    expect(controlRequestSchema.safeParse({ ...requests[1], cursor }).success).toBe(false);
  }
  expect(controlRequestSchema.safeParse({ ...requests[0], cursor: "unexpected" }).success).toBe(false);
  expect(controlRequestSchema.safeParse({ ...requests[2], cursor: "unexpected" }).success).toBe(false);
});

test("all launch responses have strict ok/error variants and command bounds", () => {
  const responses: ControlResponse[] = [
    { ...responseHead, type: "inspect_project_launch_result", result: { has_commands: false } },
    { ...responseHead, type: "inspect_project_launch_result", result: { default_model: model, thinking_level: "off", has_commands: true } },
    response([model]),
    { ...responseHead, type: "list_project_commands_result", result: { commands: Array.from({ length: MAX_LAUNCH_COMMANDS }, () => ({ name: "skill", source: "skill" })), truncated: true } },
  ];
  for (const reply of responses) {
    expect(decodeControlResponse(encodeControlResponse(reply))).toEqual(reply);
    expect(controlResponseSchema.safeParse({ ...reply, extra: true }).success).toBe(false);
    expect(controlResponseSchema.safeParse({ ...reply, error: { code: "not_found" } }).success).toBe(false);
    const error = { ...responseHead, type: reply.type, status: "error", error: { code: "project_unavailable" } } as const;
    expect(decodeControlResponse(encodeControlResponse(error))).toEqual(error);
    expect(controlResponseSchema.safeParse({ ...error, result: reply.result }).success).toBe(false);
    expect(controlResponseSchema.safeParse({ ...error, error: { code: "unknown" } }).success).toBe(false);
  }
  for (const result of [
    { commands: [], truncated: false, path: "/fixture" }, { commands: [] },
    { commands: [], truncated: "false" },
    { commands: Array.from({ length: MAX_LAUNCH_COMMANDS + 1 }, () => ({ name: "skill", source: "skill" })), truncated: true },
  ]) expect(controlResponseSchema.safeParse({ ...responseHead, type: "list_project_commands_result", result }).success).toBe(false);
  expect(controlResponseSchema.safeParse({ ...responseHead, type: "inspect_project_launch_result", result: {} }).success).toBe(false);
  expect(controlResponseSchema.safeParse({ ...responseHead, type: "inspect_project_launch_result", result: { has_commands: false, path: "/fixture" } }).success).toBe(false);
});

test("model pages use token cursors and permit more than 32 items, up to 4096", () => {
  expect(decodeControlResponse(encodeControlResponse(response(Array.from({ length: 33 }, () => model))))).toEqual(response(Array.from({ length: 33 }, () => model)));
  expect(controlResponseSchema.safeParse(response(Array.from({ length: 4096 }, () => model))).success).toBe(true);
  expect(controlResponseSchema.safeParse(response(Array.from({ length: 4097 }, () => model))).success).toBe(false);
  for (const result of [
    { items: [], next_cursor: "bad/cursor" }, { items: [], next_cursor: "x".repeat(97) },
    { items: [], next_cursor: "" }, { items: [], local_path: "/fixture" },
  ]) expect(controlResponseSchema.safeParse({ ...responseHead, type: "list_project_models_result", result }).success).toBe(false);
});

test("relay budget includes UTF-8, JSON escapes, Base64 and maximum routing fields at 64 KiB", () => {
  for (const unit of ["😀", '测"', "x\\"]) {
    let low = 0;
    let high = 120 * 128;
    expect(controlResponseFitsRelayFrame(paddedResponse(low, unit))).toBe(true);
    expect(controlResponseFitsRelayFrame(paddedResponse(high, unit))).toBe(false);
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (controlResponseFitsRelayFrame(paddedResponse(middle, unit))) low = middle;
      else high = middle;
    }
    const fitting = paddedResponse(low, unit);
    const overflowing = paddedResponse(high, unit);
    const fittingRoute = route(fitting);
    const overflowingRoute = route(overflowing);
    const fitBytes = bytes(encodeOuter("relayToOwner", fittingRoute));
    const overflowBytes = bytes(JSON.stringify(overflowingRoute));
    expect(fitBytes).toBeLessThan(LIMITS.controlDownBytes);
    expect(overflowBytes).toBeGreaterThanOrEqual(LIMITS.controlDownBytes);
    expect(overflowBytes - fitBytes).toBeLessThanOrEqual(8);
    expect(bytes(JSON.stringify(overflowing))).toBeLessThan(LIMITS.controlDownBytes);
    expect(overflowingRoute.ct.length).toBeLessThan(LIMITS.controlDownBytes);
    expect(controlResponseFitsRelayFrame(overflowing)).toBe(false);
    expect(bytes(encodeOuter("relayToOwner", { ...overflowingRoute, delivery_id: "d" }))).toBeLessThan(LIMITS.controlDownBytes);
    expect(decodeControlResponse(fittingRoute.ct)).toEqual(fitting);
  }
});

test("complete outer frame accepts exactly 64 KiB while the response helper requires spare capacity", () => {
  const base = route(response([model]));
  const overhead = bytes(JSON.stringify({ ...base, ct: "" }));
  const exact = { ...base, ct: "A".repeat(LIMITS.controlDownBytes - overhead) };
  expect(bytes(encodeOuter("relayToOwner", exact))).toBe(LIMITS.controlDownBytes);
  expect(() => encodeOuter("relayToOwner", { ...exact, ct: `${exact.ct}A` })).toThrow(/exceeds/);
});

test("relay budget returns false for schema and size errors, not just valid large pages", () => {
  expect(controlResponseFitsRelayFrame(response([model]))).toBe(true);
  expect(controlResponseFitsRelayFrame({ ...response([model]), unexpected: true } as ControlResponse)).toBe(false);
  expect(controlResponseFitsRelayFrame(response([{ ...model, thinking_level: "minimal" }]))).toBe(false);
  expect(controlResponseFitsRelayFrame(response(Array.from({ length: 4096 }, () => model)))).toBe(false);
});
