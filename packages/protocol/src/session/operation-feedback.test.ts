import { describe, expect, test } from "vitest";
import { clientFrameTypes, decodeClientFrameV2, decodeServerFrameV2, encodeClientFrameV2, encodeServerFrameV2, MODEL_LIST_LIMIT, serverFrameTypes } from "./index.js";

const direct = { protocol_version: 2, target_channel_id: "channel", in_reply_to: "request" };
const request = { protocol_version: 2, channel_id: "channel", id: "request", session_id: "session", leaf_id: null };
const model = { id: "model", name: "Model", provider: "provider", reasoning: true, context_window: 100, vision: false };

describe("operation feedback strict contract", () => {
  test("rejects in-place new session requests and receipts without dropping workspace migration notices", () => {
    const action = "session_new";
    expect(clientFrameTypes.has(action)).toBe(false);
    expect(() => decodeClientFrameV2({ ...request, type: action })).toThrow();
    expect(() => decodeServerFrameV2({ ...direct, type: "action_ok", action, session_id: "new-session" })).toThrow();
    expect(() => decodeServerFrameV2({ ...direct, type: "action_error", action, error: "failed" })).toThrow();
    const notice = { protocol_version: 2, type: "bye", session_id: "session", leaf_id: null, reason: "session_replaced" };
    expect(decodeServerFrameV2(notice)).toEqual(notice);
  });
  test("cancel pins a main run or omits the group for background only", () => {
    const frame = { protocol_version: 2, type: "cancel", id: "cancel", channel_id: "channel", session_id: "session", leaf_id: null };
    expect(decodeClientFrameV2(frame)).toEqual(frame);
    expect(() => decodeClientFrameV2({ ...frame, group_id: "" })).toThrow();
    expect(decodeClientFrameV2({ ...frame, group_id: "run" })).toHaveProperty("group_id", "run");
    expect(() => decodeClientFrameV2({ ...frame, group_id: "run", target_id: "old" })).toThrow();
  });
  test("execution snapshots are complete Owner broadcasts, not private receipts", () => {
    const state = { protocol_version: 2, type: "execution_state", session_id: "session", leaf_id: null, background_active: true };
    expect(serverFrameTypes.has("execution_state")).toBe(true);
    for (const fields of [{}, { group_id: "first" }, { background_active: false }]) {
      expect(decodeServerFrameV2({ ...state, ...fields })).toEqual({ ...state, ...fields });
    }
    for (const fields of [{ group_id: null }, { background_active: undefined }, { background_active: 1 }, { target_channel_id: "other" }]) {
      expect(() => decodeServerFrameV2({ ...state, ...fields })).toThrow();
    }
  });
  test.each([
    { action: "model_set", model, thinking_level: "low" },
    { action: "thinking_set", thinking_level: "off" },
    { action: "thinking_set", thinking_level: "max" },
    { action: "session_name_set", session_id: "session", session_name: "项目周报" },
    ...["accepted", "completed", "cancelled"].map((phase) => ({ action: "session_compact", phase })),
    ...["accepted", "completed"].map((phase) => ({ action: "session_reload", session_id: "session", phase })),
  ])("validates action-specific success $action $phase", (fields) => {
    const frame = { ...direct, type: "action_ok", ...fields };
    expect(decodeServerFrameV2(frame)).toEqual(frame);
    for (const key of Object.keys(fields).filter((key) => key !== "action")) {
      const missing = { ...frame } as Record<string, unknown>;
      delete missing[key];
      expect(() => decodeServerFrameV2(missing)).toThrow();
    }
    expect(() => decodeServerFrameV2({ ...frame, extra: true })).toThrow();
    expect(() => decodeServerFrameV2({ ...direct, type: "action_ok", action: fields.action })).toThrow();
  });
  test("rename requires the current channel and accepts only display-safe names", () => {
    const frame = { ...request, type: "session_name_set", session_name: "项目周报" };
    expect(decodeClientFrameV2(frame)).toEqual(frame);
    for (const session_name of ["", "  ", "line\nbreak", "/Users/example", "长".repeat(33)]) {
      expect(() => decodeClientFrameV2({ ...frame, session_name })).toThrow();
    }
    expect(() => decodeClientFrameV2({ ...frame, leaf_id: undefined })).toThrow();
    expect(() => decodeClientFrameV2({ ...frame, source_path: "/tmp/example" })).toThrow();
    expect(decodeServerFrameV2({ ...direct, type: "action_error", action: "session_name_set", error: "Rename failed" }))
      .toHaveProperty("action", "session_name_set");
  });
  test("name snapshots and broadcasts carry only display metadata for this session", () => {
    const ready = { ...direct, type: "session_ready", session_id: "session", leaf_id: null, head_seq: 0, self_sender_ref: "self" };
    const changed = { protocol_version: 2, type: "session_name_changed", session_id: "session", leaf_id: "leaf" };
    expect(serverFrameTypes.has("session_name_changed")).toBe(true);
    for (const frame of [ready, changed]) {
      expect(decodeServerFrameV2(frame)).toEqual(frame);
      expect(decodeServerFrameV2({ ...frame, session_name: "项目周报" })).toHaveProperty("session_name", "项目周报");
      expect(() => decodeServerFrameV2({ ...frame, session_name: "/Users/example" })).toThrow();
    }
    expect(() => decodeServerFrameV2({ ...changed, target_channel_id: "channel" })).toThrow();
    expect(() => decodeClientFrameV2(changed)).toThrow();
  });
  test("reload accepts no parameters and broadcasts only that the existing session has reloaded", () => {
    const reload = { ...request, type: "session_reload" };
    expect(decodeClientFrameV2(reload)).toEqual(reload);
    expect(() => decodeClientFrameV2({ ...reload, args: "anything" })).toThrow();
    expect(() => decodeClientFrameV2({ ...reload, leaf_id: undefined })).toThrow();
    const reloaded = { protocol_version: 2, type: "session_reloaded", session_id: "session", leaf_id: null };
    expect(serverFrameTypes.has("session_reloaded")).toBe(true);
    expect(decodeServerFrameV2(reloaded)).toEqual(reloaded);
    expect(() => decodeServerFrameV2({ ...reloaded, target_channel_id: "channel" })).toThrow();
    expect(() => decodeServerFrameV2({ ...reloaded, path: "/private/config" })).toThrow();
    expect(() => decodeServerFrameV2({ ...direct, type: "action_ok", action: "session_reload", session_id: "session", phase: "cancelled" })).toThrow();
  });
  test("rejects the removed model thinking capability without changing ordinary requests or pong", () => {
    const obsolete = { model_thinking_levels: 1 };
    for (const fields of [{ type: "ping" }, { type: "list_models" }, { type: "model_set", model_id: "model", provider: "provider" }]) {
      const frame = { ...request, ...fields };
      expect(decodeClientFrameV2(frame)).toEqual(frame);
      expect(() => decodeClientFrameV2({ ...frame, ...obsolete })).toThrow();
    }
    const pong = { ...direct, type: "pong" };
    expect(decodeServerFrameV2(pong)).toEqual(pong);
    expect(() => decodeServerFrameV2({ ...pong, ...obsolete })).toThrow();
  });
  test("thinking_set requires the same model identity as model_set", () => {
    const frame = { ...request, protocol_version: 2 as const, type: "thinking_set" as const, level: "max" as const,
      provider: model.provider, model_id: model.id };
    expect(decodeClientFrameV2(encodeClientFrameV2(frame))).toEqual(frame);
    for (const field of ["provider", "model_id"] as const) {
      for (const invalid of [undefined, "", "x".repeat(257), null, 1]) {
        expect(() => decodeClientFrameV2({ ...frame, [field]: invalid })).toThrow();
      }
    }
  });
  test("models list requires bounded candidates, a boolean truncation flag, and the actual thinking level", () => {
    const available_thinking_levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
    const listed = { ...model, available_thinking_levels: [...available_thinking_levels] };
    const frame = { ...direct, protocol_version: 2 as const, type: "models_list" as const, models: [listed], current: model,
      truncated: false, thinking_level: "high" as const };
    expect(decodeServerFrameV2(encodeServerFrameV2(frame))).toEqual(frame);
    expect(decodeServerFrameV2({ ...frame, truncated: true, models: Array(MODEL_LIST_LIMIT).fill(listed) })).toHaveProperty("truncated", true);
    for (const fields of [{ thinking_level: undefined }, { truncated: undefined }, { truncated: 0 },
      { models: [model] }, { models: Array(MODEL_LIST_LIMIT + 1).fill(listed) }, { current: listed }]) {
      expect(() => decodeServerFrameV2({ ...frame, ...fields })).toThrow();
    }
    for (const levels of [["high", "high"], ["other"], [...available_thinking_levels, "off"], "off"]) {
      expect(() => decodeServerFrameV2({ ...frame, models: [{ ...model, available_thinking_levels: levels }] })).toThrow();
    }
    expect(decodeServerFrameV2({ ...frame, models: [{ ...model, available_thinking_levels: [] }] })).toHaveProperty("models.0.available_thinking_levels", []);
  });
  test.each([{ type: "models_list", models: [], current: model, truncated: false }, { type: "action_ok", action: "model_set", model }])(
    "allows optional current-model capabilities on $type", (fields) => {
      const frame = { ...direct, ...fields, thinking_level: "off" };
      expect(decodeServerFrameV2(frame)).toEqual(frame);
      for (const levels of [[], ["off"], ["low", "off", "max"]]) {
        expect(decodeServerFrameV2({ ...frame, available_thinking_levels: levels })).toHaveProperty("available_thinking_levels", levels);
      }
      for (const levels of [["high", "high"], ["other"], Array(8).fill("off"), "off"]) {
        expect(() => decodeServerFrameV2({ ...frame, available_thinking_levels: levels })).toThrow();
      }
    },
  );
  test("thinking_set success still carries only the actual level", () => {
    const frame = { ...direct, type: "action_ok", action: "thinking_set", thinking_level: "high" };
    expect(decodeServerFrameV2(frame)).toEqual(frame);
    expect(() => decodeServerFrameV2({ ...frame, available_thinking_levels: ["high"] })).toThrow();
    expect(() => decodeServerFrameV2({ ...frame, provider: model.provider, model_id: model.id })).toThrow();
  });
  test("compaction activity is registered, broadcast-only, and carries no sensitive fields", () => {
    expect(serverFrameTypes.has("compaction_activity")).toBe(true);
    for (const status of ["running", "completed", "failed", "cancelled"]) {
      for (const reason of ["manual", "threshold", "overflow"]) {
        const frame = { protocol_version: 2, type: "compaction_activity", session_id: "session", leaf_id: null, status, reason };
        expect(decodeServerFrameV2(frame)).toEqual(frame);
        expect(() => decodeClientFrameV2(frame)).toThrow();
        for (const key of ["in_reply_to", "error", "summary", "target_channel_id"]) {
          expect(() => decodeServerFrameV2({ ...frame, [key]: "private" })).toThrow();
        }
      }
    }
  });
});
