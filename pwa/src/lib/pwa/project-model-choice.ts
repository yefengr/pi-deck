import { thinkingLevelSchema } from '@pi-deck/protocol/session';
import { launchWireModelSchema, type LaunchWireModel, type ProjectModelChoice, type ProviderSelection, type StartModelOptions } from '@pi-deck/protocol/control';
import type { ControlClient } from '../control/control-client';
import type { LaunchPreview } from './use-project-launch-catalog';
import type { ThinkingLevel, WireModel } from '../pi-deck/types';
import { sameLaunchModel, type LaunchOverrides } from './launch-configuration';

export type DraftPreset = {
  key: string;
  overrides: LaunchOverrides;
  // 即使只改了思考级别，也要记住当时看到的模型和线路，不能重新套用迟到的默认值。
  model?: LaunchWireModel;
  selection?: ProviderSelection;
  // 换组不能跳过手动选择；选中后也要记住旧绑定失效，直到确认保存新默认。
  unavailableDefault?: ProjectModelChoice;
};

// 与 Pi clampThinkingLevel 保持一致：先向上寻找，再取能用的最高级别。
export function switchLevel(model: LaunchWireModel, previous: ThinkingLevel | null): ThinkingLevel {
  return previewLevel(model.available_thinking_levels, previous) ?? model.thinking_level;
}

export function previewLevel(levels: readonly ThinkingLevel[] | null, previous: ThinkingLevel | null): ThinkingLevel | null {
  if (!previous || !levels?.length) return null;
  const ordered = thinkingLevelSchema.options;
  const allowed = ordered.filter(level => levels.includes(level));
  return allowed.find(level => ordered.indexOf(level) >= ordered.indexOf(previous)) ?? allowed.at(-1) ?? null;
}

export function savedPreview(choice: ProjectModelChoice, revision: string, model: WireModel | null,
  levels: readonly ThinkingLevel[] | null | undefined): LaunchPreview | undefined {
  if (!model || model.id !== choice.modelId || model.provider !== choice.provider || !levels?.includes(choice.thinkingLevel)) return;
  const { id, provider, name, reasoning, context_window, vision } = model;
  const channel = provider === 'pm' && choice.groupId && 'channel' in model
    ? launchWireModelSchema.shape.channel.safeParse(model.channel).data : undefined;
  return {
    project_default: choice, thinking_level: choice.thinkingLevel,
    default_model: { id, provider, name, reasoning, context_window, vision, channel,
      thinking_level: choice.thinkingLevel, available_thinking_levels: [...levels] },
    provider_selection: choice.groupId ? { groupId: choice.groupId, revision } : undefined,
  };
}

export function draftChoice(
  launch: LaunchPreview | null,
  preset: DraftPreset,
  group?: ProviderSelection,
) {
  const unavailableDefault = preset.unavailableDefault ?? (launch?.default_unavailable ? launch.project_default : undefined);
  const invalidDefault = preset.model ? undefined : unavailableDefault;
  const model = invalidDefault ? null : preset.model ?? launch?.default_model ?? null;
  const thinking = preset.overrides.thinkingLevel ?? (preset.model ? preset.model.thinking_level : launch?.thinking_level) ?? model?.thinking_level ?? null;
  const selection = preset.model ? preset.selection : group ?? launch?.provider_selection;
  if (invalidDefault) return { model, thinking: null, selection, start: {}, invalidDefault, unavailableDefault };
  const start: StartModelOptions = {};
  if (preset.model && thinking) {
    start.model_choice = { groupId: selection?.groupId ?? null, provider: preset.model.provider, modelId: preset.model.id, thinkingLevel: thinking };
  } else if (!group && launch?.project_default) start.expected_default = launch.project_default;
  if (selection && (group || start.model_choice || start.expected_default || model?.provider === 'pm')) start.provider_selection = selection;
  return { model, thinking, selection, start, invalidDefault, unavailableDefault };
}

export async function modelInGroup(client: ControlClient, project: string, selection: ProviderSelection, model: WireModel) {
  let cursor: string | undefined;
  do {
    const page = await client.listProjectModels(project, cursor, selection);
    const match = page.items.find((candidate) => sameLaunchModel(candidate, model));
    if (match) return match;
    cursor = page.next_cursor;
  } while (cursor);
  throw new Error('Model unavailable');
}
