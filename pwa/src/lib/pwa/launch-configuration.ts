import type { LaunchWireModel, StartModelOptions } from "@pi-deck/protocol/control";
import { MODEL_THINKING_LEVELS_CAPABILITY, type ClientFrame, type ServerFrame } from "@/lib/pi-deck/protocol-v2/frames";
import type { ThinkingLevel, WireModel } from "@/lib/pi-deck/types";
import type { TimelineScope } from "./timeline-runtime";

export type LaunchOverrides = { model?: LaunchWireModel; thinkingLevel?: ThinkingLevel };
export type LaunchConfiguration = { expectedModel: WireModel | null; overrides: LaunchOverrides };
export type LaunchConfigStep = "list_models";
export type LaunchConfigReply = Extract<ServerFrame, { type: "models_list" }>;

export function launchConfigurationNeedsReadback(configuration: LaunchConfiguration, selection?: StartModelOptions): boolean {
  return Boolean(configuration.overrides.model || selection?.model_choice || selection?.expected_default || selection?.provider_selection
    || configuration.overrides.thinkingLevel !== undefined || configuration.expectedModel?.provider === "pm");
}

export function sameLaunchModel(left: WireModel | null | undefined, right: WireModel | null | undefined): boolean {
  return !!left && !!right && left.id === right.id && left.provider === right.provider;
}

export function launchConfigFrame(scope: TimelineScope, id: string): ClientFrame {
  return { protocol_version: 2, type: "list_models", id, channel_id: scope.channelId, session_id: scope.sessionId,
    leaf_id: scope.leafId, model_thinking_levels: MODEL_THINKING_LEVELS_CAPABILITY };
}

export function confirmedLaunchConfig(configuration: LaunchConfiguration, frame: ServerFrame,
  expectedThinking: ThinkingLevel | null, expectedGroupId?: string | null): LaunchConfigReply | null {
  const expectedModel = configuration.overrides.model ?? configuration.expectedModel;
  if (frame.type !== "models_list" || expectedModel && !sameLaunchModel(frame.current, expectedModel)
    || expectedThinking !== null && frame.thinking_level !== expectedThinking) return null;
  if (frame.type === "models_list" && frame.provider_binding?.stale) return null;
  if (expectedGroupId !== undefined && (frame.type !== "models_list" || (frame.provider_binding?.groupId ?? null) !== expectedGroupId)) return null;
  return frame;
}
