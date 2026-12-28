import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { stageHost } from '../lib/channel-mac-deps.mjs';

const TUI = '@earendil-works/pi-tui';
const CLI = 'dist/packed/cli/main.js';
const WORKER = 'dist/packed/worker/main.js';
const cpu = { arm64: 0x0100000c, x64: 0x01000007 };
const nativePath = (arch) => `native/darwin/prebuilds/darwin-${arch}/darwin-platform.node`;

function thin(arch) {
  const binary = Buffer.alloc(32);
  binary.writeUInt32LE(0xfeedfacf);
  binary.writeUInt32LE(cpu[arch], 4);
  binary.writeUInt32LE(8, 12);
  return binary;
}

function fixture(t, dependencies = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pi-air-mac-deps.'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const store = join(repo, 'node_modules', '.pnpm');
  const host = join(repo, 'host');
  const target = join(root, 'core', 'app', 'host');
  mkdirSync(dirname(target), { recursive: true });
  const write = (path, value) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  const lock = { lockfileVersion: '9.0', importers: { host: { dependencies: {} } }, packages: {}, snapshots: {} };
  const save = () => {
    write(join(repo, 'pnpm-lock.yaml'), lock);
    write(join(store, 'lock.yaml'), lock);
  };
  const install = (modules, name, pack, record, manifest) => {
    const path = join(modules, name);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(pack.path, path, 'dir');
    if (!pack.version || manifest && !manifest.dependencies?.[name]) return;
    const version = pack.name === name ? pack.version : `${pack.name}@${pack.version}`;
    record.dependencies[name] = manifest ? { specifier: manifest.dependencies[name], version } : version;
    save();
  };
  const create = (path, manifest, code) => {
    write(join(path, 'package.json'), manifest);
    write(join(path, 'index.js'), code ?? `module.exports = ${JSON.stringify(manifest.version)}`);
  };
  const snapshot = (name, version, props = {}, code) => {
    const modules = join(store, `${name.replace('/', '+')}@${version}`, 'node_modules');
    const path = join(modules, name);
    create(path, { name, version, ...props }, code);
    const key = `${name}@${version}`;
    const record = { dependencies: {} };
    lock.packages[key] = { resolution: { integrity: 'sha512-fixture' } };
    lock.snapshots[key] = record;
    save();
    return { path, name, version, link: (key, pack) => {
      install(modules, key, pack, record);
      if (props.optionalDependencies?.[key]) {
        (record.optionalDependencies ??= {})[key] = record.dependencies[key];
        delete record.dependencies[key];
        save();
      }
    } };
  };
  const workspace = (name, directory, props = {}, code) => {
    const path = join(repo, 'packages', directory);
    create(path, { name, version: '1.0.0', files: ['index.js'], ...props }, code);
    const record = { dependencies: {} };
    lock.importers[`packages/${directory}`] = record;
    return { path, name, version: `link:../packages/${directory}`,
      link: (key, pack) => install(join(path, 'node_modules'), key, pack, record, props) };
  };
  save();
  write(join(repo, 'LICENSE'), 'Host license\n');
  write(join(host, 'package.json'), {
    name: '@yefengr/pi-air', version: '1.0.0', type: 'module', files: [CLI, WORKER, 'docs/*.md'],
    dependencies, devDependencies: { rolldown: '1.0.0' },
  });
  write(join(host, CLI), '#!/usr/bin/env node\n');
  chmodSync(join(host, CLI), 0o755);
  write(join(host, WORKER), 'export {};\n');
  write(join(host, 'README.md'), 'Host handbook\n');
  write(join(host, 'docs/start.md'), 'Start here\n');
  write(join(host, 'docs/private.txt'), 'not in package files\n');
  write(join(host, 'dist/daemon/main.js'), 'not a bundled entry\n');
  write(join(host, 'src/main.ts'), 'source only\n');
  write(join(host, '.npmrc'), 'private registry\n');
  const stage = (arch = 'arm64') => stageHost({ repo, target, arch });
  return { root, repo, store, host, target, write, snapshot, workspace, stage,
    link: (key, pack) => install(join(host, 'node_modules'), key, pack, lock.importers.host, { dependencies }) };
}

