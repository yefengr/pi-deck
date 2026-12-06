import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test, { after } from 'node:test';

const home = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'deck-launch-models-'));
const agentDir = join(home, 'agent');
const cwd = join(home, 'project');
fs.mkdirSync(agentDir);
fs.mkdirSync(cwd);
const originalEnv = { ...process.env };
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.OPENAI_API_KEY = 'ambient-key-must-not-be-used';
after(() => { process.env = originalEnv; fs.rmSync(home, { recursive: true, force: true }); });

const { loadLaunchModels } = await import('../dist/daemon/project-launch-models.js');
const sdk = await import('@earendil-works/pi-coding-agent');
const sdkEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
const sdkSource = (name) => fs.readFileSync(join(dirname(sdkEntry), 'core', name), 'utf8');
const aiSource = fs.readFileSync(join(dirname(sdkEntry), '../../pi-ai/dist/models.js'), 'utf8');
const sdkDefaults = runInNewContext(`(${sdkSource('model-resolver.js').match(/export const defaultModelPerProvider = (\{[\s\S]*?\});/)[1]})`);
const thinkingSource = aiSource.slice(aiSource.indexOf('const EXTENDED_THINKING_LEVELS'), aiSource.indexOf('/**\n * Check if two models'));
const sdkThinking = runInNewContext(`${thinkingSource.replaceAll('export function', 'function')}\n({ getSupportedThinkingLevels, clampThinkingLevel })`);
const emptyOptions = { globalSettings: undefined, projectSettings: undefined, auth: undefined, models: undefined, env: { HOME: home } };
const load = (options = {}) => loadLaunchModels({ ...emptyOptions, ...options });
const apiKey = (key = 'fixture-secret') => ({ type: 'api_key', key });
const oauth = (extra = {}) => ({ type: 'oauth', access: 'fixture-access', refresh: 'fixture-refresh', expires: Date.now() + 60_000, ...extra });
const custom = (models, config = {}) => ({ providers: { fixture: {
  api: 'openai-completions', baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-key', models, ...config,
} } });
const deny = async () => { throw new Error('unexpected SDK storage write'); };
const runtime = await sdk.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
  credentials: { async read() {}, async list() { return []; }, modify: deny, delete: deny },
  modelsStore: { async read() {}, write: deny, delete: deny } });
const builtinModels = [...runtime.getModels()];
const only = (result, provider = 'fixture') => result.models.filter((model) => model.provider === provider);

function resources() {
  const extensions = { extensions: [], errors: [], runtime: sdk.createExtensionRuntime() };
  return {
    getExtensions: () => extensions, getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }), getSystemPrompt: () => '', getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {},
  };
}

async function workerInitial(models, settings = {}, scopedModels = []) {
  const modelRuntime = {
    getModels: () => models, getAvailableSnapshot: () => models,
    getModel: (provider, id) => models.find((model) => model.provider === provider && model.id === id),
    hasConfiguredAuth: (provider) => models.some((model) => model.provider === provider),
  };
  const result = await sdk.createAgentSession({ cwd, agentDir, sessionManager: sdk.SessionManager.inMemory(cwd),
    settingsManager: sdk.SettingsManager.inMemory(settings), modelRuntime, resourceLoader: resources(), noTools: 'all', scopedModels });
  const initial = { model: result.session.model, thinking: result.session.thinkingLevel };
  result.session.dispose();
  return initial;
}

function rawFixture(wire, map) {
  return { id: wire.id, provider: wire.provider, name: wire.name, api: 'openai-completions', baseUrl: 'https://fixture.invalid',
    reasoning: wire.reasoning, input: wire.vision ? ['text', 'image'] : ['text'], contextWindow: wire.context_window,
    maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...(map ? { thinkingLevelMap: map } : {}) };
}

test('SDK 1.7 完整默认表声明顺序与 Host 副本相同', () => {
  const source = fs.readFileSync(new URL('../src/daemon/project-launch-models.ts', import.meta.url), 'utf8');
  const local = runInNewContext(`(${source.match(/const DEFAULT_MODELS = (\{[\s\S]*?\}) as const;/)[1]})`);
  assert.deepEqual(Object.entries(local), Object.entries(sdkDefaults));
  assert.equal(sdk.VERSION, '1.7.0');
  assert.equal(Object.keys(local).length, 42);
});

