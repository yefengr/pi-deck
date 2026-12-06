import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProjectLaunchBindings } from '../dist/daemon/project-launch-bindings.js';
import { ProjectLaunchInspector } from '../dist/daemon/project-launch-inspect.js';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { Store } from '../dist/daemon/store.js';

function inventory(path) {
  const stat = fs.lstatSync(path, { bigint: true });
  const record = [path, String(stat.mode), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)];
  if (stat.isFile()) record.push(fs.readFileSync(path).toString('base64'));
  return stat.isDirectory() ? [record, ...fs.readdirSync(path).sort().flatMap((name) => inventory(join(path, name)))] : [record];
}

function forbidSideEffects() {
  const restore = [];
  const calls = [];
  const replace = (object, key, value) => {
    const previous = object[key];
    object[key] = value;
    restore.push(() => { object[key] = previous; });
  };
  const forbid = (object, key) => replace(object, key, () => { calls.push(key); throw new Error(`forbidden ${key}`); });
  for (const name of ['exec', 'execFile', 'execFileSync', 'execSync', 'spawn', 'spawnSync', 'fork']) forbid(childProcess, name);
  for (const name of ['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'mkdir', 'mkdirSync', 'rename', 'renameSync',
    'unlink', 'unlinkSync', 'rm', 'rmSync', 'chmod', 'chmodSync', 'chown', 'chownSync', 'truncate', 'truncateSync', 'createWriteStream']) forbid(fs, name);
  for (const name of ['writeFile', 'appendFile', 'mkdir', 'rename', 'unlink', 'rm', 'chmod', 'chown', 'truncate']) forbid(fsp, name);
  const writeFlags = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;
  for (const name of ['open', 'openSync']) {
    const previous = fs[name];
    replace(fs, name, (...args) => {
      const flags = args[1];
      if (typeof flags !== 'number' || (flags & writeFlags)) { calls.push(name); throw new Error('write open'); }
      return previous(...args);
    });
  }
  for (const object of [http, https]) for (const name of ['request', 'get']) forbid(object, name);
  for (const name of ['createConnection', 'connect']) forbid(net, name);
  forbid(net.Socket.prototype, 'connect');
  forbid(globalThis, 'fetch');
  forbid(process, 'chdir');
  syncBuiltinESMExports();
  return { calls, restore: () => { for (const undo of restore.reverse()) undo(); syncBuiltinESMExports(); } };
}

test('真实冷查询零写盘、零子进程、零联网，不污染环境/cwd/全局代理', async (t) => {
  const home = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'deck-launch-readonly-'));
  const agentDir = join(home, '.pi', 'agent');
  const cwd = join(home, 'project');
  fs.mkdirSync(join(agentDir, 'skills', 'safe-skill'), { recursive: true });
  fs.mkdirSync(join(cwd, '.pi', 'prompts'), { recursive: true });
  fs.writeFileSync(join(agentDir, 'skills', 'safe-skill', 'SKILL.md'), '---\nname: safe-skill\ndescription: fixture\n---\nprivate body');
  fs.writeFileSync(join(cwd, '.pi', 'prompts', 'safe-prompt.md'), 'secret /absolute/path body');
  fs.writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'launch-fixture', defaultModel: 'static',
    extensions: [], packages: [] }));
  fs.writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    openai: { type: 'api_key', key: '!echo do-not-run' },
    anthropic: { type: 'oauth', access: 'stale', refresh: 'must-not-refresh', expires: 0 },
  }), { mode: 0o600 });
  fs.writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: {
    'launch-fixture': { baseUrl: 'https://network-must-not-run.invalid/v1', api: 'openai-completions', apiKey: '$LAUNCH_TEST_KEY',
      models: [{ id: 'static', name: 'Static', reasoning: true, contextWindow: 12345, maxTokens: 1024 }] },
    'command-fixture': { baseUrl: 'https://command-must-not-run.invalid/v1', api: 'openai-completions', apiKey: '!echo no',
      models: [{ id: 'hidden' }] },
  } }));
  const store = Store.init(join(home, 'deck'));
  const { dev, ino } = fs.statSync(cwd, { bigint: true });
  const project_id = randomUUID();
  store.update((draft) => draft.projects.push({ project_id, cwd, name: 'Fixture', dev: String(dev), ino: String(ino) }));
  const bindings = new ProjectLaunchBindings(store, new PersistentIdentities(() => undefined));
  t.after(() => { bindings.close(); store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const inspector = new ProjectLaunchInspector({ bindings, agentDir, env: { HOME: home, LAUNCH_TEST_KEY: 'fixture-key' } });
  const before = inventory(home);
  const env = { ...process.env };
  const working = process.cwd();
  const httpAgent = http.globalAgent;
  const httpsAgent = https.globalAgent;
  const guard = forbidSideEffects();
  let responses;
  try {
    responses = await Promise.all(['inspect_project_launch', 'list_project_models', 'list_project_commands'].map((type) => inspector.execute({
      type, project_id, control_version: 1, request_id: 'readonly', channel_id: 'readonly',
    })));
    assert.deepEqual(guard.calls, []);
    assert.deepEqual({ ...process.env }, env);
    assert.equal(process.cwd(), working);
    assert.equal(http.globalAgent, httpAgent);
    assert.equal(https.globalAgent, httpsAgent);
  } finally { guard.restore(); }
  assert.deepEqual(inventory(home), before);
  assert.ok(responses[1].result.items.some((item) => item.provider === 'launch-fixture' && item.id === 'static'));
  assert.ok(!responses[1].result.items.some((item) => item.provider === 'command-fixture' || item.provider === 'openai'));
  assert.deepEqual(responses[2].result.commands, [{ name: 'skill:safe-skill', source: 'skill' }, { name: 'safe-prompt', source: 'prompt' }]);
  const serialized = JSON.stringify(responses);
  for (const privateValue of [home, 'private body', 'secret /absolute/path body', 'fixture-key', 'must-not-refresh', 'do-not-run']) {
    assert.ok(!serialized.includes(privateValue), privateValue);
  }
});
