import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchEnvironmentFor, prepareAirPaths, resolveAirPaths, sdkEnvironment, workerEnvironment } from '../dist/daemon/environment.js';
import { Store } from '../dist/daemon/store.js';

const PATH_ERROR = { code: 'invalid_air_paths' };
const SERVICE_ERROR = { code: 'invalid_service_scope' };
const overrides = ['PI_AIR_HOME', 'PI_AIR_AGENT_DIR', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'PI_PACKAGE_DIR',
  'PI_MANAGED_INSTALL_ROOT', 'PI_SELF_UPDATE_COMMAND', 'PI_DECK_HOME', 'PI_DECK_AGENT_DIR', 'PI_AIR_DATA_ROOT', 'PI_AIR_ATTACHMENT_ROOT',
  'NODE_OPTIONS', 'NODE_PATH', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'];

function world(t) {
  const scratch = mkdtempSync(join(realpathSync(os.tmpdir()), 'air-paths-'));
  const home = join(scratch, 'shell');
  const account = join(scratch, 'account');
  for (const path of [home, account]) mkdirSync(path, { mode: 0o700 });
  const keys = ['HOME', 'PATH', ...overrides];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of overrides) delete process.env[key];
  process.env.HOME = home;
  const accountInfo = t.mock.method(os, 'userInfo', () => ({ homedir: account }));
  syncBuiltinESMExports();
  t.after(() => {
    accountInfo.mock.restore();
    syncBuiltinESMExports();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(scratch, { recursive: true, force: true });
  });
  return { scratch, home, account };
}

function productPaths(productRoot) {
  return { productRoot, root: join(productRoot, 'host'), agentDir: join(productRoot, 'agent') };
}

function parentDir(path) {
  mkdirSync(path, { mode: 0o700 });
  return path;
}

const mode = (path) => lstatSync(path).mode & 0o7777;

test('空 HOME 只读解析：旧资源和旧变量不参与默认值；prepare 仅创建私有产品根', (t) => {
  const { scratch, home } = world(t);
  const oldDeck = parentDir(join(home, '.pi-deck'));
  const oldAgent = parentDir(join(parentDir(join(home, '.pi')), 'agent'));
  const oldState = join(oldDeck, 'state.json');
  const oldAuth = join(oldAgent, 'auth.json');
  writeFileSync(oldState, 'synthetic Deck state');
  writeFileSync(oldAuth, 'synthetic Pi credentials');
  process.env.PI_DECK_HOME = oldDeck;
  process.env.PI_CODING_AGENT_DIR = oldAgent;
  process.env.PI_CODING_AGENT_SESSION_DIR = join(scratch, 'ignored-sessions');

  const paths = resolveAirPaths({});
  assert.deepEqual(paths, productPaths(join(home, '.pi-air')));
  assert.equal(existsSync(paths.productRoot), false);
  prepareAirPaths(paths);
  assert.equal(mode(paths.productRoot), 0o700);
  for (const path of [paths.root, paths.agentDir, join(paths.productRoot, 'worktrees')]) assert.equal(existsSync(path), false);

  // 模拟先由 SDK 装扩展，再初始化完全独立的 Store。
  parentDir(paths.agentDir);
  writeFileSync(join(paths.agentDir, 'settings.json'), '{}');
  const store = Store.init(paths.root);
  const device = store.state.deviceId;
  store.close();
  prepareAirPaths(resolveAirPaths({}));
  assert.throws(() => Store.init(paths.root), { code: 'state_exists' });
  const reopened = Store.open(paths.root);
  try { assert.equal(reopened.state.deviceId, device); }
  finally { reopened.close(); }
  assert.equal(readFileSync(oldState, 'utf8'), 'synthetic Deck state');
  assert.equal(readFileSync(oldAuth, 'utf8'), 'synthetic Pi credentials');
});