test('静态 API_KEY_ENV 逐项对照锁定 pi-ai 环境表和特殊 provider 规则', () => {
  const localSource = fs.readFileSync(new URL('../src/daemon/project-launch-models.ts', import.meta.url), 'utf8');
  const local = runInNewContext(`(${localSource.match(/const API_KEY_ENV: Readonly<Record<string, readonly string\[\]>> = (\{[\s\S]*?\});/)[1]})`);
  const envSource = fs.readFileSync(join(dirname(sdkEntry), '../../pi-ai/dist/env-api-keys.js'), 'utf8');
  const constants = envSource.match(/export const ANTHROPIC_[A-Z_]+ = "[^"]+";/g).join('\n').replaceAll('export ', '');
  const envFunction = envSource.match(/function getApiKeyEnvVars\(provider\) \{[\s\S]*?\n\}/)[0];
  const getEnvVars = runInNewContext(`${constants}\n${envFunction}\ngetApiKeyEnvVars`);
  for (const provider of new Set(builtinModels.map((model) => model.provider))) {
    if (provider === 'amazon-bedrock' || provider === 'openai-codex') continue;
    assert.deepEqual([...local[provider]], [...getEnvVars(provider)], provider);
  }
  assert.deepEqual([...local['amazon-bedrock']], ['AWS_BEARER_TOKEN_BEDROCK']);
  const special = fs.readFileSync(join(dirname(sdkEntry), '../../pi-ai/dist/providers/amazon-bedrock.js'), 'utf8');
  assert.ok(special.includes('if (await env("AWS_BEARER_TOKEN_BEDROCK"))'));
  assert.equal(local['openai-codex'], undefined);
});

test('没有快照凭据时目录为空，真实 process.env 和用户目录不参与', async () => {
  const result = await load();
  assert.deepEqual(result.models, []);
  assert.equal(result.default_model, undefined);
  assert.equal(result.thinking_level, undefined);
  assert.deepEqual(fs.readdirSync(agentDir), []);
});

test('模板只从 env 快照插值，对齐 SDK 的花括号、转义和缺失变量语义', async () => {
  for (const key of ['$TOKEN', '${TOKEN}', 'prefix-${TOKEN}-$TOKEN', '$$literal', '$!literal', '${INVALID-NAME}', '$']) {
    const result = await load({ models: custom([{ id: 'safe' }], { apiKey: key }), env: { TOKEN: 'snapshot-key' } });
    assert.equal(only(result).length, 1, key);
  }
  for (const key of ['$TOKEN', '${TOKEN}', 'prefix-$TOKEN']) {
    const result = await load({ models: custom([{ id: 'safe' }], { apiKey: key }), env: {} });
    assert.deepEqual(only(result), [], key);
  }
  const fromAuth = await load({ auth: { openai: apiKey('${TOKEN}') }, env: { TOKEN: 'snapshot-key' } });
  assert.ok(only(fromAuth, 'openai').length > 0);
  assert.deepEqual((await load({ auth: { openai: apiKey('$OPENAI_API_KEY') } })).models, []);
  const fromEnv = await load({ env: { OPENAI_API_KEY: 'snapshot-key' } });
  assert.equal(fromEnv.default_model.id, 'gpt-6.2-sol');
  assert.equal(JSON.stringify(fromEnv.models).includes('snapshot-key'), false);
});

test('命令型 auth/models 凭据绝不执行，且不猜测默认 fallback', async () => {
  const originals = new Map();
  for (const name of ['execSync', 'spawnSync', 'exec', 'spawn']) {
    originals.set(name, childProcess[name]);
    childProcess[name] = () => { throw new Error('command must not run'); };
  }
  syncBuiltinESMExports();
  try {
    for (const options of [
      { auth: { openai: apiKey('!touch forbidden') } },
      { models: custom([{ id: 'safe' }], { apiKey: '!touch forbidden' }) },
    ]) {
      const result = await load({ ...options, env: { ANTHROPIC_API_KEY: 'valid-other-provider' } });
      assert.ok(only(result, 'anthropic').length > 0);
      assert.deepEqual(only(result, 'openai'), []);
      assert.deepEqual(only(result), []);
      assert.equal(result.default_model, undefined);
      assert.equal(result.thinking_level, undefined);
    }
  } finally {
    for (const [name, fn] of originals) childProcess[name] = fn;
    syncBuiltinESMExports();
  }
  assert.equal(fs.existsSync(join(cwd, 'forbidden')), false);
});

