import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { encodeControlResponse, decodeControlResponse } from '@pi-deck/protocol/control';
import { encodeOuter, LIMITS } from '@pi-deck/protocol/outer';
import { executeControl } from '../dist/daemon/control.js';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { executeLocal } from '../dist/daemon/local.js';
import { ProjectLaunchBindings } from '../dist/daemon/project-launch-bindings.js';
import { ProjectLaunchInspector } from '../dist/daemon/project-launch-inspect.js';
import { rebindProject } from '../dist/daemon/project-rebind.js';
import { Store } from '../dist/daemon/store.js';
import { groupAlive } from '../dist/daemon/supervisor-process.js';

const VOLUME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = Buffer.alloc(32, 42).toString('base64');
const UUID = '11111111-1111-4111-8111-111111111111';
const empty = () => ({ models: [], commands: [], truncated: false });
const model = (id = 'model', extra = {}) => ({ id, provider: 'test', name: id, reasoning: true,
  context_window: 8192, vision: false, available_thinking_levels: ['off', 'high'], thinking_level: 'high', ...extra });

function setup(t, { drift = false, persistent = false } = {}) {
  const home = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'deck-launch-'));
  const agentDir = join(home, '.pi', 'agent');
  const cwd = join(home, 'project');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(cwd);
  const store = Store.init(join(home, 'deck'));
  const stat = fs.statSync(cwd, { bigint: true });
  let probes = 0;
  const identities = new PersistentIdentities(() => { probes++; return VOLUME; });
  const project = { project_id: randomUUID(), name: 'Project', cwd, ino: String(stat.ino),
    dev: String(stat.dev + (drift ? 1n : 0n)),
    ...(persistent ? { persistentIdentity: identities.read(cwd, `${stat.dev}:${stat.ino}`, 'directory', 'fixture') } : {}),
  };
  store.update((draft) => {
    draft.projects.push(project);
    draft.owners.push({ publicKey: OWNER, permissions: {} });
    draft.aclRevision++;
  });
  const bindings = new ProjectLaunchBindings(store, identities);
  t.after(() => { bindings.close(); store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const create = (options = {}) => new ProjectLaunchInspector({ bindings, agentDir, env: { HOME: home }, ...options });
  const request = (type, extra = {}) => ({ type, control_version: 1, project_id: project.project_id,
    request_id: 'r'.repeat(96), channel_id: 'c'.repeat(96), ...extra });
  return { home, cwd, store, project, agentDir, bindings, identities, create, request, probes: () => probes };
}

function frame(response) {
  const text = encodeOuter('relayToOwner', { type: 'route', device_id: OWNER, purpose: 'control',
    route_id: 'r'.repeat(96), traffic_class: 'control', target: { kind: 'control', control_runtime_id: UUID }, target_owner_id: OWNER,
    delivery_id: 'd'.repeat(96), ct: encodeControlResponse(response) });
  assert.ok(Buffer.byteLength(text) < LIMITS.controlDownBytes);
  assert.deepEqual(decodeControlResponse(JSON.parse(text).ct), response);
  return Buffer.byteLength(text);
}

test('APFS 跨启动 dev 漂移只在授权阶段探测，旧 raw 与未确认卷均拒绝', async (t) => {
  const f = setup(t, { drift: true, persistent: true });
  const before = f.probes();
  const inspector = f.create({ loadCatalog: async () => empty() });
  assert.equal((await inspector.execute(f.request('inspect_project_launch'))).status, 'ok');
  assert.equal(f.probes(), before);
  const { binding, directory } = f.bindings.require(f.project.project_id);
  directory.close();
  assert.notEqual(binding.dev, f.project.dev);
  const unconfirmed = new ProjectLaunchBindings(f.store, new PersistentIdentities(() => undefined));
  t.after(() => unconfirmed.close());
  assert.throws(() => unconfirmed.require(f.project.project_id), { code: 'project_unavailable' });
  f.store.update((draft) => { delete draft.projects[0].persistentIdentity; });
  await assert.rejects(inspector.execute(f.request('inspect_project_launch')), { code: 'project_unavailable' });
});

test('启动批次同卷只探测一次，逐项目独立核对身份；运行期重新确认不复用启动缓存', (t) => {
  const f = setup(t);
  for (let index = 0; index < 35; index++) {
    const cwd = join(f.home, `registered-${index}`);
    fs.mkdirSync(cwd);
    const { dev, ino } = fs.statSync(cwd, { bigint: true });
    f.store.update((draft) => draft.projects.push({ project_id: randomUUID(), name: 'registered', cwd, dev: String(dev), ino: String(ino) }));
  }
  const before = f.probes();
  const batch = new ProjectLaunchBindings(f.store, f.identities);
  t.after(() => batch.close());
  assert.equal(f.probes(), before + 1);
  for (const project of f.store.state.projects) {
    const { directory } = batch.require(project.project_id);
    directory.close();
  }
  assert.equal(f.probes(), before + 1);
  batch.confirm(f.project.project_id);
  assert.equal(f.probes(), before + 2);
});

test('请求期的 dev 漂移与路径替换均失效，不能靠缓存放行', async (t) => {
  const f = setup(t);
  const inspector = f.create({ loadCatalog: async () => empty() });
  await inspector.execute(f.request('inspect_project_launch'));
  const originalLstat = fs.lstatSync;
  const originalFstat = fs.fstatSync;
  const ino = BigInt(f.project.ino);
  const shifted = (stat) => stat.ino === ino ? new Proxy(stat, { get: (target, key) => key === 'dev' ? target.dev + 1n : Reflect.get(target, key) }) : stat;
  try {
    fs.lstatSync = (...args) => shifted(originalLstat(...args));
    fs.fstatSync = (...args) => shifted(originalFstat(...args));
    syncBuiltinESMExports();
    await assert.rejects(inspector.execute(f.request('inspect_project_launch')), { code: 'project_unavailable' });
  } finally { fs.lstatSync = originalLstat; fs.fstatSync = originalFstat; syncBuiltinESMExports(); }
  fs.renameSync(f.cwd, `${f.cwd}.old`);
  fs.mkdirSync(f.cwd);
  await assert.rejects(inspector.execute(f.request('inspect_project_launch')), { code: 'project_unavailable' });
});

test('运行期 add/remove 与离线 rebind 的状态提交同步维护内存绑定', async (t) => {
  const f = setup(t);
  const local = { store: f.store, agentDir: f.agentDir, unavailableProjects: new Set(), accepting: () => true,
    persistentIdentities: f.identities, projectLaunchBindings: f.bindings };
  const path = join(f.home, 'added');
  fs.mkdirSync(path);
  const added = await executeLocal(local, { command: 'project-add', path });
  const proof = f.bindings.require(added.project_id);
  proof.directory.close();
  const probes = f.probes();
  await executeLocal(local, { command: 'project-add', path });
  assert.equal(f.probes(), probes + 1, '既有 add 授权核验之后不重复做绑定挂载探测');
  await executeLocal(local, { command: 'project-remove', id: added.project_id, force: false });
  assert.throws(() => f.bindings.require(added.project_id), { code: 'project_unavailable' });
  const old = f.bindings.require(f.project.project_id);
  old.directory.close();
  f.store.update((draft) => { draft.projects[0].dev = String(BigInt(draft.projects[0].dev) + 1n); });
  assert.throws(() => f.bindings.require(f.project.project_id), { code: 'project_unavailable' });
  rebindProject(f.store, f.agentDir, f.project.project_id, true, f.identities);
  const rebound = f.bindings.require(f.project.project_id);
  rebound.directory.close();
  assert.notEqual(rebound.binding, old.binding);
});

test('扫描结束复核：授权移除/重绑后丢弃在途结果和缓存', async (t) => {
  for (const change of ['remove', 'rebind']) {
    const f = setup(t);
    let release;
    let loads = 0;
    const gate = new Promise((resolve) => { release = resolve; });
    const inspector = f.create({ loadCatalog: async () => { loads++; await gate; return empty(); } });
    const pending = inspector.execute(f.request('inspect_project_launch'));
    if (change === 'remove') f.store.update((draft) => { draft.projects = []; });
    else f.bindings.confirm(f.project.project_id);
    release();
    await assert.rejects(pending, { code: 'project_unavailable' });
    if (change === 'rebind') {
      await inspector.execute(f.request('inspect_project_launch'));
      assert.equal(loads, 2);
    }
  }
});

test('30秒 TTL、三个请求共享缓存、并发去重与失败可重试', async (t) => {
  const f = setup(t);
  let clock = 1000;
  let loads = 0;
  let fail = false;
  const inspector = f.create({ now: () => clock, loadCatalog: async () => {
    loads++;
    await Promise.resolve();
    if (fail) throw new Error('private diagnostic');
    return { ...empty(), models: [model()] };
  } });
  const types = ['inspect_project_launch', 'list_project_models', 'list_project_commands'];
  await Promise.all(Array.from({ length: 20 }, (_, index) => inspector.execute(f.request(types[index % types.length]))));
  assert.equal(loads, 1);
  clock += 29_999;
  await inspector.execute(f.request(types[0]));
  assert.equal(loads, 1);
  clock++;
  fail = true;
  await assert.rejects(inspector.execute(f.request(types[0])));
  assert.equal(inspector.diagnostics.cacheEntries, 0);
  assert.equal(inspector.diagnostics.inflightEntries, 0);
  fail = false;
  await inspector.execute(f.request(types[0]));
  assert.equal(loads, 3);
  assert.equal(inspector.diagnostics.cacheEntries, 1);
  f.store.update((draft) => { draft.projects = []; });
  assert.equal(inspector.diagnostics.cacheEntries, 0, '移除项目立即释放快照');
});

test('多字节和 JSON 转义的模型按完整 relayToOwner 真实字节动态分页，身份不截短', async (t) => {
  const f = setup(t);
  const models = Array.from({ length: 230 }, (_, index) => model(`${index}-` + '模x\\y"'.repeat(48), {
    provider: 'pm', name: '名x\\y"'.repeat(48),
    channel: { kind: index % 2 ? 'api_key' : 'codex', name: '渠道"'.repeat(38) },
  }));
  let current = models;
  let clock = 0;
  const inspector = f.create({ now: () => clock, loadCatalog: async () => ({ ...empty(), models: current }) });
  const received = [];
  const cursors = new Set();
  let cursor;
  let first;
  do {
    const response = await inspector.execute(f.request('list_project_models', cursor ? { cursor } : {}));
    frame(response);
    if (!first) first = response;
    received.push(...response.result.items);
    cursor = response.result.next_cursor;
    if (cursor) { assert.ok(!cursors.has(cursor)); cursors.add(cursor); }
  } while (cursor);
  assert.ok(cursors.size > 1);
  assert.deepEqual(received, models);
  assert.deepEqual(await inspector.execute(f.request('list_project_models')), first);
  await assert.rejects(inspector.execute(f.request('list_project_models', { cursor: 'garbage' })), { code: 'invalid_cursor' });
  current = [model('changed')];
  clock = 30_000;
  await assert.rejects(inspector.execute(f.request('list_project_models', { cursor: first.result.next_cursor })), { code: 'invalid_cursor' });
});

test('单条异常模型不会静默丢帧或循环游标；命令同时按字节和256条截断', async (t) => {
  const f = setup(t);
  const oversized = model('x'.repeat(60_000));
  const inspector = f.create({ loadCatalog: async () => ({ ...empty(), models: [oversized, model('valid')] }) });
  const response = await inspector.execute(f.request('list_project_models'));
  frame(response);
  assert.deepEqual(response.result.items.map(({ id }) => id), ['valid']);
  assert.equal(inspector.diagnostics.rejectedModels, 1);
  for (const escaped of [false, true]) {
    const commands = Array.from({ length: 300 }, (_, index) => ({
      name: `${index}-` + (escaped ? '模"'.repeat(60) : 'a'), source: 'prompt',
    }));
    const service = f.create({ loadCatalog: async () => ({ ...empty(), commands }) });
    const result = await service.execute(f.request('list_project_commands'));
    frame(result);
    assert.equal(result.result.truncated, true);
    assert.equal(result.result.commands.length <= 256, true);
    if (escaped) assert.ok(result.result.commands.length < 256);
    else assert.equal(result.result.commands.length, 256);
  }
});

test('Control 路由复用目录服务且不触发 Supervisor；异步撤权后返回安全错误', async (t) => {
  const f = setup(t);
  const supervisor = new Proxy({}, { get() { throw new Error('worker must stay cold'); } });
  const ctx = { store: f.store, supervisor, unavailableProjects: new Set(), accepting: () => true,
    projectLaunch: f.create({ loadCatalog: async () => empty() }) };
  for (const type of ['inspect_project_launch', 'list_project_models', 'list_project_commands']) {
    const response = await executeControl(ctx, OWNER, f.request(type));
    assert.equal(response.type, `${type}_result`);
    assert.equal(response.status, 'ok');
    frame(response);
  }
  ctx.unavailableProjects.add(f.project.project_id);
  assert.equal((await executeControl(ctx, OWNER, f.request('inspect_project_launch'))).error.code, 'project_unavailable');
  ctx.unavailableProjects.clear();
  ctx.projectLaunch = f.create({ loadCatalog: async () => {
    f.store.update((draft) => { draft.owners = []; draft.aclRevision++; });
    return empty();
  } });
  assert.equal((await executeControl(ctx, OWNER, f.request('inspect_project_launch'))).error.code, 'unauthorized');
});

test('授权项目移走后换成指回同 inode 的符号链接也不能用缓存或重新绑定', async (t) => {
  const f = setup(t);
  const inspector = f.create({ loadCatalog: async () => empty() });
  t.after(() => inspector.close());
  const request = f.request('list_project_models');
  await inspector.execute(request);
  fs.renameSync(f.cwd, `${f.cwd}-moved`);
  fs.symlinkSync(`${f.cwd}-moved`, f.cwd);
  await assert.rejects(inspector.execute(request), { code: 'project_unavailable' });
  f.bindings.confirm(f.project.project_id);
  await assert.rejects(inspector.execute(request), { code: 'project_unavailable' });
});

for (const action of ['timeout', 'close', 'remove', 'rebind']) {
  test(`冷查询 ${action} 清理独立子进程组，已上报但未退出的快照不可缓存`, async (t) => {
    const f = setup(t);
    const workerEntry = join(f.home, 'wait.mjs');
    const pidPath = join(f.home, 'child.pid');
    fs.writeFileSync(workerEntry, `import { writeFileSync } from 'node:fs';
      process.once('message', () => {
        process.send(${JSON.stringify(empty())});
        writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
        setInterval(() => {}, 1000);
      });`);
    const inspector = f.create({ workerEntry, timeoutMs: action === 'timeout' ? 1200 : 10_000 });
    t.after(() => inspector.close());
    const pending = inspector.execute(f.request('inspect_project_launch'));
    const code = action === 'timeout' ? 'runtime_error' : action === 'close' ? 'shutting_down' : 'project_unavailable';
    const rejected = assert.rejects(pending, { code });
    const deadline = Date.now() + 1000;
    while (!fs.existsSync(pidPath) && Date.now() < deadline) await delay(10);
    const pid = Number(fs.readFileSync(pidPath, 'utf8'));
    assert.ok(groupAlive(pid));
    if (action === 'close') await inspector.close();
    if (action === 'remove') f.store.update((draft) => { draft.projects = []; });
    if (action === 'rebind') f.bindings.confirm(f.project.project_id);
    await rejected;
    assert.equal(groupAlive(pid), false);
    assert.deepEqual(inspector.diagnostics, { rejectedModels: 0, cacheEntries: 0, inflightEntries: 0 });
  });
}
