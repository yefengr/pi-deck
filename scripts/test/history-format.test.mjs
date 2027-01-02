import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { Store } from '../../host/dist/daemon/store.js';
import { parseState, serializeState } from '../../host/dist/daemon/store-state.js';
import { maintainFormat } from '../lib/history-format.mjs';

const TOOL = { version: '1.2.3', piAirDataFormat: 2 };
const PACKAGE = '@yefengr/pi-air';
const ENTRY = 'dist/packed/cli/main.js';
const RELAY = 'wss://example.invalid/';
const sha = value => createHash('sha256').update(value).digest('hex');

async function fixture(t) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'history-format-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const product = join(home, '.pi-air');
  const root = join(product, 'host');
  const agent = join(product, 'agent');
  const plist = join(home, 'Library/LaunchAgents/com.pi-air.host.plist');
  const serviceLock = join(dirname(plist), '.com.pi-air.host.lock');
  const prefix = join(home, '.nvm/versions/node/v24.22.3');
  const node = join(prefix, 'bin/node');
  const npm = join(prefix, 'lib/node_modules/npm/bin/npm-cli.js');
  const pkg = join(prefix, 'lib/node_modules', PACKAGE);
  const entry = join(pkg, ENTRY);
  const manifest = join(pkg, 'package.json');
  const stateFile = join(root, 'state.json');
  const identityFile = join(root, 'identity.json');
  const receiptFile = join(root, 'state.maintenance-migration.json');
  await mkdir(product, { mode: 0o700 });
  for (const path of [join(agent, 'sessions'), dirname(plist), dirname(node), dirname(npm), dirname(entry)]) await mkdir(path, { recursive: true });
  for (const path of [plist, node, npm, entry]) await writeFile(path, 'fake, never executed');
  await symlink(npm, join(prefix, 'bin/npm'));
  await symlink(entry, join(prefix, 'bin/pi-air'));
  const store = Store.init(root);
  const start = structuredClone(store.state);
  store.close();
  const source = Buffer.from(` ${JSON.stringify({ ...start, format: 1 })}\n`);
  await writeFile(stateFile, source);
  const target = serializeState(parseState({ ...start, format: 2 }, 'invalid_state'));
  const identity = await readFile(identityFile);
  const output = [];
  const f = { home, root, stateFile, source, target, identity, identityFile, receiptFile, serviceLock, output, loaded: false, writers: false,
    async install({ version = TOOL.version, piAirDataFormat = 2 } = {}) {
      await writeFile(manifest, JSON.stringify({ name: PACKAGE, version, piAirDataFormat, bin: { 'pi-air': `./${ENTRY}` } }));
    },
    async run(options = {}, tool = TOOL) {
      await maintainFormat(tool, { runtime, confirm: async () => true, log: text => output.push(text),
        checkFiles: () => {}, ...options });
    },
    async preview() {
      output.length = 0;
      await f.run({ confirm: () => assert.fail('preview must not prompt') });
      return output.at(-1).match(/format --apply ([0-9a-f]{24})$/)[1];
    },
  };
  const runtime = {
    platform: 'darwin', uid: process.getuid(), pid: 42, home: () => home, env: { HOME: home },
    async run(file, args, opts) {
      assert.equal(opts.env.HOME, home);
      if (file === '/usr/bin/plutil') {
        assert.deepEqual(args, ['-extract', 'ProgramArguments', 'json', '-o', '-', plist]);
        return JSON.stringify(['/usr/bin/env', '-i', `HOME=${home}`, 'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
          node, '--no-warnings', entry, 'run', '--data-dir', root, '--agent-dir', agent, '--relay', RELAY]);
      }
      if (file === '/bin/ps') return '42 1 node maintain-history.mjs' + (f.writers ? '\n43 1 /usr/bin/pi' : '');
      assert.equal(file, node);
      assert.deepEqual(args, ['--no-warnings', entry, 'service', 'status']);
      return JSON.stringify({ installed: true, loaded: f.loaded, ...(f.loaded && { pid: 43 }) });
    },
  };
  await f.install();
  return f;
}