test('OAuth 仅接受已有未过期 token，不刷新，不把普通 provider 的 OAuth 当凭据', async () => {
  const valid = await load({ auth: { 'openai-codex': oauth() } });
  assert.ok(only(valid, 'openai-codex').length > 0);
  assert.equal(valid.default_model.provider, 'openai-codex');
  const expired = await load({ auth: { 'openai-codex': oauth({ expires: Date.now() - 1 }) } });
  assert.deepEqual(expired.models, []);
  const wrongType = await load({ auth: { deepseek: oauth() } });
  assert.deepEqual(wrongType.models, []);
  assert.deepEqual((await load({ auth: { 'openai-codex': apiKey() } })).models, []);
  const restricted = await load({ auth: { 'github-copilot': oauth({ availableModelIds: ['gpt-6.1-sol'] }) } });
  assert.deepEqual(only(restricted, 'github-copilot').map((model) => model.id), ['gpt-6.1-sol']);
});

test('自定义模型使用 SDK 默认字段、upsert，modelOverrides 在自定义定义之后应用', async () => {
  const result = await load({ models: custom([
    { id: 'plain' },
    { id: 'reasoner', name: 'Custom', reasoning: true, input: ['text', 'image'], contextWindow: 64_000,
      thinkingLevelMap: { off: null, xhigh: 'extra' } },
  ], { modelOverrides: { reasoner: { name: 'Final', contextWindow: 96_000, thinkingLevelMap: { minimal: null, max: 'highest' } } } }) });
  assert.deepEqual(only(result)[0], { id: 'plain', name: 'plain', provider: 'fixture', reasoning: false,
    context_window: 128000, vision: false, available_thinking_levels: ['off'], thinking_level: 'off' });
  assert.deepEqual(only(result)[1], { id: 'reasoner', name: 'Final', provider: 'fixture', reasoning: true,
    context_window: 96000, vision: true, available_thinking_levels: ['low', 'medium', 'high', 'xhigh', 'max'], thinking_level: 'medium' });
  const builtin = await load({ auth: { openai: apiKey() }, models: { providers: { openai: {
    api: 'openai-responses', baseUrl: 'https://fixture.invalid/v1', models: [{ id: 'gpt-6.2-sol', reasoning: false }],
    modelOverrides: { 'gpt-6.2-sol': { name: 'Override', reasoning: true, thinkingLevelMap: { off: null, xhigh: 'extra' } } },
  } } } });
  const replaced = only(builtin, 'openai').filter((model) => model.id === 'gpt-6.2-sol');
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].name, 'Override');
  assert.equal(replaced[0].context_window, 128000);
  assert.ok(!replaced[0].available_thinking_levels.includes('off'));
  assert.ok(replaced[0].available_thinking_levels.includes('xhigh'));
  const inferred = await load({ auth: { openai: apiKey() }, models: { providers: { openai: { models: [{ id: 'new-model' }] } } } });
  assert.equal(only(inferred, 'openai').find((model) => model.id === 'new-model').context_window, 128000);
});

test('SDK 公开 createAgentSession 对照：声明优先级、显式默认、首项和 enabledModels 不影响初始模型', async () => {
  for (const [providers, settings, expected] of [
    [['openai', 'anthropic'], {}, ['anthropic', 'claude-opus-5-5']],
    [['nvidia', 'openai'], {}, ['openai', 'gpt-6.2-sol']],
    [['openai', 'anthropic'], { defaultProvider: 'openai', defaultModel: 'gpt-6.2-sol' }, ['openai', 'gpt-6.2-sol']],
    [['openai'], { defaultProvider: 'anthropic', defaultModel: 'claude-opus-5-5' }, ['openai', 'gpt-6.2-sol']],
    [['openai', 'anthropic'], { enabledModels: ['openai/gpt-6.2-sol'] }, ['anthropic', 'claude-opus-5-5']],
  ]) {
    const auth = Object.fromEntries(providers.map((provider) => [provider, apiKey()]));
    const result = await load({ auth, globalSettings: settings });
    const models = builtinModels.filter((model) => providers.includes(model.provider));
    const sdkResult = await workerInitial(models, settings, [{ model: models.find((model) => model.provider === 'openai') }]);
    assert.deepEqual([result.default_model.provider, result.default_model.id], expected);
    assert.deepEqual([sdkResult.model.provider, sdkResult.model.id], expected);
    assert.equal(result.thinking_level, sdkResult.thinking);
  }
  const result = await load({ models: custom([{ id: 'first' }, { id: 'second' }]) });
  const sdkResult = await workerInitial(result.models.map((model) => rawFixture(model)));
  assert.equal(result.default_model.id, 'first');
  assert.equal(sdkResult.model.id, 'first');
});