function assertOrdinaryTree(path) {
  for (const leaf of readdirSync(path)) {
    const file = join(path, leaf);
    const stat = lstatSync(file);
    if (stat.isDirectory()) assertOrdinaryTree(file);
    else {
      assert.ok(stat.isFile(), file);
      assert.equal(stat.nlink, 1, file);
    }
  }
}

test('按已安装快照保留 peer、optional、共享实例与嵌套冲突，实体化 workspace 和循环', async (t) => {
  const f = fixture(t, { left: '1.0.0', right: '1.0.0', shared: '1.0.0', '@local/client': 'workspace:*' });
  const shared = f.snapshot('shared', '1.0.0', {}, 'module.exports = {}');
  const repeat1 = f.snapshot('repeat', '1.0.0');
  const repeat2 = f.snapshot('repeat', '2.0.0');
  const injected = f.snapshot('snapshot-peer', '1.0.0');
  const optional = f.snapshot('platform-extra', '1.0.0', { os: ['darwin'], cpu: ['arm64'] });
  const alias = f.snapshot('@scope/actual', '1.0.0');
  const left = f.snapshot('left', '1.0.0', {
    dependencies: { repeat: '1.0.0', alias: 'npm:@scope/actual@1.0.0' }, peerDependencies: { shared: '*' },
    peerDependenciesMeta: { 'snapshot-peer': { optional: true } },
  }, 'module.exports = [require("repeat"), require("shared"), require("snapshot-peer"), require("alias"), () => require("right")]');
  const right = f.snapshot('right', '1.0.0', {
    dependencies: { left: '1.0.0', repeat: '2.0.0', shared: '1.0.0' },
    optionalDependencies: { 'platform-extra': '1.0.0', 'not-installed': '1.0.0' },
    peerDependencies: { 'missing-peer': '*' }, peerDependenciesMeta: { 'missing-peer': { optional: true } },
  }, 'module.exports = [require("repeat"), require("shared"), require("platform-extra"), require("left")]');
  const work = f.workspace('@local/client', 'client', { dependencies: { shared: '1.0.0' } }, 'module.exports = require("shared")');
  left.link('repeat', repeat1);
  left.link('shared', shared);
  left.link('snapshot-peer', injected);
  left.link('alias', alias);
  left.link('right', right);
  right.link('left', left);
  right.link('repeat', repeat2);
  right.link('shared', shared);
  right.link('platform-extra', optional);
  work.link('shared', shared);
  const dev = f.snapshot('rolldown', '1.0.0');
  work.link('rolldown', dev);
  f.link('rolldown', dev);
  f.link('shared', shared);
  f.link('left', left);
  f.link('right', right);
  f.link('@local/client', work);
  f.write(join(work.path, 'src/internal.js'), 'workspace unpublished material');
  f.write(join(left.path, '.npmrc'), 'a local path that must not be copied');
  f.write(join(left.path, '.env.local'), 'secret');
  f.write(join(left.path, 'internal/utils/env.mjs'), 'export const ready = true;');
  f.write(join(left.path, 'internal/utils/env.js'), 'exports.ready = true;');
  f.write(join(left.path, 'global-pnpmfile.cjs'), 'hooks');
  f.write(join(left.path, 'node_modules/.bin/npm'), 'development shim');
  f.write(join(left.path, 'LICENSE'), 'dependency license\n');
  f.write(join(left.path, '.manifest.json'), '{"kept":true}');
  f.write(join(left.path, 'dist/babel.cjs'), 'module.exports = 1');
  f.write(join(left.path, 'runtime-data.json'), '{"kept":true}');
  linkSync(join(left.path, 'runtime-data.json'), join(left.path, 'runtime-data-copy.json'));
  assert.equal(lstatSync(join(left.path, 'runtime-data.json')).nlink, 2);

  await f.stage();
  const require = createRequire(join(f.target, CLI));
  const l = require('left'), r = require('right');
  assert.deepEqual(l.slice(0, 4), ['1.0.0', require('shared'), '1.0.0', '1.0.0']);
  assert.equal(l[1], require('shared'));
  assert.equal(l[4](), r);
  assert.deepEqual(r.slice(0, 3), ['2.0.0', require('shared'), '1.0.0']);
  assert.equal(r[3], l);
  assert.equal(require('@local/client'), require('shared'));
  assert.equal(require('left/internal/utils/env.js').ready, true);
  assert.equal(require('left/internal/utils/env.mjs').ready, true);
  assertOrdinaryTree(f.target);
  for (const leaf of ['.npmrc', 'docs/private.txt', 'dist/daemon/main.js', 'src', 'node_modules/rolldown', 'node_modules/@local/client/src',
    'node_modules/not-installed', 'node_modules/missing-peer', 'node_modules/left/.npmrc', 'node_modules/left/.env.local',
    'node_modules/left/global-pnpmfile.cjs', 'node_modules/left/node_modules/.bin']) assert.ok(!existsSync(join(f.target, leaf)), leaf);
  assert.equal(readFileSync(join(f.target, 'node_modules/left/LICENSE'), 'utf8'), 'dependency license\n');
  assert.ok(existsSync(join(f.target, 'node_modules/left/.manifest.json')));
  assert.ok(existsSync(join(f.target, 'node_modules/left/dist/babel.cjs')));
  assert.equal(readFileSync(join(f.target, 'LICENSE'), 'utf8'), 'Host license\n');
  assert.equal(readFileSync(join(f.target, 'docs/start.md'), 'utf8'), 'Start here\n');
  assert.ok(existsSync(join(f.target, WORKER)));
  assert.equal(lstatSync(join(f.target, CLI)).mode & 0o777, 0o755);
});

