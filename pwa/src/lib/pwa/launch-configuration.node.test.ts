import { describe, expect, test } from "vitest";
import type { LaunchWireModel } from "@pi-deck/protocol/control";
import { confirmedLaunchConfig, launchConfigFrame, launchConfigurationNeedsReadback, type LaunchConfigReply } from "./launch-configuration";
import type { TimelineScope } from "./timeline-runtime";

const current = { provider: "fixture", id: "atlas", name: "Atlas", context_window: 4096, reasoning: true, vision: false };
const available: LaunchWireModel["available_thinking_levels"] = ["off", "medium", "high"];
const model: LaunchWireModel = { ...current, available_thinking_levels: available, thinking_level: "medium" };
const scope: TimelineScope = { deviceId: "device", endpointId: "slot", runtimeInstanceId: "runtime", sessionId: "session", leafId: null,
  channelId: "channel", selfSenderRef: "self" };
const config = { expectedModel: model, overrides: { model, thinkingLevel: "high" as const } };
const binding = { groupId: "group", stale: false };
const reply = { protocol_version: 2 as const, in_reply_to: "request", target_channel_id: "channel" };

function modelsList(overrides: Partial<LaunchConfigReply> = {}): LaunchConfigReply {
  return { ...reply, type: "models_list", models: [{ ...current, available_thinking_levels: available }], truncated: false,
    current, thinking_level: "high", available_thinking_levels: available, provider_binding: binding, ...overrides };
}

describe("launch configuration readback", () => {
  test("requires thinking-only readback even without a model or provider selection", () => {
    expect(launchConfigurationNeedsReadback({ expectedModel: model, overrides: { thinkingLevel: "high" } })).toBe(true);
    expect(launchConfigurationNeedsReadback({ expectedModel: null, overrides: {} })).toBe(false);
  });

  test("requires readback for a model-only override without selection metadata", () => {
    expect(launchConfigurationNeedsReadback({ expectedModel: model, overrides: { model } })).toBe(true);
  });

  test("confirms the selected model override even when it differs from the project default", () => {
    const override = { ...model, id: "selected" };
    const config = { expectedModel: model, overrides: { model: override } };
    const readback = modelsList({ current: { ...current, id: override.id }, truncated: true });
    expect(confirmedLaunchConfig(config, readback, "high")).toBe(readback);
    expect(confirmedLaunchConfig(config, modelsList(), "high")).toBeNull();
    expect(confirmedLaunchConfig({ expectedModel: null, overrides: { model: override } }, modelsList({ current: undefined }), "high")).toBeNull();
  });

  test("creates only a scoped readback request", () => {
    expect(launchConfigFrame(scope, "request")).toEqual({ protocol_version: 2, type: "list_models", id: "request",
      channel_id: scope.channelId, session_id: scope.sessionId, leaf_id: scope.leafId });
  });

  test("confirms model identity, requested thinking level, and selected group", () => {
    expect(confirmedLaunchConfig(config, modelsList(), "high", "group")).not.toBeNull();
    expect(confirmedLaunchConfig(config, modelsList({ current: { ...current, provider: "other" } }), "high", "group")).toBeNull();
    expect(confirmedLaunchConfig(config, modelsList({ thinking_level: "medium" }), "high", "group")).toBeNull();
    expect(confirmedLaunchConfig(config, modelsList({ provider_binding: { ...binding, groupId: "other" } }), "high", "group")).toBeNull();
    expect(confirmedLaunchConfig(config, modelsList({ provider_binding: { ...binding, stale: true } }), "high", "group")).toBeNull();
    expect(confirmedLaunchConfig(config, modelsList({ provider_binding: { ...binding, stale: true } }), "high")).toBeNull();
  });

  test("does not treat an unrelated frame as confirmation even without expected values", () => {
    expect(confirmedLaunchConfig({ expectedModel: null, overrides: {} }, { ...reply, type: "pong" }, null)).toBeNull();
  });

  test("can verify an explicit group even when no model was selected", () => {
    expect(confirmedLaunchConfig({ expectedModel: null, overrides: {} }, modelsList({ current: undefined }), null, "group")).not.toBeNull();
    expect(confirmedLaunchConfig({ expectedModel: null, overrides: {} }, modelsList({ current: undefined, provider_binding: undefined }), null, null)).not.toBeNull();
    expect(confirmedLaunchConfig({ expectedModel: null, overrides: {} }, modelsList({ current: undefined,
      provider_binding: { ...binding, groupId: "group" } }), null, null)).toBeNull();
  });
});
