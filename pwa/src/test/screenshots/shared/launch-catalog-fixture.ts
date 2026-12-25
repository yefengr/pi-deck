import type { ControlRequest, ControlResponse, LaunchWireCommand, LaunchWireModel, ProjectModelChoice } from "@pi-deck/protocol/control";

export const DEMO_LAUNCH_MODEL: LaunchWireModel = {
  provider: "demo", id: "atlas-pro", name: "Atlas Pro", reasoning: true, context_window: 200_000, vision: true,
  available_thinking_levels: ["off", "low", "medium", "high"], thinking_level: "medium",
};
export const DEMO_LAUNCH_ALTERNATIVE: LaunchWireModel = {
  provider: "local", id: "cedar-code", name: "Cedar Code", reasoning: false, context_window: 64_000, vision: false,
  available_thinking_levels: ["off"], thinking_level: "off",
};
export const DEMO_LAUNCH_SKILL = "skill:review";
export const DEMO_LAUNCH_PROMPT = "review-notes";
const commands: LaunchWireCommand[] = [
  { name: DEMO_LAUNCH_SKILL, source: "skill", description: "审查当前代码变更，检查测试覆盖情况。" },
  { name: DEMO_LAUNCH_PROMPT, source: "prompt", description: "整理审查结果" },
];

/** 只模拟配对电脑已列出的项目，不创建槽位或接入 Session。 */
export function replyWithLaunchCatalog(request: ControlRequest, projectIds: readonly string[], projectDefault?: ProjectModelChoice): ControlResponse | undefined {
  if (request.type !== "inspect_project_launch" && request.type !== "list_project_models" && request.type !== "list_project_commands") return;
  const header = { control_version: 1 as const, in_reply_to: request.request_id, target_channel_id: request.channel_id };
  if (!projectIds.includes(request.project_id)) {
    return { ...header, type: `${request.type}_result`, status: "error", error: { code: "project_unavailable" } };
  }
  const ok = { ...header, status: "ok" as const };
  switch (request.type) {
    case "inspect_project_launch": {
      const model = projectDefault ? [DEMO_LAUNCH_MODEL, DEMO_LAUNCH_ALTERNATIVE]
        .find(item => item.provider === projectDefault.provider && item.id === projectDefault.modelId) : DEMO_LAUNCH_MODEL;
      return { ...ok, type: "inspect_project_launch_result", result: {
        ...(projectDefault && { project_default: projectDefault }),
        ...(model ? { default_model: model, thinking_level: projectDefault?.thinkingLevel ?? model.thinking_level } : { default_unavailable: true }),
        has_commands: true,
      } };
    }
    case "list_project_models":
      return request.cursor
        ? { ...header, type: "list_project_models_result", status: "error", error: { code: "invalid_cursor" } }
        : { ...ok, type: "list_project_models_result", result: { items: [DEMO_LAUNCH_MODEL, DEMO_LAUNCH_ALTERNATIVE] } };
    case "list_project_commands":
      return { ...ok, type: "list_project_commands_result", result: { commands, truncated: false } };
  }
}
