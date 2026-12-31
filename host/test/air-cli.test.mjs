import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPrivateKey, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyIdentityRecord } from '../dist/daemon/store-identity.js';

const cli = fileURLToPath(new URL('../dist/cli/main.js', import.meta.url));
const json = path => JSON.parse(readFileSync(path, 'utf8'));

function isolated(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'air-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'project');
  const old = join(home, '.pi', 'agent');
  const legacy = join(home, '.pi-deck');
  const root = join(home, '.pi-air');
  const agent = join(root, 'agent');
  const host = join(root, 'host');
  for (const path of [cwd, old, legacy, join(cwd, '.pi'), join(cwd, 'pkg')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(cwd, 'pkg', 'package.json'), JSON.stringify({ name: 'air-local', version: '1.0.0', pi: { skills: ['skills'] } }));
  const oldConfig = JSON.stringify({ packages: ['npm:old-user-package'] });
  const projectConfig = JSON.stringify({ packages: ['npm:old-project-package'] });
  writeFileSync(join(old, 'settings.json'), oldConfig);
  writeFileSync(join(legacy, 'state.json'), 'old-host');
  writeFileSync(join(cwd, '.pi', 'settings.json'), projectConfig);
  const env = { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, PI_OFFLINE: '1', PI_DECK_HOME: legacy,
    PI_PACKAGE_DIR: join(home, 'unknown-sdk'), PI_CODING_AGENT_DIR: old, PI_CODING_AGENT_SESSION_DIR: join(old, 'sessions'),
    PI_SELF_UPDATE_COMMAND: 'false', PI_MANAGED_INSTALL_ROOT: legacy, NODE_NO_WARNINGS: '1' };
  const call = (code, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, code, `${args}: ${result.error ?? result.stderr}`);
    assert.deepEqual(readdirSync(legacy), ['state.json']);
    assert.equal(readFileSync(join(legacy, 'state.json'), 'utf8'), 'old-host');
    assert.deepEqual(readdirSync(old), ['settings.json']);
    assert.equal(readFileSync(join(old, 'settings.json'), 'utf8'), oldConfig);
    assert.equal(readFileSync(join(cwd, '.pi', 'settings.json'), 'utf8'), projectConfig);
    return code === 0 ? result.stdout : JSON.parse(result.stderr).error;
  };
  return { home, agent, host, root, call, env, cwd };
}

test('先维护扩展再初始化：只写 Air，配对身份可复用，旧证明域不通过', t => {
  const { root, agent, host, call } = isolated(t);
  call(0, 'install', './pkg');
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(existsSync(host), false);
  const settings = join(agent, 'settings.json');
  assert.ok(json(settings).packages.some(source => source.endsWith('/pkg')));
  // 即便会话已信任当前项目，维护操作也不应看到项目包。
  const trustPath = join(agent, 'trust.json');
  const trust = JSON.stringify({ [join(dirname(root), 'project')]: true });
  writeFileSync(trustPath, trust);
  const listing = call(0, 'list');
  assert.match(listing, /pkg/);
  assert.doesNotMatch(listing, /old-(user|project)-package/);
  for (const target of ['./pkg', '--extensions']) assert.match(call(0, 'update', target), /offline mode/i);
  const { device_id } = JSON.parse(call(0, 'init'));
  const path = join(host, 'identity.json');
  const record = json(path);
  assert.equal(device_id, record.deviceId);
  verifyIdentityRecord(record);
  const key = createPrivateKey({ key: Buffer.from(record.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
  const payload = { format: record.format, deviceId: record.deviceId, publicKey: record.publicKey };
  const proof = sign(null, Buffer.from(`pi-deck-identity-v1\n${JSON.stringify(payload)}`), key).toString('base64');
  assert.throws(() => verifyIdentityRecord({ ...record, proof }), { code: 'identity_invalid' });
  call(0, 'remove', './pkg');
  assert.deepEqual(json(settings).packages ?? [], []);
  call(1, 'init');
  assert.deepEqual(json(path), record);
  assert.equal(readFileSync(trustPath, 'utf8'), trust);
  assert.equal(existsSync(join(agent, 'sessions')), false);
});

test('扩展安装只要求实际使用的外部命令，原生错误指出缺失命令且不影响本地来源', t => {
  const { home, agent, call, env, cwd } = isolated(t);
  env.PATH = join(home, 'empty-bin');
  mkdirSync(env.PATH);
  call(0, 'install', './pkg');
  for (const [source, command] of [['git:github.com/example/test', 'git'], ['npm:air-fixture', 'npm'], ['npm:air-fixture', 'pnpm']]) {
    const settings = join(agent, 'settings.json');
    if (command === 'pnpm') writeFileSync(settings, JSON.stringify({ ...json(settings), npmCommand: ['pnpm'] }));
    const result = spawnSync(process.execPath, [cli, 'install', source], { cwd, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(`spawn ${command} ENOENT`), result.stderr);
    assert.ok(!json(settings).packages.includes(source));
  }
});

test('扩展命令已找到时保留开发工具、认证、网络或安装脚本的具体失败原因', t => {
  const { home, agent, call, env, cwd } = isolated(t);
  env.PATH = join(home, 'fake-bin');
  mkdirSync(env.PATH);
  call(0, 'install', './pkg');
  const settings = join(agent, 'settings.json');
  const before = json(settings);
  for (const [command, reason] of [
    ['git', 'xcode-select: note: No developer tools were found'],
    ['git', 'fatal: Authentication failed'],
    ['npm', 'npm error code ENETUNREACH'],
    ['npm', 'npm error postinstall script failed'],
  ]) {
    writeFileSync(join(env.PATH, command), `#!/bin/sh\necho '${reason}' >&2\nexit 1\n`, { mode: 0o700 });
    const source = command === 'git' ? 'git:github.com/example/test' : 'npm:air-fixture';
    const result = spawnSync(process.execPath, [cli, 'install', source], { cwd, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(reason), result.stderr);
    assert.doesNotMatch(result.stderr, /spawn .* ENOENT/u);
    assert.deepEqual(json(settings), before);
  }
});

test('扩展入口拒绝自更新、作用域和未知参数，帮助与错误不创建环境', t => {
  const { root, call } = isolated(t);
  for (const command of ['install', 'remove', 'update', 'list', 'config']) {
    assert.match(call(0, command, '--help'), /^pi-air /);
  }
  for (const args of [['update'], ['update', 'self'], ['update', 'pi'], ['update', '--self'], ['update', '--all'],
    ['update', '--extensions', 'other'], ['install', '--', '--agent-dir=other'], ['install', '-l', 'pkg'],
    ['config', '--approve'], ['remove', 'pkg', 'extra'], ['install', 'pkg', '--data-dir', 'x', '--agent-dir', 'y']]) {
    assert.equal(call(1, ...args), 'invalid_command');
  }
  assert.equal(call(1, 'config'), 'tty_required');
  assert.equal(existsSync(root), false);
});
