import type { LaunchWireModel } from "@pi-deck/protocol/control";
import { MODEL_THINKING_LEVELS_CAPABILITY, type ClientFrame, type ServerFrame } from "@/lib/pi-deck/protocol-v2/frames";
import type { ThinkingLevel, WireModel } from "@/lib/pi-deck/types";
import type { TimelineScope } from "./timeline-runtime";

export type LaunchOverrides = { model?: LaunchWireModel; thinkingLevel?: ThinkingLevel };
export type LaunchConfiguration = { expectedModel: WireModel | null; overrides: LaunchOverrides };
export type LaunchConfigStep = "list_models" | "model_set" | "thinking_set";
export type LaunchConfigReply = Extract<ServerFrame, { type: "models_list" }> |
  Extract<ServerFrame, { type: "action_ok"; action: "model_set" | "thinking_set" }>;

export function sameLaunchModel(left: WireModel | null | undefined, right: WireModel | null | undefined): boolean {
  return !!left && !!right && left.id === right.id && left.provider === right.provider;
}

export function launchConfigFrame(step: LaunchConfigStep, configuration: LaunchConfiguration, scope: TimelineScope, id: string): ClientFrame | null {
  const base = { protocol_version: 2 as const, id, channel_id: scope.channelId, session_id: scope.sessionId, leaf_id: scope.leafId };
  const capability = { model_thinking_levels: MODEL_THINKING_LEVELS_CAPABILITY } as const;
  switch (step) {
    case "list_models": return configuration.expectedModel ? { ...base, ...capability, type: step } : null;
    case "model_set": {
      const model = configuration.overrides.model;
      return model ? { ...base, ...capability, type: step, provider: model.provider, model_id: model.id } : null;
    }
    case "thinking_set": {
      const level = configuration.overrides.thinkingLevel;
      return level !== undefined ? { ...base, type: step, level } : null;
    }
  }
}

export function confirmedLaunchConfig(step: LaunchConfigStep, configuration: LaunchConfiguration, frame: ServerFrame): LaunchConfigReply | null {
  if (step === "list_models") return frame.type === "models_list" && sameLaunchModel(frame.current, configuration.expectedModel) ? frame : null;
  if (frame.type !== "action_ok") return null;
  if (step === "model_set") return frame.action === "model_set" && sameLaunchModel(frame.model, configuration.overrides.model) ? frame : null;
  return frame.action === "thinking_set" && frame.thinking_level === configuration.overrides.thinkingLevel ? frame : null;
}
