import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Store } from '../dist/daemon/store.js';
import { canRestart } from '../dist/daemon/supervisor-restart.js';
import { checkOpenFiles, maintainUnknown } from '../../scripts/lib/history-maintenance.mjs';
import { buildHistory } from '../scripts/build-history.mjs';

async function fixture(t) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'air-maintenance-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const productRoot = join(home, '.pi-air');
  const root = join(productRoot, 'host'), agent = join(productRoot, 'agent');
  const sessions = join(agent, 'sessions');
  const plist = join(home, 'com.pi-air.host.plist');
  const file = join(root, 'state.json');
  await mkdir(productRoot, { mode: 0o700 });
  await mkdir(sessions, { recursive: true });
  await writeFile(join(agent, 'auth.json'), 'fixture Air credential', { mode: 0o600 });
  await writeFile(plist, 'isolated launch agent');
  const store = Store.init(root);
  const project_id = randomUUID();
  const slot = state => {
    const session_id = randomUUID();
    return { state, project_id, slot_id: randomUUID(), session_id, sessionPath: join(sessions, `test_${session_id}.jsonl`) };
  };
  const row = slot('unknown');
  await writeFile(row.sessionPath, JSON.stringify({ type: 'session', id: row.session_id }) + '\nprivate content\n');
  store.update(s => {
    s.aclRevision++;
    s.owners.push({ publicKey: s.deviceId, permissions: {} });
    s.projects.push({ project_id, name: 'test', cwd: home, dev: '1', ino: '2' });
    s.slots.push({ ...row, lastOwnerId: s.deviceId, pinnedAt: 23 }, { ...slot('unknown'), stopRequested: true },
      { ...slot('stopped'), lastOwnerId: s.deviceId }, slot('crashed'), slot('failed'));
  });
  store.close();
  await writeFile(join(root, 'worker-env.json'), '{}', { mode: 0o600 });
  const original = await readFile(file);
  const output = [];
  const fixture = {
    home, root, agent, sessions, plist, file, row, original, output, version: '1.2.3', runtime: { pid: 42, uid: process.getuid() },
    loaded: false, extra: '', copies: 0, pkg: join(home, 'unused'),
    async cli(pkg, ...args) {
      assert.equal(pkg, fixture.pkg);
      assert.deepEqual(args, ['service', 'status']);
      return { installed: true, loaded: fixture.loaded };
    },
    async run(command, args) {
      if (command === '/bin/ps') return `42 1 node maintain-history.mjs\n${fixture.extra}`;
      assert.equal(command, '/bin/cp');
      assert.equal(args[0], '-cpPR');
      assert.ok(args[1].startsWith(home + '/') && args[2].startsWith(home + '/.pi-air-before-history-'));
      fixture.copies++;
      if (process.platform === 'darwin') await promisify(execFile)(command, args);
      else await cp(args[1], args[2], { recursive: true });
      await fixture.afterCopy?.(args[2]);
    },
    runMaintenance: (options = {}) => maintainUnknown(fixture, {
      log: line => output.push(line), confirm: async () => true, checkFiles: () => {}, ...options,
    }),
    async preview() {
      output.length = 0;
      await fixture.runMaintenance({ confirm: () => assert.fail('preview must not prompt') });
      return output.at(-1).match(/--apply ([0-9a-f]{24})/)[1];
    },
    async unchanged() { assert.deepEqual(await readFile(file), original); },
  };
  return fixture;
}