test('PI_AIR_HOME 派生双目录；覆盖必须成对，显式 agent 优先于 PI_AIR_AGENT_DIR', (t) => {
  const { scratch } = world(t);
  const product = join(scratch, 'independent');
  const dataDir = join(scratch, 'separate-data');
  const agentDir = join(scratch, 'separate-agent');
  process.env.PI_AIR_HOME = product;
  assert.deepEqual(resolveAirPaths({}), productPaths(product));
  assert.throws(() => resolveAirPaths({ dataDir }), PATH_ERROR);
  assert.throws(() => resolveAirPaths({ agentDir }), PATH_ERROR);
  process.env.PI_AIR_AGENT_DIR = join(scratch, 'agent-from-env');
  assert.throws(() => resolveAirPaths({}), PATH_ERROR);
  assert.deepEqual(resolveAirPaths({ dataDir }), { root: dataDir, agentDir: process.env.PI_AIR_AGENT_DIR });
  const explicit = resolveAirPaths({ dataDir, agentDir });
  assert.deepEqual(explicit, { root: dataDir, agentDir });
  prepareAirPaths(explicit);
  for (const path of [product, dataDir, agentDir]) assert.equal(existsSync(path), false);
});

test('拒绝旧根、旧目录别名、悬空链接及 Store/profile/worktrees 交叠', (t) => {
  const { scratch, account, home } = world(t);
  const outside = parentDir(join(scratch, 'aliased-deck'));
  const oldDeck = join(account, '.pi-deck');
  symlinkSync(outside, oldDeck);
  const symlink = join(scratch, 'points-to-old');
  symlinkSync(outside, symlink);
  const dangling = join(scratch, 'dangling');
  symlinkSync(join(scratch, 'nowhere'), dangling);
  const pi = parentDir(join(home, '.pi'));
  const dataDir = join(scratch, 'data');
  const agentDir = join(scratch, 'profile');
  for (const input of [
    { dataDir: oldDeck, agentDir }, { dataDir: outside, agentDir }, { dataDir: symlink, agentDir },
    { dataDir: join(dangling, 'host'), agentDir }, { dataDir, agentDir: join(pi, 'agent') },
    { dataDir, agentDir: join(pi, 'scratch-profile') }, { dataDir, agentDir: dataDir },
    { dataDir, agentDir: join(dataDir, 'agent') }, { dataDir: join(scratch, 'worktrees', 'host'), agentDir },
    { dataDir, agentDir: join(scratch, 'worktrees') }, { dataDir, agentDir: join(home, '.pi-air', 'agent') },
  ]) assert.throws(() => resolveAirPaths(input), PATH_ERROR);
  process.env.PI_AIR_HOME = outside;
  assert.throws(() => resolveAirPaths({}), PATH_ERROR);
});

test('prepare 和显式双目录拒绝不安全父目录，不创建缺失祖先或修改已有权限', (t) => {
  const { scratch, home } = world(t);
  const product = join(home, '.pi-air');
  const first = resolveAirPaths({});
  chmodSync(home, 0o777);
  assert.throws(() => prepareAirPaths(first), PATH_ERROR);
  assert.equal(existsSync(product), false);
  chmodSync(home, 0o700);
  mkdirSync(product, { mode: 0o755 });
  chmodSync(product, 0o755);
  assert.throws(() => resolveAirPaths({}), PATH_ERROR);
  assert.throws(() => prepareAirPaths(first), PATH_ERROR);
  assert.equal(mode(product), 0o755);

  const missing = join(scratch, 'missing');
  process.env.PI_AIR_HOME = join(missing, 'nested');
  assert.throws(() => resolveAirPaths({}), PATH_ERROR);
  assert.throws(() => resolveAirPaths({ dataDir: join(missing, 'host'), agentDir: join(scratch, 'agent') }), PATH_ERROR);
  assert.equal(existsSync(missing), false);
});