test('逐模型档位与锁定 pi-ai 真正公式及 SDK 新会话基准一致', async () => {
  const maps = [undefined, { off: null }, { minimal: null, low: null, medium: null, high: null, xhigh: 'extra' },
    { off: null, minimal: null, medium: null, xhigh: 'extra', max: 'highest' }, { xhigh: null, max: null }];
  for (const reasoning of [false, true]) for (const map of maps) for (const requested of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const settings = { defaultThinkingLevel: 'low', modelThinkingLevels: { 'fixture/model': requested } };
    const result = await load({ globalSettings: settings, models: custom([{ id: 'model', reasoning, thinkingLevelMap: map }]) });
    const model = result.models[0];
    const raw = rawFixture(model, map);
    assert.deepEqual(model.available_thinking_levels, [...sdkThinking.getSupportedThinkingLevels(raw)]);
    assert.equal(model.thinking_level, sdkThinking.clampThinkingLevel(raw, requested));
    const actual = await workerInitial([raw], settings);
    assert.equal(model.thinking_level, actual.thinking);
  }
  const result = await load({ globalSettings: { defaultThinkingLevel: 'high' }, projectSettings: { defaultThinkingLevel: 'off',
    modelThinkingLevels: { 'fixture/reasoner': 'max' } }, models: custom([{ id: 'reasoner', reasoning: true,
    thinkingLevelMap: { off: null, max: 'highest' } }, { id: 'plain' }]) });
  assert.equal(result.settings.getDefaultThinkingLevel(), 'off');
  assert.equal(only(result)[0].thinking_level, 'max');
  assert.equal(only(result)[1].thinking_level, 'off');
});

test('动态 provider、扩展和包只返回可确认目录，默认模型与基准一起省略', async () => {
  for (const options of [
    { unsafeProviderRegistration: true },
    { globalSettings: { defaultProvider: 'extension-provider', defaultModel: 'model' } },
    { globalSettings: { extensions: ['./extension.ts'] } },
    { projectSettings: { packages: ['npm:fixture'] } },
    { auth: { openrouter: apiKey() } },
    { auth: { radius: oauth() } },
    { auth: { 'openai-codex': oauth({ expires: Date.now() - 1 }) } },
    {
      auth: { 'openai-codex': oauth({ expires: Date.now() - 1 }) },
      globalSettings: { defaultProvider: 'openai-codex', defaultModel: 'gpt-5.4' },
    },
  ]) {
    const result = await load({ ...options, env: { OPENAI_API_KEY: 'snapshot-key' } });
    assert.ok(only(result, 'openai').length > 0);
    assert.equal(result.default_model, undefined);
    assert.equal(result.thinking_level, undefined);
  }
});

test('Cloudflare 还需要静态 account/gateway，ADC/profile 文件不作为认证证据', async () => {
  assert.deepEqual((await load({ env: { CLOUDFLARE_API_KEY: 'key' } })).models, []);
  const result = await load({ env: { CLOUDFLARE_API_KEY: 'key', CLOUDFLARE_ACCOUNT_ID: 'account' } });
  assert.ok(only(result, 'cloudflare-workers-ai').length > 0);
  assert.deepEqual(only(result, 'cloudflare-ai-gateway'), []);
  const gateway = await load({ env: { CLOUDFLARE_API_KEY: 'key', CLOUDFLARE_ACCOUNT_ID: 'account', CLOUDFLARE_GATEWAY_ID: 'gateway' } });
  assert.ok(only(gateway, 'cloudflare-ai-gateway').length > 0);
  assert.deepEqual((await load({ env: { AWS_PROFILE: 'default', GOOGLE_APPLICATION_CREDENTIALS: '/not-read',
    GOOGLE_CLOUD_PROJECT: 'project', GOOGLE_CLOUD_LOCATION: 'location' } })).models, []);
});

