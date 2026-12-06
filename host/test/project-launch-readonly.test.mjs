import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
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

function guardWorker(home, marker) {
  const entry = join(home, 'guard-worker.mjs');
  const worker = new URL('../dist/worker/main.js', import.meta.url).href;
  // 在同一个子进程内先装探针，再加载真实 Worker，连 SDK 吞掉的异常和临时锁也记下来。
  fs.writeFileSync(entry, `import childProcess from 'node:child_process';
    import fs from 'node:fs';
    import fsp from 'node:fs/promises';
    import http from 'node:http';
    import https from 'node:https';
    import net from 'node:net';
    import { syncBuiltinESMExports } from 'node:module';
    const append = fs.appendFileSync;
    function fail(key) { append(${JSON.stringify(marker)}, key + '\\n'); throw new Error('forbidden ' + key); }
    function forbid(object, key) { object[key] = () => fail(key); }
    for (const name of ['exec', 'execFile', 'execFileSync', 'execSync', 'spawn', 'spawnSync', 'fork']) forbid(childProcess, name);
    for (const name of ['writeFile', 'appendFile', 'mkdir', 'rename', 'unlink', 'rm', 'chmod', 'chown', 'truncate']) {
      forbid(fs, name); forbid(fs, name + 'Sync'); forbid(fsp, name);
    }
    forbid(fs, 'createWriteStream');
    const writeFlags = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;
    function guardOpen(target, name) {
      const original = target[name];
      target[name] = (file, flags, ...rest) => {
        if (typeof flags === 'number' ? (flags & writeFlags) !== 0 : flags != null && flags !== 'r' && flags !== 'rs') fail(name);
        return original(file, flags, ...rest);
      };
    }
    for (const name of ['open', 'openSync']) guardOpen(fs, name);
    guardOpen(fsp, 'open');
    for (const object of [http, https]) for (const name of ['request', 'get']) forbid(object, name);
    for (const name of ['createConnection', 'connect']) forbid(net, name);
    forbid(net.Socket.prototype, 'connect');
    forbid(globalThis, 'fetch');
    syncBuiltinESMExports();
    await import(${JSON.stringify(worker)});
  `);
  return entry;
}

for (const existingAuth of [true, false]) {
  test(`真实 SDK 零写盘、零外部命令，不污染父进程（${existingAuth ? '已有' : '缺失'} auth.json）`, async (t) => {
    const home = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'deck-launch-readonly-'));
    const agentDir = join(home, '.pi', 'agent');
    const cwd = join(home, 'project');
    fs.mkdirSync(join(agentDir, 'extensions'), { recursive: true });
    fs.mkdirSync(join(cwd, '.pi', 'prompts'), { recursive: true });
    fs.writeFileSync(join(cwd, '.pi', 'prompts', 'safe-prompt.md'), 'secret /absolute/path body');
    fs.writeFileSync(join(agentDir, 'extensions', 'noop.ts'), 'export default (_pi: object) => {};');
    fs.writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'launch-fixture', defaultModel: 'static',
      npmCommand: [process.execPath, '-e', 'throw Error("must-not-run")'], packages: ['npm:missing'] }));
    if (existingAuth) fs.writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
      openai: { type: 'api_key', key: '!echo do-not-run' },
      anthropic: { type: 'oauth', access: 'stale', refresh: 'must-not-refresh', expires: 0 },
    }), { mode: 0o600 });
    fs.writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: {
      'launch-fixture': { baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: '$LAUNCH_TEST_KEY',
        models: [{ id: 'static', name: 'Static', reasoning: true, contextWindow: 12345, maxTokens: 1024 }] },
      'command-fixture': { baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: '!echo do-not-run',
        models: [{ id: 'unresolved' }] },
    } }));
    if (existingAuth) fs.writeFileSync(join(agentDir, 'models-store.json'), '{}');
    const store = Store.init(join(home, 'deck'));
    const { dev, ino } = fs.statSync(cwd, { bigint: true });
    const project_id = randomUUID();
    store.update((draft) => draft.projects.push({ project_id, cwd, name: 'Fixture', dev: String(dev), ino: String(ino) }));
    const bindings = new ProjectLaunchBindings(store, new PersistentIdentities(() => undefined));
    const marker = join(home, 'forbidden-calls');
    const inspector = new ProjectLaunchInspector({ bindings, agentDir, workerEntry: guardWorker(home, marker),
      env: { HOME: home, TMPDIR: home, JITI_FS_CACHE: '1', JITI_CACHE_DIR: join(home, 'jiti'), LAUNCH_TEST_KEY: 'fixture-key' } });
    t.after(async () => { await inspector.close(); bindings.close(); store.close(); fs.rmSync(home, { recursive: true, force: true }); });
    const before = inventory(home);
    const env = { ...process.env };
    const working = process.cwd();
    const httpAgent = http.globalAgent;
    const httpsAgent = https.globalAgent;
    let responses;
    try {
      responses = await Promise.all(['inspect_project_launch', 'list_project_models', 'list_project_commands'].map((type) => inspector.execute({
        type, project_id, control_version: 1, request_id: 'readonly', channel_id: 'readonly',
      })));
    } finally {
      assert.equal(fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '', '', '子进程不应尝试任何被拦截的操作');
    }
    assert.deepEqual(inventory(home), before);
    assert.deepEqual({ ...process.env }, env);
    assert.equal(process.cwd(), working);
    assert.equal(http.globalAgent, httpAgent);
    assert.equal(https.globalAgent, httpsAgent);
    assert.equal(responses[0].result.default_model.provider, 'launch-fixture');
    assert.ok(responses[1].result.items.some((item) => item.provider === 'launch-fixture' && item.id === 'static'));
    assert.ok(!responses[1].result.items.some((item) => item.provider === 'openai'));
    assert.deepEqual(responses[2].result.commands, [{ name: 'safe-prompt', source: 'prompt' }]);
    const serialized = JSON.stringify(responses);
    for (const value of [home, 'secret /absolute/path body', 'fixture-key', 'must-not-refresh', 'do-not-run']) {
      assert.equal(serialized.includes(value), false);
    }
  });
}
