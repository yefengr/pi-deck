import { ModelRuntime, SettingsManager, type CreateModelRuntimeOptions } from '@earendil-works/pi-coding-agent';
import { launchWireModelSchema, type LaunchWireModel } from '@pi-deck/protocol/control';
import type { ThinkingLevel } from '@pi-deck/protocol/session';
import { z } from 'zod';
import { DeckError } from './store.js';

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
// 锁定 SDK 1.7.0 model-resolver.js 的完整声明顺序；升级由对照夹具守卫。
const DEFAULT_MODELS = {
  'amazon-bedrock': 'us.anthropic.claude-opus-5-5',
  'ant-ling': 'Ling-3.1-flash',
  anthropic: 'claude-opus-5-5',
  openai: 'gpt-6.2-sol',
  azure: 'gpt-6.2-sol',
  'openai-codex': 'gpt-6.2-sol',
  radius: 'balanced',
  nvidia: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  deepseek: 'deepseek-v4-pro',
  google: 'gemini-4-argon',
  'google-vertex': 'gemini-4-argon',
  'github-copilot': 'gpt-6.1-sol',
  openrouter: 'moonshotai/kimi-k2.7-code',
  'vercel-ai-gateway': 'zai/glm-5.3',
  xai: 'grok-4.7',
  groq: 'openai/gpt-oss-120b',
  cerebras: 'gpt-oss-120b',
  zai: 'glm-5.3',
  'zai-coding-cn': 'glm-5.3',
  mistral: 'mistral-medium-latest',
  minimax: 'MiniMax-M3',
  'minimax-cn': 'MiniMax-M3',
  moonshotai: 'kimi-k2.7-code',
  'moonshotai-cn': 'kimi-k2.7-code',
  huggingface: 'moonshotai/Kimi-K2.7-Code',
  fireworks: 'accounts/fireworks/models/kimi-k3',
  together: 'moonshotai/Kimi-K3',
  baseten: 'zai-org/GLM-5.3',
  opencode: 'kimi-k2.7-code',
  'opencode-go': 'kimi-k3.1-pro',
  'kimi-coding': 'kimi-for-coding',
  meta: 'muse-spark-1.3',
  'cloudflare-workers-ai': '@cf/zai-org/glm-5.3',
  'cloudflare-ai-gateway': 'workers-ai/@cf/zai-org/glm-5.3',
  'qwen-token-plan': 'qwen3.8-max',
  'qwen-token-plan-cn': 'qwen3.8-max',
  'qwen-token-plan-individual': 'qwen3.8-max',
  'qwen-token-plan-individual-cn': 'qwen3.8-max',
  xiaomi: 'mimo-v2.6-pro',
  'xiaomi-token-plan-cn': 'mimo-v2.6-pro',
  'xiaomi-token-plan-ams': 'mimo-v2.6-pro',
  'xiaomi-token-plan-sgp': 'mimo-v2.6-pro',
} as const;