for (const arch of ['arm64', 'x64']) for (const hasNative of [true, false]) {
  test(`darwin-${arch}：来源${hasNative ? '有' : '无'} TUI native 均只保留 TUI JS 等其余内容，并过滤不匹配的可选包`, async (t) => {
    const f = fixture(t, { [TUI]: '1.10.0', sdk: '1.10.0' });
    const tui = f.snapshot(TUI, '1.10.0');
    const sdk = f.snapshot('sdk', '1.10.0', { optionalDependencies: { linux: '1.0.0' } });
    sdk.link('linux', f.snapshot('linux', '1.0.0', { os: ['linux'] }));
    f.link('sdk', sdk);
    f.link(TUI, tui);
    f.write(join(tui.path, 'LICENSE'), 'Pi TUI license\n');
    if (hasNative) {
      for (const candidate of ['arm64', 'x64']) f.write(join(tui.path, nativePath(candidate)), thin(candidate));
      f.write(join(tui.path, 'native/linux/irrelevant.node'), 'ELF');
    }
    await f.stage(arch);
    const stagedTui = join(f.target, 'node_modules', TUI);
    const require = createRequire(join(f.target, CLI));
    assert.equal(require(TUI), '1.10.0');
    assert.equal(require('sdk'), '1.10.0');
    assert.deepEqual(JSON.parse(readFileSync(join(stagedTui, 'package.json'), 'utf8')), { name: TUI, version: '1.10.0' });
    assert.equal(readFileSync(join(stagedTui, 'LICENSE'), 'utf8'), 'Pi TUI license\n');
    assert.equal(existsSync(join(stagedTui, 'native')), false);
    assert.equal(existsSync(join(f.target, 'node_modules/linux')), false);
  });
}

