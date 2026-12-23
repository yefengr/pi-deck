import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentSessionServices, ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { launchWireCommandSchema, launchWireModelSchema, MAX_LAUNCH_COMMANDS, type LaunchWireCommand, type LaunchWireModel } from '@pi-deck/protocol/control';
import { launchInspectRequestSchema, type LaunchCatalog, type LaunchInspectRequest } from '../launch-inspect-ipc.js';
import { launchSdkStorage, launchSettings, type ThinkingApi } from './launch-inspect-storage.js';
import { worktreeLoader } from './managed-worktree-loader.js';
import { launchProviderPreview } from './launch-provider-preview.js';

type Model = NonNullable<ReturnType<ModelRuntime['getModel']>>;
const BUILTIN_COMMANDS = new Set(['new', 'compact']);

function verifyProject({ cwd, dev, ino, agentDir }: LaunchInspectRequest): void {
  // fork 已切到目标目录；由子进程复核继承的目录身份，拒绝 fork 前搭进来的替换目录。
  const stats = statSync('.', { bigint: true });
  if (process.cwd() !== cwd || realpathSync.native(cwd) !== cwd || String(stats.dev) !== dev || String(stats.ino) !== ino ||
      process.env.PI_CODING_AGENT_DIR !== agentDir) throw new Error('invalid launch context');
  const current = statSync(cwd, { bigint: true });
  if (current.dev !== stats.dev || current.ino !== stats.ino) throw new Error('invalid launch context');
}

function wireModel(model: Model, settings: SettingsManager, thinking: ThinkingApi, channel?: LaunchWireModel['channel']) {
  const requested = settings.getModelThinkingLevel(model.provider, model.id) ?? settings.getDefaultThinkingLevel() ?? 'medium';
  return launchWireModelSchema.safeParse({
    id: model.id, provider: model.provider, name: model.name, reasoning: model.reasoning,
    context_window: model.contextWindow, vision: model.input.includes('image'), ...(channel ? { channel } : {}),
    available_thinking_levels: thinking.getSupportedThinkingLevels(model), thinking_level: thinking.clampThinkingLevel(model, requested),
  }).data;
}

function staticCommands({ resourceLoader, settingsManager }: AgentSessionServices): Pick<LaunchCatalog, 'commands' | 'truncated'> {
  const skills = new Set(resourceLoader.getSkills().skills.map(({ name }) => `skill:${name}`));
  const prompts = new Set(resourceLoader.getPrompts().prompts.map(({ name }) => name).filter((name) => !skills.has(name)));
  const commands: LaunchWireCommand[] = [];
  for (const [source, names] of [
    ['skill', settingsManager.getEnableSkillCommands() ? skills : []], ['prompt', prompts],
  ] as const) {
    for (const name of [...names].sort()) {
      if (BUILTIN_COMMANDS.has(name)) continue;
      const parsed = launchWireCommandSchema.safeParse({ name, source });
      if (!parsed.success) continue;
      if (commands.length >= MAX_LAUNCH_COMMANDS) return { commands, truncated: true };
      commands.push(parsed.data);
    }
  }
  return { commands, truncated: false };
}

async function inspect(request: LaunchInspectRequest): Promise<LaunchCatalog> {
  verifyProject(request);
  const { cwd, agentDir } = request;
  const sdk = await import('@earendil-works/pi-coding-agent');
  const { credentials, modelsStore, thinking } = await launchSdkStorage(sdk, agentDir);
  const settingsManager = launchSettings(sdk, cwd, agentDir);
  const modelRuntime = await sdk.ModelRuntime.create({
    credentials, modelsStore, modelsPath: join(agentDir, 'models.json'), allowModelNetwork: false, refreshOnCreate: false,
  });
  // 不挂载内建扩展，也不 bindExtensions；只读取用户扩展注册和已发现的静态资源。
  const services = await sdk.createAgentSessionServices({ cwd, agentDir, settingsManager, modelRuntime,
    resourceLoaderOptions: worktreeLoader(sdk, cwd, agentDir, settingsManager) });
  const patterns = settingsManager.getEnabledModels();
  const { previewProviders } = await import('@yefengr/pi-provider-manager/managed');
  const { models: pm, selection } = await previewProviders(agentDir, modelRuntime, request.providerSelection);
  for (const model of pm) {
    modelRuntime.registerVirtualModel({ provider:'pm', id:model.id, name:model.name, input:model.input,
      thinkingLevels:thinking.getSupportedThinkingLevels(model), contextWindow:model.contextWindow, maxTokens:model.maxTokens,
      route:()=>{throw new Error('仅供预览');} });
  }
  const scopedModels = patterns?.length ? (await sdk.resolveModelScopeWithDiagnostics(patterns, modelRuntime)).scopedModels : undefined;
  const available = (scopedModels ? scopedModels.map(({ model }) => model) : await modelRuntime.getAvailable())
    .filter(m=>m.provider!=='openai-codex'&&!m.provider.startsWith('pm-line-'));
  const provider = selection && await launchProviderPreview(agentDir, modelRuntime, selection);
  const managedIds = new Set(pm.map(({ id }) => id));
  const project = (model: Model) => wireModel(model, settingsManager, thinking,
    model.provider === 'pm' && managedIds.has(model.id) ? provider?.channels.get(model.id) : undefined);
  const models = available.flatMap((model) => {
    const projected = project(model);
    return projected ? [projected] : [];
  });
  const { session } = await sdk.createAgentSessionFromServices({
    services, sessionManager: sdk.SessionManager.inMemory(cwd), scopedModels, noTools: 'all',
  });
  try {
    const defaultModel = session.model && session.model.provider !== 'openai-codex' ? project(session.model) : models[0];
    verifyProject(request);
    return {
      ...(selection ? { provider_selection: selection } : {}),
      ...(provider?.preview ? { provider_preview: provider.preview } : {}),
      models, ...staticCommands(services),
      ...(defaultModel ? { default_model: defaultModel, thinking_level: session.thinkingLevel } : {}),
    };
  } finally { session.dispose(); }
}

export function startLaunchInspect(): void {
  if (!process.send || !process.connected || process.env.PI_OFFLINE !== '1' || process.env.JITI_FS_CACHE !== '0') process.exit(1);
  process.once('disconnect', () => process.exit(1));
  process.once('message', (raw) => {
    const request = launchInspectRequestSchema.safeParse(raw);
    if (!request.success) process.exit(1);
    void inspect(request.data).then((catalog) => {
      process.send?.(catalog, (error: Error | null) => process.exit(error ? 1 : 0));
    }).catch(() => process.exit(1));
  });
}
