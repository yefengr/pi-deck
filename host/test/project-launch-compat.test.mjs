import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { ProjectLaunchInspector } from '../dist/daemon/project-launch-inspect.js';
import { ProjectLaunchBindings } from '../dist/daemon/project-launch-bindings.js';
import { Store } from '../dist/daemon/store.js';

const MODEL = 'vendor/model:chat (preview)';
const DISPLAY_NAME = 'GPT-6.2 Sol（Codex 订阅）';
const settings = { defaultProvider: 'pm', defaultModel: MODEL, defaultThinkingLevel: 'xhigh' };

function fixture(t) {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'deck-launch-compat-'));
  const home = join(root, 'home');
  const agentDir = join(home, '.pi', 'agent');
  const cwd = join(home, 'project');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(cwd);
  const store = Store.init(join(root, 'deck'));
  const { dev, ino } = fs.statSync(cwd, { bigint: true });
  const project_id = randomUUID();
  store.update((draft) => draft.projects.push({ project_id, name: 'Fixture', cwd, dev: String(dev), ino: String(ino) }));
  const bindings = new ProjectLaunchBindings(store, new PersistentIdentities(() => undefined));
  const inspectors = [];
  t.after(async () => {
    await Promise.all(inspectors.map((inspector) => inspector.close()));
    bindings.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const put = (path, text) => {
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, typeof text === 'string' ? text : JSON.stringify(text));
    return path;
  };
  const inspect = async (options) => {
    const inspector = new ProjectLaunchInspector({ bindings, agentDir, env: { HOME: home }, ...options });
    inspectors.push(inspector);
    const responses = await Promise.all(['inspect_project_launch', 'list_project_models', 'list_project_commands']
      .map((type) => inspector.execute({ type, control_version: 1, project_id, request_id: 'compat', channel_id: 'compat' })));
    assert.ok(responses.every((response) => response.status === 'ok'));
    const text = JSON.stringify(responses);
    for (const secret of [root, 'fixture-secret', 'private-body']) assert.equal(text.includes(secret), false);
    return responses.map(({ result }) => result);
  };
  return { root, home, agentDir, cwd, store, put, inspect };
}

function assertPm(model) {
  assert.equal(model.provider, 'pm');
  assert.equal(model.id, MODEL);
  assert.equal(model.name, DISPLAY_NAME);
  assert.equal(model.thinking_level, 'xhigh');
  assert.ok(model.available_thinking_levels.includes('xhigh'));
}

test('历史 raw 登记、0644 auth、配置链接和 SDK BOM/JSONC 均可加载', async (t) => {
  const f = fixture(t);
  const config = { providers: { pm: {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', models: [
      { id: MODEL, name: DISPLAY_NAME, reasoning: true, thinkingLevelMap: { xhigh: 'extra' } },
      { id: 'unsafe', name: '/fixture/private-model-path' },
    ],
  } } };
  f.put(join(f.agentDir, 'settings.json'), '\uFEFF' + JSON.stringify(settings));
  f.put(join(f.agentDir, 'models.json'), '\uFEFF' + JSON.stringify(config, null, 2)
    .replace('"providers": {', '// fixture comment\n"providers": {').replace(/\n}$/, ',\n}'));
  const auth = f.put(join(f.agentDir, 'auth.json.saved'), '\uFEFF' + JSON.stringify({ pm: { type: 'api_key', key: 'fixture-secret' } }));
  fs.chmodSync(auth, 0o644);
  fs.symlinkSync('auth.json.saved', join(f.agentDir, 'auth.json'));
  const alias = join(f.root, 'home-alias');
  fs.symlinkSync(f.home, alias);
  const [initial, models] = await f.inspect({ agentDir: join(alias, '.pi', 'agent'), env: { HOME: alias } });
  assertPm(initial.default_model);
  assert.equal(initial.thinking_level, 'xhigh');
  assert.deepEqual(models.items, [initial.default_model], '过滤不可上线的模型，不截短身份');
  assert.equal(f.store.state.projects[0].persistentIdentity, undefined, '冷查询不补写旧登记');
});