test('其他依赖的原生模块架构错误时拒绝并清理本次目录，正确时照常打包', async (t) => {
  const name = 'native-extra';
  const f = fixture(t, { [name]: '1.0.0' });
  const addon = f.snapshot(name, '1.0.0');
  f.link(name, addon);
  const path = 'native/addon.node';
  f.write(join(addon.path, path), thin('arm64'));
  await assert.rejects(f.stage('x64'), /native-extra 的原生模块不是 darwin-x64/u);
  assert.equal(existsSync(f.target), false);
  f.write(join(addon.path, path), thin('x64'));
  await f.stage('x64');
  assert.deepEqual(readFileSync(join(f.target, 'node_modules', name, path)), thin('x64'));
});

test('冻结锁不匹配、必需依赖缺失、工作区外链和包内文件软链均失败', async (t) => {
  const f = fixture(t, { sdk: '1.10.0' });
  f.write(join(f.store, 'lock.yaml'), 'other lock');
  await assert.rejects(f.stage(), /锁文件不一致/u);
  f.write(join(f.store, 'lock.yaml'), readFileSync(join(f.repo, 'pnpm-lock.yaml')));
  await assert.rejects(f.stage(), /缺少必需依赖 sdk/u);
  const external = join(f.root, 'external');
  mkdirSync(external);
  f.link('sdk', { path: external });
  await assert.rejects(f.stage(), /工作区之外/u);
  rmSync(join(f.host, 'node_modules/sdk'));
  const sdk = f.snapshot('sdk', '1.10.0');
  f.link('sdk', sdk);
  symlinkSync(join(f.repo, 'LICENSE'), join(sdk.path, 'external.txt'));
  await assert.rejects(f.stage(), /发布内容含链接/u);
  assert.equal(existsSync(f.target), false);
});

test('必需 peer 不从开发期 pnpm 公共提升目录补齐', async (t) => {
  const f = fixture(t, { sdk: '1.10.0' });
  const sdk = f.snapshot('sdk', '1.10.0', { peerDependencies: { peer: '*' } });
  const peer = f.snapshot('peer', '1.0.0');
  f.link('sdk', sdk);
  mkdirSync(join(f.store, 'node_modules'));
  symlinkSync(peer.path, join(f.store, 'node_modules', 'peer'), 'dir');
  await assert.rejects(f.stage(), /sdk 缺少必需依赖 peer/u);
  assert.equal(existsSync(f.target), false);
});

test('两份 lock 一致时仍拒绝 Host 和传递依赖链接到另一条锁定版本', async t => {
  const f = fixture(t, { sdk: '1.0.0', other: '1.0.0' });
  const sdk = f.snapshot('sdk', '1.0.0', { dependencies: { child: '1.0.0' } });
  const other = f.snapshot('other', '1.0.0', { dependencies: { child: '2.0.0' } });
  const child = f.snapshot('child', '1.0.0');
  const different = f.snapshot('child', '2.0.0');
  sdk.link('child', child);
  other.link('child', different);
  f.link('sdk', sdk);
  f.link('other', other);
  const link = join(dirname(sdk.path), 'child');
  rmSync(link);
  symlinkSync(different.path, link, 'dir');
  await assert.rejects(f.stage(), /child 的实际版本与锁文件不一致/u);
  rmSync(link);
  symlinkSync(child.path, link, 'dir');
  f.write(join(sdk.path, 'package.json'), { name: 'sdk', version: '1.0.1', dependencies: { child: '1.0.0' } });
  await assert.rejects(f.stage(), /sdk 的实际版本与锁文件不一致/u);
  assert.equal(existsSync(f.target), false);
});

test('已有目标不覆盖、不删除', async (t) => {
  const f = fixture(t);
  f.write(join(f.target, 'marker'), 'existing');
  await assert.rejects(f.stage(), { code: 'EEXIST' });
  assert.equal(readFileSync(join(f.target, 'marker'), 'utf8'), 'existing');
});