test('在线预览只读；离线独占、完整备份、精确写入并防自动重开，重复执行无副作用', async t => {
  const f = await fixture(t);
  f.loaded = true;
  const token = await f.preview();
  assert.equal(f.copies, 0);
  await f.unchanged();
  assert.ok(!f.output.join('').includes(f.home));
  await assert.rejects(f.runMaintenance({ token }), /停止 Host/);
  f.loaded = false;
  const body = await readFile(f.row.sessionPath);
  f.afterCopy = () => assert.throws(() => Store.open(f.root), /lock_busy/);
  await f.runMaintenance({ token, ...(process.platform === 'darwin' && { checkFiles: checkOpenFiles }) });
  const folders = (await readdir(f.home)).filter(name => name.startsWith('.pi-air-before-history-'));
  assert.equal(folders.length, 1);
  const dir = join(f.home, folders[0]);
  assert.deepEqual(await readFile(join(dir, 'host', 'state.json')), f.original);
  assert.deepEqual(await readFile(join(dir, 'sessions', `test_${f.row.session_id}.jsonl`)), body);
  assert.equal(lstatSync(dir).mode & 0o777, 0o700);
  assert.equal(lstatSync(join(dir, 'agent')).mode & 0o777, 0o700);
  assert.equal(await readFile(join(dir, 'agent', 'auth.json'), 'utf8'), 'fixture Air credential');
  assert.deepEqual(await readFile(f.row.sessionPath), body);
  const expected = JSON.parse(f.original);
  for (const row of expected.slots.filter(x => x.state === 'unknown')) Object.assign(row, { state: 'stopped', stopRequested: true });
  const store = Store.open(f.root);
  try {
    assert.deepEqual(store.state, expected);
    assert.deepEqual(store.state.slots.slice(0, 3).map(canRestart), [false, false, true]);
  } finally { store.close(); }
  await f.runMaintenance({ token, confirm: () => assert.fail('no targets') });
  assert.equal(f.copies, 4);
});

test('混合旧登记：设备号变化 1、未登记 51、原件缺失 1、持久身份 5，只写停止标志', async t => {
  const f = await fixture(t);
  const volume = randomUUID();
  t.mock.method(PersistentIdentities.prototype, 'withVolumeCache', () => new PersistentIdentities(() => volume));
  const extra = [];
  for (let i = 0; i < 56; i++) {
    const id = randomUUID();
    const sessionPath = join(f.sessions, `test_${id}.jsonl`);
    await writeFile(sessionPath, JSON.stringify({ type: 'session', id, cwd: f.home }));
    const row = { ...f.row, slot_id: randomUUID(), session_id: id, sessionPath };
    const st = lstatSync(sessionPath, { bigint: true });
    if (!i) row.fileIdentity = `${st.dev + 1n}:${st.ino}`;
    else if (i <= 5) row.persistentFileIdentity = { volumeUuid: volume, ino: String(st.ino), birthtimeNs: String(st.birthtimeNs) };
    extra.push(row);
  }
  const store = Store.open(f.root);
  try {
    store.update(s => {
      s.projects[0].ino = String(lstatSync(f.home, { bigint: true }).ino);
      s.slots.push(...extra);
    });
  } finally { store.close(); }
  const expected = JSON.parse(await readFile(f.file));
  const token = await f.preview();
  assert.match(f.output[0], /unknown 58 条，原件存在 57/);
  assert.match(f.output.join('\n'), /1 条旧登记/);
  assert.equal(f.output.at(-1), `node maintain-history.mjs unknown --apply ${token}`);
  await f.runMaintenance({ token, ...(process.platform === 'darwin' && { checkFiles: checkOpenFiles }) });
  for (const row of expected.slots.filter(x => x.state === 'unknown')) Object.assign(row, { state: 'stopped', stopRequested: true });
  assert.deepEqual(JSON.parse(await readFile(f.file)), expected);
});

test('一次报告全部受阻槽位；不发清单码、不写入、不回显路径', async t => {
  const f = await fixture(t);
  const token = await f.preview();
  const { slots } = JSON.parse(f.original);
  await writeFile(slots[0].sessionPath, '{}');
  await mkdir(slots[1].sessionPath);
  for (const options of [{}, { token }]) {
    await assert.rejects(f.runMaintenance(options), error => {
      assert.match(error.message, /2 条核验受阻/);
      for (const row of slots.slice(0, 2)) assert.ok(error.message.includes(row.slot_id));
      assert.ok(!error.message.includes(f.home) && !error.message.includes('--apply'));
      return true;
    });
  }
  await f.unchanged();
  assert.equal(f.copies, 0);
});

test('拒绝过期清单、取消、并行持锁、其他写入者、未结束传输和残留 socket', async t => {
  const f = await fixture(t);
  const token = await f.preview();
  await assert.rejects(f.runMaintenance({ token: token + 'x' }), /清单/);
  await assert.rejects(f.runMaintenance({ token, confirm: async () => false }), /取消/);
  const store = Store.open(f.root);
  try { await assert.rejects(f.runMaintenance({ token }), /lock_busy/); } finally { store.close(); }
  for (const extra of ['43 1 pi', '43 1 /usr/bin/pi-air run', '43 1 /usr/bin/pi-deck run', `44 1 helper ${f.row.session_id}`]) {
    f.extra = extra;
    await assert.rejects(f.runMaintenance({ token }), /其他 Pi|引用/);
  }
  f.extra = '';
  const reservations = join(f.root, 'attachments', '.reservations');
  await mkdir(reservations, { recursive: true });
  await writeFile(join(reservations, 'busy'), '');
  await assert.rejects(f.runMaintenance({ token }), /传输/);
  await writeFile(join(f.root, 'air.sock'), '');
  await assert.rejects(f.runMaintenance({ token }), /socket/);
  assert.equal(f.copies, 0);
  await f.unchanged();
});