test('同版本正式离线维护：只读预览、独占、逐字备份、身份不变、已完成幂等', async t => {
  const f = await fixture(t);
  const token = await f.preview();
  assert.deepEqual(await readFile(f.stateFile), f.source);
  assert.ok(!f.output.join('').includes(f.home));
  assert.equal((await readdir(f.root)).filter(name => name.includes('-format-2-')).length, 0);
  let checked = 0;
  await f.run({ token, checkFiles: files => {
    checked++;
    if (!files.includes(join(f.root, 'lock.db'))) assert.throws(() => Store.open(f.root), /lock_busy/);
  } });
  assert.equal(checked, 2);
  const names = (await readdir(f.root)).filter(name => name.startsWith('state.before-format-2-'));
  assert.equal(names.length, 1);
  assert.deepEqual(await readFile(join(f.root, names[0])), f.source);
  assert.deepEqual(await readFile(f.stateFile), f.target);
  assert.deepEqual(await readFile(f.identityFile), f.identity);
  await assert.rejects(readFile(f.receiptFile), { code: 'ENOENT' });
  await f.run({ token, confirm: () => assert.fail('already migrated') });
  assert.deepEqual((await readdir(f.root)).filter(name => name.startsWith('state.before-format-2-')), names);
});

for (const replaced of [false, true]) {
  test(`续做维护：${replaced ? '原子替换后只收尾' : '原子替换前复用所属暂存件和原备份'}`, async t => {
    const f = await fixture(t);
    const operationId = randomUUID();
    const backupName = `state.before-format-2-${operationId}.json`;
    const temporary = join(f.root, `.format-2-${operationId}.tmp`);
    await writeFile(join(f.root, backupName), f.source, { mode: 0o600 });
    await writeFile(f.receiptFile, JSON.stringify({ schema: 1, kind: 'maintenance', operationId,
      identity: sha(f.identity), source: sha(f.source), target: sha(f.target) }), { mode: 0o600 });
    if (replaced) await writeFile(f.stateFile, f.target);
    else await writeFile(temporary, f.target.subarray(0, 17), { mode: 0o600 });
    await f.run({ token: await f.preview() });
    assert.deepEqual(await readFile(f.stateFile), f.target);
    assert.deepEqual(await readFile(join(f.root, backupName)), f.source);
    assert.deepEqual((await readdir(f.root)).filter(name => name.startsWith('state.before-format-2-')), [backupName]);
    await assert.rejects(readFile(f.receiptFile), { code: 'ENOENT' });
    await assert.rejects(readFile(temporary), { code: 'ENOENT' });
  });
}

test('拒绝不对应版本、内部 RC、加载中的服务、占用和未授权残留', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run({}, { ...TOOL, version: '1.2.3-rc.1' }), /内部 RC/);
  await f.install({ version: '1.2.4' });
  await assert.rejects(f.run(), /版本或数据格式不符/);
  await f.install({ piAirDataFormat: 1 });
  await assert.rejects(f.run(), /版本或数据格式不符/);
  await f.install();
  const token = await f.preview();
  f.loaded = true;
  await assert.rejects(f.run({ token }), /停稳/);
  f.loaded = false;
  f.writers = true;
  await assert.rejects(f.run({ token }), /其他 Pi/);
  f.writers = false;
  await mkdir(f.serviceLock);
  await assert.rejects(f.run({ token }), /服务锁/);
  await rm(f.serviceLock, { recursive: true });
  const store = Store.open(f.root);
  try { await assert.rejects(f.run({ token }), /lock_busy/); } finally { store.close(); }
  for (const name of ['state.channel-migration.json', 'lock.db-wal', `.format-2-${randomUUID()}.tmp`]) {
    const path = join(f.root, name);
    await writeFile(path, 'mystery', { mode: 0o600 });
    await assert.rejects(f.run({ token }), /迁移凭据或登记残留/);
    assert.equal(await readFile(path, 'utf8'), 'mystery');
    await rm(path);
  }
  await assert.rejects(f.run({ token, confirm: () => false }), /取消/);
  await assert.rejects(f.run({ token, confirm: async () => {
    await writeFile(f.stateFile, Buffer.concat([f.source, Buffer.from('\n')]));
    return true;
  } }), /已经变化/);
  assert.ok(!(await readdir(f.root)).some(name => name.startsWith('state.before-format-2-')));
});