test('非法 JSON 形状、模型身份、上下文和 thinking map 拒绝且不泄露输入', async () => {
  for (const options of [
    { globalSettings: [] }, { projectSettings: null }, { auth: { openai: { type: 'unknown' } } },
    { models: { providers: [] } }, { models: custom([{ id: 'x'.repeat(257) }]) },
    { models: custom([{ id: '/Users/private/model' }]) }, { models: custom([{ id: 'safe', name: 'C:\\private\\model' }]) },
    { models: custom([{ id: 'safe\nmodel' }]) }, { models: custom([{ id: 'safe', contextWindow: -1 }]) },
    { models: custom([{ id: 'safe', reasoning: 'true' }]) }, { models: custom([{ id: 'safe', thinkingLevelMap: { max: 9 } }]) },
    { models: custom([{ id: 'safe', cost: { input: 'bad' } }]) },
    { models: custom([{ id: 'safe', inputLimits: { images: { maxPerRequest: 0 } } }]) },
    { models: custom([{ id: 'safe', samplingParamsByThinkingLevel: { max: 'bad' } }]) },
    { models: { providers: { fixture: { models: [{ id: 'safe' }] } } } },
    { models: { providers: { fixture: { api: 'openai-completions', models: [{ id: 'safe' }] } } } },
    { models: { providers: { fixture: { baseUrl: 'https://fixture.invalid', models: [{ id: 'safe' }] } } } },
    { models: custom([{ id: '😀'.repeat(129) }]) },
    { auth: null }, { models: null },
  ]) {
    await assert.rejects(load(options), (error) => error.code === 'runtime_error' && !error.message.includes('private'));
  }
  const boundary = '😀'.repeat(128);
  const result = await load({ models: custom([{ id: boundary, name: boundary }]) });
  assert.equal(result.models[0].id, boundary);
  assert.equal(result.models[0].name, boundary);
});

test('SDK 刷新、注册、可用性检查和所有写后端都不进入冷路径，输入及进程上下文保持不变', async () => {
  const methods = ['refresh', 'registerProvider', 'registerNativeProvider', 'getAvailable', 'getAvailableSnapshot', 'checkAuth'];
  const originals = new Map(methods.map((method) => [method, sdk.ModelRuntime.prototype[method]]));
  for (const method of methods) sdk.ModelRuntime.prototype[method] = () => { throw new Error(`forbidden ${method}`); };
  const originalCreate = sdk.ModelRuntime.create;
  const originalFetch = globalThis.fetch;
  let backends;
  sdk.ModelRuntime.create = async (options) => { backends = options; return originalCreate(options); };
  globalThis.fetch = () => { throw new Error('network must not run'); };
  const options = { ...emptyOptions, models: custom([{ id: 'safe', reasoning: true }]), globalSettings: { defaultThinkingLevel: 'high' },
    auth: { openai: apiKey('!forbidden'), 'openai-codex': oauth({ expires: Date.now() - 1 }) } };
  const before = structuredClone(options);
  const env = { ...process.env };
  const workingDirectory = process.cwd();
  try {
    const result = await loadLaunchModels(options);
    assert.equal(result.models.find((model) => model.provider === 'fixture').id, 'safe');
    assert.equal(backends.modelsPath, null);
    assert.equal(backends.refreshOnCreate, false);
    assert.equal(backends.allowModelNetwork, false);
    assert.equal(await backends.modelsStore.read('fixture'), undefined);
    assert.equal(await backends.credentials.read('openai'), undefined);
    assert.equal(await backends.credentials.read('openai-codex'), undefined);
    assert.equal((await backends.credentials.read('fixture')).key, 'fixture-key');
    assert.deepEqual(await backends.credentials.list(), [{ providerId: 'fixture', type: 'api_key' }]);
    for (const operation of [() => backends.modelsStore.write('fixture', {}), () => backends.modelsStore.delete('fixture'),
      () => backends.credentials.modify('fixture', async () => { throw new Error('callback must not run'); }),
      () => backends.credentials.delete('fixture')]) await assert.rejects(operation(), { code: 'runtime_error' });
    result.settings.setDefaultModel('attempted-write');
    await result.settings.flush();
    assert.equal(result.settings.drainErrors().length, 1);
    await result.settings.reload();
    assert.equal(result.settings.getDefaultModel(), undefined);
    assert.deepEqual(options, before);
    assert.deepEqual({ ...process.env }, env);
    assert.equal(process.cwd(), workingDirectory);
    assert.deepEqual(fs.readdirSync(agentDir), []);
  } finally {
    for (const [method, original] of originals) sdk.ModelRuntime.prototype[method] = original;
    sdk.ModelRuntime.create = originalCreate;
    globalThis.fetch = originalFetch;
  }
});