// 只接受可由快照证明的静态凭据；ADC、profile、容器角色和身份文件不在此表。
const API_KEY_ENV: Readonly<Record<string, readonly string[]>> = {
  'ant-ling': ['ANT_LING_API_KEY'], anthropic: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'], azure: ['AZURE_OPENAI_API_KEY'], nvidia: ['NVIDIA_API_KEY'], deepseek: ['DEEPSEEK_API_KEY'],
  google: ['GEMINI_API_KEY'], 'google-vertex': ['GOOGLE_CLOUD_API_KEY'], 'github-copilot': ['COPILOT_GITHUB_TOKEN'],
  groq: ['GROQ_API_KEY'], cerebras: ['CEREBRAS_API_KEY'], xai: ['XAI_API_KEY'], radius: ['RADIUS_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'], 'vercel-ai-gateway': ['AI_GATEWAY_API_KEY'], zai: ['ZAI_API_KEY'],
  'zai-coding-cn': ['ZAI_CODING_CN_API_KEY'], mistral: ['MISTRAL_API_KEY'], minimax: ['MINIMAX_API_KEY'],
  'minimax-cn': ['MINIMAX_CN_API_KEY'], moonshotai: ['MOONSHOT_API_KEY'], 'moonshotai-cn': ['MOONSHOT_API_KEY'],
  huggingface: ['HF_TOKEN'], fireworks: ['FIREWORKS_API_KEY'], together: ['TOGETHER_API_KEY'], baseten: ['BASETEN_API_KEY'],
  opencode: ['OPENCODE_API_KEY'], 'opencode-go': ['OPENCODE_API_KEY'], 'kimi-coding': ['KIMI_API_KEY'], meta: ['META_API_KEY'],
  'cloudflare-workers-ai': ['CLOUDFLARE_API_KEY'], 'cloudflare-ai-gateway': ['CLOUDFLARE_API_KEY'], xiaomi: ['XIAOMI_API_KEY'],
  'qwen-token-plan': ['QWEN_TOKEN_PLAN_TEAM_API_KEY', 'QWEN_TOKEN_PLAN_API_KEY'],
  'qwen-token-plan-cn': ['QWEN_TOKEN_PLAN_TEAM_CN_API_KEY', 'QWEN_TOKEN_PLAN_CN_API_KEY'],
  'qwen-token-plan-individual': ['QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY', 'QWEN_TOKEN_PLAN_API_KEY'],
  'qwen-token-plan-individual-cn': ['QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY', 'QWEN_TOKEN_PLAN_CN_API_KEY'],
  'xiaomi-token-plan-cn': ['XIAOMI_TOKEN_PLAN_CN_API_KEY'], 'xiaomi-token-plan-ams': ['XIAOMI_TOKEN_PLAN_AMS_API_KEY'],
  'xiaomi-token-plan-sgp': ['XIAOMI_TOKEN_PLAN_SGP_API_KEY'], 'amazon-bedrock': ['AWS_BEARER_TOKEN_BEDROCK'],
};
const PERSONALIZED_PROVIDERS = new Set(['openrouter', 'radius']);
const thinkingSchema = z.enum(THINKING_LEVELS);
const identity = (max: number) => z.string().min(1).refine((value) => value.length <= max).refine((value) =>
  !/[\x00-\x1f\x7f-\x9f]/.test(value) && !/(?:^|[\s"'=:(\[{])(?:[\\/]|[a-z]:[\\/])/i.test(value));
const record = z.record(z.string(), z.unknown());
const headers = z.record(z.string(), z.string());
const thinkingMap = z.partialRecord(thinkingSchema, z.string().nullable());
const costRates = { input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() };
const costSchema = z.object({ ...costRates, imageOutput: z.number().optional(),
  tiers: z.array(z.object({ inputTokensAbove: z.number(), ...costRates })).optional() });
const imageLimits = z.object({ maxPerMessage: z.number().int().positive().optional(), maxPerRequest: z.number().int().positive().optional(),
  resize: z.object({ maxWidth: z.number().int().positive().optional(), maxHeight: z.number().int().positive().optional(),
    maxBytes: z.number().int().positive().optional(), jpegQuality: z.number().int().min(1).max(100).optional() }).optional() });
const modelFields = {
  name: identity(256).optional(), reasoning: z.boolean().optional(), thinkingLevelMap: thinkingMap.optional(),
  input: z.array(z.enum(['text', 'image'])).optional(), contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().positive().optional(), cost: costSchema.partial().optional(),
  promptCache: z.object({ short: z.number().positive().optional(), long: z.number().positive().optional() }).optional(),
  inputLimits: z.object({ maxRequestBytes: z.number().int().positive().optional(), images: imageLimits.optional() }).optional(),
  samplingParams: record.optional(), samplingParamsByThinkingLevel: z.partialRecord(thinkingSchema, record).optional(),
  headers: headers.optional(), compat: record.optional(),
};
const definitionSchema = z.object({ id: identity(256), ...modelFields, cost: costSchema.optional(),
  api: z.string().min(1).optional(), baseUrl: z.string().min(1).optional() });
const providerSchema = z.object({
  name: z.string().min(1).optional(), api: z.string().min(1).optional(), baseUrl: z.string().min(1).optional(),
  apiKey: z.string().min(1).optional(), oauth: z.literal('radius').optional(), authHeader: z.boolean().optional(),
  headers: headers.optional(), compat: record.optional(), models: z.array(definitionSchema).optional(),
  modelOverrides: z.record(identity(256), z.object(modelFields)).optional(),
});
const configSchema = z.object({ $schema: z.string().optional(), providers: z.record(identity(128), providerSchema) });
const authSchema = z.record(identity(128), z.discriminatedUnion('type', [
  z.object({ type: z.literal('api_key'), key: z.string().optional(), env: headers.optional() }),
  z.object({ type: z.literal('oauth'), access: z.string(), refresh: z.string(), expires: z.number() }).passthrough(),
]));
const settingsSchema = z.object({
  defaultProvider: z.string().optional(), defaultModel: z.string().optional(), defaultThinkingLevel: thinkingSchema.optional(),
  modelThinkingLevels: z.record(z.string(), thinkingSchema).optional(), extensions: z.array(z.string()).optional(),
  packages: z.array(z.union([z.string(), record])).optional(),
}).passthrough();

type ProviderConfig = z.infer<typeof providerSchema>;
type ModelDefinition = z.infer<typeof definitionSchema>;
type CredentialStore = NonNullable<CreateModelRuntimeOptions['credentials']>;
type Credential = NonNullable<Awaited<ReturnType<CredentialStore['read']>>>;
type CatalogModel = Pick<ReturnType<ModelRuntime['getModels']>[number],
  'id' | 'provider' | 'name' | 'api' | 'baseUrl' | 'reasoning' | 'thinkingLevelMap' | 'input' | 'contextWindow'>;
type LaunchOptions = {
  globalSettings: unknown; projectSettings: unknown; auth: unknown; models: unknown;
  env: Readonly<NodeJS.ProcessEnv>; unsafeProviderRegistration?: boolean;
};

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new DeckError('runtime_error');
  return result.data;
}

function loadSettings(options: LaunchOptions): SettingsManager {
  const snapshots = {
    global: JSON.stringify(parse(settingsSchema, options.globalSettings === undefined ? {} : options.globalSettings)),
    project: JSON.stringify(parse(settingsSchema, options.projectSettings === undefined ? {} : options.projectSettings)),
  };
  const settings = SettingsManager.fromStorage({ withLock(scope, fn) {
    const next = fn(snapshots[scope]);
    if (next !== undefined && next !== snapshots[scope]) throw new DeckError('runtime_error');
  } }, { projectTrusted: true });
  if (settings.drainErrors().length) throw new DeckError('runtime_error');
  return settings;
}

/** SDK 的模板转义语义，但故意不回落到真实 process.env，也绝不执行 !command。 */
function staticConfigValue(value: string | undefined, env: Readonly<NodeJS.ProcessEnv>): string | undefined {
  if (!value || value.startsWith('!')) return undefined;
  let missing = false;
  const result = value.replace(/\$(\$|!|\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*)/g, (match, reference: string) => {
    if (reference === '$' || reference === '!') return reference;
    const name = reference.startsWith('{') ? reference.slice(1, -1) : reference;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return match;
    if (!env[name]) { missing = true; return ''; }
    return env[name]!;
  });
  return missing || !result ? undefined : result;
}

/** 第一阶段只过滤凭据，不触发 SDK 的 checkAuth、OAuth 刷新或目录刷新。 */
function filterStaticCredentials(auth: z.infer<typeof authSchema>, configs: Record<string, ProviderConfig>,
  env: Readonly<NodeJS.ProcessEnv>): { credentials: Map<string, Credential>; uncertain: boolean } {
  const credentials = new Map<string, Credential>();
  let uncertain = false;
  for (const provider of new Set([...Object.keys(API_KEY_ENV), ...Object.keys(auth), ...Object.keys(configs)])) {
    const stored = auth[provider];
    const configured = configs[provider]?.apiKey;
    if ((stored?.type === 'api_key' && stored.key?.startsWith('!')) || configured?.startsWith('!')) {
      uncertain = true;
      continue;
    }
    if (stored?.type === 'oauth') {
      if (stored.access && stored.expires > Date.now()) credentials.set(provider, structuredClone(stored));
      // 冷路径不刷新到期或缺少 access 的 OAuth token；无法确认 Worker 启动后是否仍会选中它，禁止猜测替代默认模型。
      else uncertain = true;
      continue;
    }
    const key = staticConfigValue(stored ? stored.key : configured, env);
    const keyFromEnv = !stored && configured !== undefined ? undefined
      : API_KEY_ENV[provider]?.map((name) => env[name]).find((value) => !!value);
    const resolvedKey = key ?? keyFromEnv;
    if (!resolvedKey) continue;
    const providerEnv = { ...env, ...stored?.env };
    if (provider.startsWith('cloudflare-') && (!providerEnv.CLOUDFLARE_ACCOUNT_ID ||
      (provider === 'cloudflare-ai-gateway' && !providerEnv.CLOUDFLARE_GATEWAY_ID))) continue;
    credentials.set(provider, { type: 'api_key', key: resolvedKey, ...(stored?.env ? { env: { ...stored.env } } : {}) });
  }
  return { credentials, uncertain };
}

function readOnlyCredentials(values: Map<string, Credential>): CredentialStore {
  const deny = async (): Promise<never> => { throw new DeckError('runtime_error'); };
  return {
    async read(provider) { const value = values.get(provider); return value ? structuredClone(value) : undefined; },
    async list() { return [...values].map(([providerId, value]) => ({ providerId, type: value.type })); },
    modify: deny, delete: deny,
  };
}

function customModel(provider: string, definition: ModelDefinition, config: ProviderConfig, models: CatalogModel[]): CatalogModel {
  const defaults = models.find((model) => model.id === definition.id)
    ?? models.find((model) => model.api === (definition.api ?? config.api))
    ?? models.find((model) => model.api === 'openai-completions') ?? models[0];
  const api = definition.api ?? config.api ?? defaults?.api;
  const baseUrl = definition.baseUrl ?? config.baseUrl ?? defaults?.baseUrl;
  if (!api || !baseUrl) throw new DeckError('runtime_error');
  return { id: definition.id, provider, name: definition.name ?? definition.id, api, baseUrl,
    reasoning: definition.reasoning ?? false, thinkingLevelMap: definition.thinkingLevelMap,
    input: definition.input ?? ['text'], contextWindow: definition.contextWindow ?? 128_000 };
}

/** 第二阶段按 SDK provider-composer 的顺序做纯内存 upsert，modelOverrides 最后应用。 */
function resolveLaunchModels(builtins: readonly CatalogModel[], configs: Record<string, ProviderConfig>): CatalogModel[] {
  const byProvider = new Map<string, CatalogModel[]>();
  for (const model of builtins) {
    const group = byProvider.get(model.provider) ?? [];
    group.push({ ...model });
    byProvider.set(model.provider, group);
  }
  for (const [provider, config] of Object.entries(configs)) {
    if (config.oauth && !config.baseUrl) throw new DeckError('runtime_error');
    if (!config.models?.length && !config.baseUrl && !config.headers && !config.compat &&
      !Object.keys(config.modelOverrides ?? {}).length && !config.apiKey && !config.oauth && config.authHeader === undefined) {
      throw new DeckError('runtime_error');
    }
    const models = (byProvider.get(provider) ?? []).map((model) => ({ ...model,
      baseUrl: config.oauth === 'radius' ? model.baseUrl : config.baseUrl ?? model.baseUrl }));
    for (const definition of config.models ?? []) {
      const model = customModel(provider, definition, config, models);
      const index = models.findIndex((entry) => entry.id === model.id);
      if (index < 0) models.push(model); else models[index] = model;
    }
    byProvider.set(provider, models.map((model) => {
      const override = config.modelOverrides?.[model.id];
      return { ...model,
        ...(override?.name !== undefined ? { name: override.name } : {}),
        ...(override?.reasoning !== undefined ? { reasoning: override.reasoning } : {}),
        ...(override?.input !== undefined ? { input: override.input } : {}),
        ...(override?.contextWindow !== undefined ? { contextWindow: override.contextWindow } : {}),
        ...(override?.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap, ...override.thinkingLevelMap } } : {}) };
    }));
  }
  return [...byProvider.values()].flat();
}