test('软链加载 pm 动态 provider 和技能，项目模型 scope 不强塞默认模型', async (t) => {
  const f = fixture(t);
  const source = join(f.root, 'external-resources');
  const extensions = join(source, 'extensions');
  const skills = join(source, 'skills');
  const started = join(f.root, 'session-start');
  const models = [MODEL, 'scoped'].map((id) => ({
    id, name: id === MODEL ? DISPLAY_NAME : 'Scoped', reasoning: true, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 1024,
    thinkingLevelMap: id === MODEL ? { xhigh: 'extra' } : { xhigh: null, low: null },
  }));
  f.put(join(extensions, 'models.ts'), `import { writeFileSync } from 'node:fs';
    export default (pi: any) => {
      pi.registerProvider('pm', ${JSON.stringify({ baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: '$PM_API_KEY', models })});
      pi.on('session_start', () => { writeFileSync(${JSON.stringify(started)}, 'must not happen'); });
      pi.registerCommand('extension-only', { handler: async () => {} });
    };`);
  f.put(join(skills, 'linked-skill', 'SKILL.md'), '---\nname: linked-skill\ndescription: fixture\n---\nprivate-body');
  fs.symlinkSync(extensions, join(f.agentDir, 'extensions'));
  fs.symlinkSync(skills, join(f.agentDir, 'skills'));
  for (const name of ['compact', 'new', 'name', 'reload', 'extension-only', 'visible', 'skill:linked-skill', 'mcp']) {
    f.put(join(f.cwd, '.pi', 'prompts', `${name}.md`), 'private-body');
  }
  f.put(join(f.agentDir, 'settings.json'), settings);
  const projectSettings = join(f.cwd, '.pi', 'settings.json');
  f.put(projectSettings, { enabledModels: ['pm/scoped'] });
  const options = { env: { HOME: f.home, PM_API_KEY: 'fixture-secret' } };
  const [initial, filtered, commands] = await f.inspect(options);
  assertPm(initial.default_model);
  assert.equal(initial.thinking_level, 'xhigh');
  assert.deepEqual(filtered.items.map(({ provider, id, thinking_level }) => [provider, id, thinking_level]), [['pm', 'scoped', 'high']]);
  assert.ok(!filtered.items[0].available_thinking_levels.includes('low'));
  assert.deepEqual(commands, { commands: [{ name: 'skill:linked-skill', source: 'skill', description: 'fixture' }, { name: 'visible', source: 'prompt' }], truncated: false });
  f.put(projectSettings, { enableSkillCommands: false, extensions: ['-builtin:mcp'] });
  const [, unfiltered, hidden] = await f.inspect(options);
  assert.deepEqual(unfiltered.items.map(({ id }) => id).sort(), [MODEL, 'scoped'].sort());
  assert.deepEqual(hidden.commands, [{ name: 'mcp', source: 'prompt' }, { name: 'visible', source: 'prompt' }]);
  assert.equal(fs.existsSync(started), false);
  assert.equal(fs.existsSync(join(f.agentDir, 'auth.json')), false);
});

test('不执行 npmCommand，但保留托管 npm/Git 与本地包发现语义', async (t) => {
  const f = fixture(t);
  const probe = join(f.root, 'npm-probe');
  const script = f.put(join(f.root, 'npm-probe.mjs'), `import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(probe)}, JSON.stringify(process.argv));`);
  const local = join(f.root, 'packages', 'fixture-local');
  for (const [path, id] of [
    [join(f.agentDir, 'npm', 'node_modules', '@fixture', 'managed'), 'npm'],
    [join(f.agentDir, 'git', 'github.com', 'pi-deck', 'managed-git'), 'git'],
    [local, 'local'],
  ]) {
    f.put(join(path, 'package.json'), { name: `fixture-${id}`, version: '1.2.3', pi: { prompts: ['./prompts'] } });
    f.put(join(path, 'prompts', `${id}-kept.md`), 'private-body');
    f.put(join(path, 'prompts', `${id}-disabled.md`), 'private-body');
  }
  f.put(join(f.agentDir, 'settings.json'), {
    npmCommand: [process.execPath, script],
    packages: [
      { source: 'npm:@fixture/managed@^1.0.0', prompts: ['+prompts/npm-kept.md', '-prompts/npm-disabled.md'] },
      'git:github.com/pi-deck/managed-git', local, 'npm:legacy-only', 'git:github.com/pi-deck/missing-git',
    ],
  });
  const [, models, commands] = await f.inspect();
  assert.deepEqual(models.items, []);
  assert.deepEqual(commands.commands.map(({ name }) => name), ['git-disabled', 'git-kept', 'local-disabled', 'local-kept', 'npm-kept']);
  assert.equal(fs.existsSync(probe), false);
  assert.equal(fs.existsSync(join(f.agentDir, 'git', 'github.com', 'pi-deck', 'missing-git')), false);
});
