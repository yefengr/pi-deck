import { describe, expect, test } from "vitest";
import type { LaunchWireModel } from "@pi-deck/protocol/control";
import { confirmedLaunchConfig, launchConfigFrame } from "./launch-configuration";
import type { TimelineScope } from "./timeline-runtime";

const model: LaunchWireModel = { provider: "fixture", id: "atlas", name: "Atlas", context_window: 4096, reasoning: true, vision: false,
  available_thinking_levels: ["off", "medium", "high"], thinking_level: "medium" };
const scope: TimelineScope = { deviceId: "device", endpointId: "slot", runtimeInstanceId: "runtime", sessionId: "session", leafId: null,
  channelId: "channel", selfSenderRef: "self" };
const config = { expectedModel: model, overrides: { model, thinkingLevel: "high" as const } };
const reply = { protocol_version: 2 as const, in_reply_to: "request", target_channel_id: "channel" };

describe("launch configuration receipts", () => {
  test("qualifies only model requests and uses the current live scope", () => {
    const live = { session_id: scope.sessionId, channel_id: scope.channelId, leaf_id: scope.leafId };
    expect(launchConfigFrame("list_models", config, scope, "request")).toMatchObject({ ...live, type: "list_models", model_thinking_levels: 1 });
    expect(launchConfigFrame("model_set", config, scope, "request")).toMatchObject({ ...live, type: "model_set", model_id: model.id, provider: model.provider, model_thinking_levels: 1 });
    const setThinking = launchConfigFrame("thinking_set", config, scope, "request");
    expect(setThinking).toMatchObject({ ...live, type: "thinking_set", level: "high" });
    expect(setThinking).not.toHaveProperty("model_thinking_levels");
    expect(launchConfigFrame("list_models", { ...config, expectedModel: null }, scope, "request")).toBeNull();
  });

  test("requires an explicit matching model identity, not the name or an item in the list", () => {
    const list = { ...reply, type: "models_list" as const, models: [model], thinking_level: "medium" as const };
    expect(confirmedLaunchConfig("list_models", config, list)).toBeNull();
    expect(confirmedLaunchConfig("list_models", config, { ...list, current: { ...model, provider: "other" } })).toBeNull();
    expect(confirmedLaunchConfig("list_models", config, { ...list, current: { ...model, name: "Renamed" } })).not.toBeNull();
  });

  test("a model or thinking request only accepts the corresponding matching action_ok", () => {
    const modelOk = { ...reply, type: "action_ok" as const, action: "model_set" as const, model, thinking_level: "medium" as const };
    const thinkingOk = { ...reply, type: "action_ok" as const, action: "thinking_set" as const, thinking_level: "high" as const };
    expect(confirmedLaunchConfig("model_set", config, modelOk)).toBe(modelOk);
    expect(confirmedLaunchConfig("model_set", config, { ...modelOk, model: { ...model, id: "other" } })).toBeNull();
    expect(confirmedLaunchConfig("model_set", config, thinkingOk)).toBeNull();
    expect(confirmedLaunchConfig("thinking_set", config, thinkingOk)).toBe(thinkingOk);
    expect(confirmedLaunchConfig("thinking_set", config, { ...thinkingOk, thinking_level: "medium" })).toBeNull();
    expect(confirmedLaunchConfig("thinking_set", config, { ...reply, type: "action_error", action: "thinking_set", error: "fixture" })).toBeNull();
  });
});