/** pi-ai 1.7.0 getSupportedThinkingLevels / clampThinkingLevel 的唯一适配点。 */
function thinkingFor(model: CatalogModel, settings: SettingsManager): Pick<LaunchWireModel, 'available_thinking_levels' | 'thinking_level'> {
  const available: ThinkingLevel[] = model.reasoning ? THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    return mapped !== null && ((level !== 'xhigh' && level !== 'max') || mapped !== undefined);
  }) : ['off'];
  const requested = settings.getModelThinkingLevel(model.provider, model.id) ?? settings.getDefaultThinkingLevel() ?? 'medium';
  const index = THINKING_LEVELS.indexOf(requested);
  const level = available.includes(requested) ? requested
    : THINKING_LEVELS.slice(index).find((value) => available.includes(value))
      ?? THINKING_LEVELS.slice(0, index).reverse().find((value) => available.includes(value)) ?? 'off';
  return { available_thinking_levels: available, thinking_level: level };
}

function pickDefault(models: LaunchWireModel[], settings: SettingsManager): LaunchWireModel | undefined {
  const provider = settings.getDefaultProvider();
  const id = settings.getDefaultModel();
  const explicit = provider && id ? models.find((model) => model.provider === provider && model.id === id) : undefined;
  if (explicit) return explicit;
  for (const [provider, id] of Object.entries(DEFAULT_MODELS)) {
    const model = models.find((entry) => entry.provider === provider && entry.id === id);
    if (model) return model;
  }
  return models[0];
}