test('service 固定账户默认；正式和测试 plist 的显式 run 参数均可重新解析', (t) => {
  const { scratch, account, home } = world(t);
  const formal = productPaths(join(account, '.pi-air'));
  assert.deepEqual(resolveAirPaths({ service: true }), formal);
  assert.equal(existsSync(formal.productRoot), false);
  process.env.PI_AIR_HOME = join(home, '.pi-air');
  assert.throws(() => resolveAirPaths({ service: true }), SERVICE_ERROR);
  delete process.env.PI_AIR_HOME;
  process.env.PI_AIR_AGENT_DIR = join(home, '.pi', 'agent');
  assert.throws(() => resolveAirPaths({ service: true }), SERVICE_ERROR);
  process.env.PI_AIR_AGENT_DIR = formal.agentDir;
  process.env.PI_AIR_HOME = formal.productRoot;
  assert.deepEqual(resolveAirPaths({ service: true }), formal);
  assert.throws(() => resolveAirPaths({ service: true, dataDir: formal.root }), SERVICE_ERROR);

  delete process.env.PI_AIR_HOME;
  delete process.env.PI_AIR_AGENT_DIR;
  process.env.HOME = account;
  prepareAirPaths(resolveAirPaths({}));
  assert.deepEqual(resolveAirPaths({ dataDir: formal.root, agentDir: formal.agentDir }), { root: formal.root, agentDir: formal.agentDir });
  assert.equal(launchEnvironmentFor(account, formal.root).HOME, account);

  const dataDir = parentDir(join(scratch, 'test-data'));
  const agentDir = join(scratch, 'test-agent');
  assert.deepEqual(resolveAirPaths({ service: true, dataDir, agentDir }), { root: dataDir, agentDir });
  assert.throws(() => resolveAirPaths({ service: true, dataDir, agentDir: join(account, 'agent') }), SERVICE_ERROR);
  assert.equal(launchEnvironmentFor(account, dataDir).HOME, dataDir);
  process.env.HOME = dataDir;
  assert.deepEqual(resolveAirPaths({ dataDir, agentDir }), { root: dataDir, agentDir });
  parentDir(join(dataDir, '.pi-deck'));
  assert.throws(() => resolveAirPaths({ dataDir, agentDir }), PATH_ERROR);
});

test('SDK 净化不修改调用方；Worker 基础环境忽略旧 PATH、证书和前台代理', (t) => {
  const { scratch, home } = world(t);
  const root = parentDir(join(scratch, 'host'));
  const agentDir = join(scratch, 'agent');
  const blocked = ['PI_CODING_AGENT_SESSION_DIR', 'PI_PACKAGE_DIR', 'PI_MANAGED_INSTALL_ROOT', 'PI_SELF_UPDATE_COMMAND',
    'PI_DECK_HOME', 'PI_DECK_AGENT_DIR', 'NODE_OPTIONS', 'NODE_PATH'];
  const input = { HOME: home, PI_CODING_AGENT_DIR: '/inherited-agent', HTTPS_PROXY: 'http://127.0.0.1:9',
    ...Object.fromEntries(blocked.map((key) => [key, 'inherited'])) };
  const env = sdkEnvironment(input, agentDir);
  assert.deepEqual(env, { HOME: home, PI_CODING_AGENT_DIR: agentDir, HTTPS_PROXY: input.HTTPS_PROXY });
  assert.ok(blocked.every((key) => input[key] === 'inherited'));
  assert.equal(input.PI_CODING_AGENT_DIR, '/inherited-agent');

  const allowed = { PATH: '/opt/fixture/bin:/usr/bin', NODE_EXTRA_CA_CERTS: '/opt/fixture/ca.pem' };
  writeFileSync(join(root, 'worker-env.json'), JSON.stringify(allowed), { mode: 0o600 });
  const proxies = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'];
  Object.assign(process.env, input, Object.fromEntries(proxies.map((key) => [key, 'inherited'])),
    { PI_AIR_DATA_ROOT: '/other-store', PI_AIR_ATTACHMENT_ROOT: '/other-attachments' });
  const worker = workerEnvironment(root, agentDir);
  for (const key of [...blocked, ...proxies]) assert.equal(key in worker, false, key);
  assert.equal(worker.HOME, home);
  assert.equal(worker.PI_CODING_AGENT_DIR, agentDir);
  assert.equal(worker.PI_AIR_DATA_ROOT, root);
  assert.equal(worker.PI_AIR_ATTACHMENT_ROOT, join(root, 'attachments'));
  assert.equal(worker.PATH, '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin');
  assert.equal(worker.NODE_EXTRA_CA_CERTS, undefined);
});