test('停机新增 unknown 或确认时其他槽位变化，都不并入之前的批次', async t => {
  const f = await fixture(t);
  const token = await f.preview();
  function transition(state) {
    const store = Store.open(f.root);
    try { store.update(draft => { draft.slots.at(-1).state = state; }); } finally { store.close(); }
  }
  transition('running');
  await assert.rejects(f.runMaintenance({ token }), /实例/);
  transition('unknown');
  await assert.rejects(f.runMaintenance({ token }), /清单/);
  transition('failed');
  await assert.rejects(f.runMaintenance({ token, confirm: async () => { transition('stopped'); return true; } }), /变化/);
  assert.equal(JSON.parse(await readFile(f.file)).slots[0].state, 'unknown');
  assert.equal(f.copies, 0);
});

test('备份损坏、期间原件变更或出现写入者均不写入', async t => {
  const f = await fixture(t);
  const token = await f.preview();
  f.afterCopy = async target => { if (target.endsWith('/host')) await writeFile(join(target, 'state.json'), '{}'); };
  await assert.rejects(f.runMaintenance({ token }), /备份/);
  f.afterCopy = async target => { if (target.endsWith('/agent/auth.json')) await writeFile(target, 'damaged backup'); };
  await assert.rejects(f.runMaintenance({ token }), /备份/);
  assert.equal(await readFile(join(f.agent, 'auth.json'), 'utf8'), 'fixture Air credential');
  f.afterCopy = () => { f.extra = '44 1 pi'; };
  await assert.rejects(f.runMaintenance({ token }), /其他 Pi/);
  f.extra = '';
  f.afterCopy = async target => { if (target.endsWith('/host')) await appendFile(f.row.sessionPath, 'new'); };
  await assert.rejects(f.runMaintenance({ token }), /变化/);
  await f.unchanged();
});

test('未知格式即使有清单码也不能套用当前规则', async t => {
  const f = await fixture(t);
  const token = await f.preview();
  const next = JSON.stringify({ ...JSON.parse(f.original), format: 999 });
  await writeFile(f.file, next);
  await assert.rejects(f.runMaintenance({ token }), /格式/);
  assert.equal(await readFile(f.file, 'utf8'), next);
  assert.equal(f.copies, 0);
});

if (process.platform === 'darwin') test('macOS lsof：无文件参数的写入者也会被检测到', async t => {
  const f = await fixture(t);
  const token = await f.preview();
  const fd = openSync(f.row.sessionPath, 'r');
  try { await assert.rejects(f.runMaintenance({ token, checkFiles: checkOpenFiles }), /lsof/); }
  finally { closeSync(fd); }
  await f.unchanged();
});

test('维护单文件在仓库外可独立运行，拒绝非法参数和管道写入', async t => {
  const f = await fixture(t);
  const entry = join(f.home, 'maintain-history.mjs');
  await buildHistory(entry);
  const runWith = (env, ...args) => spawnSync(process.execPath, [entry, ...args], {
    cwd: f.home, env: { HOME: f.home, PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8', input: 'STOP 2\n',
  });
  const run = (...args) => runWith({ PI_SESSION_FILE: 'test' }, ...args);
  assert.equal(run('--help').status, 0);
  assert.match(run('--help').stdout, /只读预览/);
  for (const key of ['PI_DECK_DATA_ROOT', 'PI_DECK_ATTACHMENT_ROOT', 'PI_AIR_DATA_ROOT', 'PI_AIR_ATTACHMENT_ROOT']) {
    const result = runWith({ [key]: '' }, 'unknown');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /独立终端/);
  }
  for (const args of [['unknown'], ['unknown', '--apply'], ['other'], ['unknown', '--force'], ['unknown', '--apply', await f.preview()]]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.ok(!result.stderr.includes(f.home));
  }
  await f.unchanged();
});