export async function loadLaunchModels(options: LaunchOptions): Promise<{
  settings: SettingsManager; models: LaunchWireModel[]; default_model?: LaunchWireModel; thinking_level?: ThinkingLevel;
}> {
  const settings = loadSettings(options);
  const configs = parse(configSchema, options.models === undefined ? { providers: {} } : options.models).providers;
  const auth = parse(authSchema, options.auth === undefined ? {} : options.auth);
  const { credentials, uncertain } = filterStaticCredentials(auth, configs, options.env);
  const deny = async (): Promise<never> => { throw new DeckError('runtime_error'); };
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
    credentials: readOnlyCredentials(credentials), modelsStore: { async read() { return undefined; }, write: deny, delete: deny } });
  const catalog = resolveLaunchModels(runtime.getModels(), configs);
  const models: LaunchWireModel[] = [];
  for (const model of catalog) {
    const credential = credentials.get(model.provider);
    const provider = runtime.getProvider(model.provider);
    const config = configs[model.provider];
    if (!credential || (credential.type === 'oauth' && !provider?.auth.oauth)) continue;
    if (credential.type === 'api_key' && provider && !provider.auth.apiKey && config?.apiKey === undefined) continue;
    if (credential.type === 'oauth' && model.provider === 'github-copilot') {
      const ids = credential.availableModelIds;
      if (Array.isArray(ids) && ids.every((id) => typeof id === 'string') && !ids.includes(model.id)) continue;
    }
    if (config?.oauth || Object.values(config?.headers ?? {}).some((value) => !staticConfigValue(value, options.env))) continue;
    const rawHeaders = { ...config?.modelOverrides?.[model.id]?.headers, ...config?.models?.find((entry) => entry.id === model.id)?.headers };
    if (Object.values(rawHeaders).some((value) => !staticConfigValue(value, options.env))) continue;
    const parsed = launchWireModelSchema.safeParse({ id: model.id, provider: model.provider, name: model.name,
      reasoning: model.reasoning, context_window: model.contextWindow, vision: model.input.includes('image'), ...thinkingFor(model, settings) });
    if (parsed.success) models.push(parsed.data);
  }
  const defaultProvider = settings.getDefaultProvider();
  const unknownDefault = defaultProvider !== undefined && !runtime.getProvider(defaultProvider) && !configs[defaultProvider];
  const personalized = [...credentials.keys()].some((provider) => PERSONALIZED_PROVIDERS.has(provider) || configs[provider]?.oauth);
  if (options.unsafeProviderRegistration || uncertain || unknownDefault || personalized || settings.getExtensionPaths().length || settings.getPackages().length) {
    return { settings, models };
  }
  const default_model = pickDefault(models, settings);
  return { settings, models, ...(default_model ? { default_model, thinking_level: default_model.thinking_level } : {}) };
}
