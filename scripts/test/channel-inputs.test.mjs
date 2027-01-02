import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { componentInputs } from '../lib/channel-inputs.mjs';

const components = ['pwa', 'host', 'relay'];
const parameters = { pwa: 'site', host: 'darwin', relay: 'linux' };
const repo = fileURLToPath(new URL('../../', import.meta.url));
const protocol = 'packages/protocol';
const outer = `${protocol}/src/outer/codec.ts`;
const manifest = (name, extra = {}) => ({ name, scripts: { build: 'build', test: 'run-tests' }, ...extra });
const locked = (version, specifier = version) => ({ version, specifier });
const workspace = { packages: ['pwa', 'host', 'relay', 'packages/*'], catalog: { zod: '1.0.0' } };
const pnpmLink = locked('link:../packages/protocol', 'workspace:*');
const importers = {
  '.': {},
  [protocol]: { dependencies: { zod: locked('1.0.0', 'catalog:') } },
  pwa: {
    dependencies: { '@pi-air/protocol': pnpmLink, pwaUi: locked('1.0.0(react@1.0.0)', '1.0.0') },
    devDependencies: { vite: locked('1.0.0'), vitest: locked('1.0.0') },
  },
  host: {
    dependencies: { hostSdk: locked('1.0.0') },
    devDependencies: { '@pi-air/protocol': pnpmLink, '@pi-air/relay': locked('link:../relay', 'workspace:*') },
  },
  relay: { dependencies: { '@pi-air/protocol': pnpmLink, ws: locked('1.0.0') } },
};
const snapshots = {
  'zod@1.0.0': {}, 'ws@1.0.0': {}, 'react@1.0.0': {}, 'vitest@1.0.0': {}, 'native@1.0.0': {},
  'hostSdk@1.0.0': { optionalDependencies: { native: '1.0.0' } },
  'pwaUi@1.0.0(react@1.0.0)': {},
  'vite@1.0.0': { dependencies: { 'esbuild-compat': 'esbuild@1.0.0' } },
  'esbuild@1.0.0': {},
};
const lockTemplate = {
  lockfileVersion: '9.0', importers, snapshots,
  catalogs: { default: { zod: locked('1.0.0') } },
  packages: Object.fromEntries(Object.keys(snapshots).map((key) => [key.split('(', 1)[0], {
    resolution: { integrity: 'sha512-fixture' },
  }])),
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-air-channel-inputs.'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  mkdirSync(cwd);
  const env = {
    PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: '', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const file = (path) => join(cwd, path);
  function write(path, contents) {
    mkdirSync(dirname(file(path)), { recursive: true });
    writeFileSync(file(path), typeof contents === 'string' ? contents : JSON.stringify(contents));
  }
  function commit() {
    git('add', '-A');
    git('commit', '--allow-empty', '-qm', 'test');
    return git('rev-parse', 'HEAD');
  }
  git('init', '-q', '-b', 'main');
  git('config', 'core.filemode', 'true');
  const lock = structuredClone(lockTemplate);
  const pwa = manifest('pwa', {
    dependencies: { '@pi-air/protocol': 'workspace:*', pwaUi: '1.0.0' },
    devDependencies: { vite: '1.0.0', vitest: '1.0.0' },
  });
  write('pnpm-workspace.yaml', workspace);
  write('pnpm-lock.yaml', lock);
  write('package.json', { name: 'root', packageManager: 'pnpm@11.20.0' });
  write(`${protocol}/package.json`, manifest('@pi-air/protocol', {
    dependencies: { zod: 'catalog:' }, exports: { './outer': './dist/outer/index.js', './control': './dist/control/index.js' },
  }));
  write('pwa/package.json', pwa);
  write('host/package.json', manifest('host', {
    dependencies: { hostSdk: '1.0.0' }, devDependencies: { '@pi-air/protocol': 'workspace:*', '@pi-air/relay': 'workspace:*' },
  }));
  write('relay/package.json', manifest('relay', { dependencies: { '@pi-air/protocol': 'workspace:*', ws: '1.0.0' } }));
  write(outer, 'source');
  write('host/src/main.ts', 'source');
  write('relay/src/main.ts', 'source');
  write('pwa/public/logo.svg', '<svg/>');
  const initial = commit();
  const input = (sha = commit(), options = {}) => componentInputs({ cwd, sha, parameters, ...options });
  return { file, git, write, commit, initial, input, lock, pwa, cwd };
}

function changed(before, after, expected) {
  assert.deepEqual(components.filter((component) => before[component] !== after[component]), expected);
}

test('已提交累计树包含模式、改名和删除；提取历史时忽略工作区、索引、HEAD 和 refs/replace', (t) => {
  const f = fixture(t);
  const a = f.input(f.initial);
  chmodSync(f.file(outer), 0o755);
  const mode = f.input();
  changed(a, mode, components);
  const renamed = `${protocol}/src/outer/更新.ts`;
  renameSync(f.file(outer), f.file(renamed));
  const move = f.input();
  changed(mode, move, components);
  rmSync(f.file(renamed));
  const drop = f.input();
  changed(move, drop, components);
  f.write('pwa/src/index.ts', 'new production input');
  const next = f.commit();
  changed(drop, f.input(next), ['pwa']);
  f.git('replace', f.initial, next);
  f.write('pwa/src/index.ts', 'staged');
  f.git('add', '--', 'pwa/src/index.ts');
  f.write('pnpm-lock.yaml', 'uncommitted garbage');
  assert.deepEqual(f.input(f.initial), a);
  changed(a, f.input(next), components);
});

test('协议子路径、Host 随包手册与安装器、组件构建脚本和排除边界', (t) => {
  const f = fixture(t);
  let previous = f.input(f.initial);
  for (const [path, expected] of [
    [`${protocol}/src/control/index.ts`, ['pwa', 'host']],
    [`${protocol}/src/session/index.ts`, ['pwa', 'host']],
    [`${protocol}/src/release/catalog.ts`, ['pwa', 'host']],
    [`${protocol}/src/encoding.ts`, components],
    [`${protocol}/src/constants.ts`, ['pwa', 'host']],
    ['relay/src/new.ts', ['relay']],
    ['relay/Dockerfile', ['relay']],
    ['host/README.md', ['host']],
    ['host/docs/安装 指南.md', ['host']],
    ['host/scripts/build-package.mjs', ['host']],
    ['host/macos/PiAirHost.swift', ['host']],
    ['host/macos/Info.plist', ['host']],
    ['pwa/public/app-icon-512.png', ['pwa', 'host']],
    ['scripts/lib/air-mac.mjs', ['host']],
    ['scripts/lib/release-host.mjs', ['host']],
    ['scripts/lib/air-rc-bundle.mjs', ['host']],
    ['scripts/install.command', ['host']],
    ['scripts/install-air.mjs', ['host']],
    ['scripts/air-mac-install.md', ['host']],
    ['scripts/lib/channel-mac-runtime.mjs', ['host']],
    ['scripts/lib/channel-mac-bundle.mjs', ['host']],
    ['scripts/lib/channel-mac-format.mjs', ['host']],
    ['scripts/lib/channel-mac-probe.mjs', ['host']],
    ['scripts/lib/channel-mac-deps.mjs', ['host']],
    ['scripts/lib/channel-mac-fetch.mjs', ['host']],
    ['scripts/lib/channel-mac-search.mjs', ['host']],
    ['scripts/channel-install-licenses/search/rg/COPYING', ['host']],
    ['scripts/channel-install-licenses/search/fd/LICENSE-APACHE', ['host']],
    ['scripts/test/channel-mac-search.test.mjs', []],
    ['scripts/channel-install.command', ['host']],
    ['scripts/channel-install-pack.mjs', ['host']],
    ['pwa/src/release/repository.ts', ['pwa']],
    ['pwa/scripts/pwa-routing.mjs', ['pwa']],
    ['pwa/scripts/startup-images.mjs', ['pwa']],
    ['pwa/src/docs/library.ts', ['pwa']],
    ['host/src/docs-renderer.ts', ['host']],
    ['pwa/src/recordings/asset.ts', ['pwa']],
    ['relay/src/recordings-budget.ts', ['relay']],
    ['pwa/src/docs/README.md', []],
    ['pwa/src/main.browser.test.tsx', []],
    ['pwa/scripts/render-brand-icons.mjs', []],
    ['pwa/vitest.config.ts', []],
    ['pwa/test/screenshots/startup.png', []],
    ['pwa/nginx.conf.template', []],
    ['docs/ROADMAP.md', []],
    ['docs/assets/pwa-scenes/session.png', []],
    ['scripts/channel-publish.mjs', []],
    ['scripts/lib/channel-inputs.mjs', components],
    ['scripts/lib/channel-lock.mjs', components],
    ['.node-version', components],
  ]) {
    f.write(path, 'change');
    const next = f.input();
    changed(previous, next, expected);
    previous = next;
  }
  const protocolPackage = manifest('@pi-air/protocol', {
    dependencies: { zod: 'catalog:' }, exports: {
      './outer': './dist/outer/index.js', './control': './dist/control/index.js', './release': './dist/release/index.js',
    },
  });
  f.write(`${protocol}/package.json`, protocolPackage);
  changed(previous, f.input(), ['pwa', 'host']);
});

test('锁 v9 只覆盖所达 importer、optional/peer/alias、目录与安装配置', (t) => {
  const f = fixture(t);
  let previous = f.input(f.initial);
  function lockChange(expected) {
    f.write('pnpm-lock.yaml', f.lock);
    const next = f.input();
    changed(previous, next, expected);
    previous = next;
  }
  for (const [id, expected] of [
    ['native@1.0.0', ['host']], ['react@1.0.0', ['pwa']], ['esbuild@1.0.0', ['pwa']],
    ['ws@1.0.0', ['relay']], ['vitest@1.0.0', []], ['zod@1.0.0', components],
  ]) {
    f.lock.packages[id].resolution.integrity += '-changed';
    lockChange(expected);
  }
  f.lock.snapshots['relay-test-only@1.0.0'] = {};
  lockChange([]);
  f.pwa.scripts.test = 'new unrelated tests';
  f.write('pwa/package.json', f.pwa);
  changed(previous, f.input(), []);
  f.write('pnpm-workspace.yaml', { ...workspace, allowBuilds: { native: true } });
  const builds = f.input();
  changed(previous, builds, ['host']);
  f.write('pnpm-workspace.yaml', { ...workspace, allowBuilds: { native: true }, overrides: { ws: '^1.0.0' } });
  const overrides = f.input();
  changed(builds, overrides, ['relay']);
  f.write('pnpm-workspace.yaml', { ...workspace, catalog: { zod: '^1.0.0' }, allowBuilds: { native: true }, overrides: { ws: '^1.0.0' } });
  f.lock.catalogs.default.zod.specifier = '^1.0.0';
  f.write('pnpm-lock.yaml', f.lock);
  changed(overrides, f.input(), components);
});

test('严格参数、完整 commit ID 和只读实际 HEAD', (t) => {
  const f = fixture(t);
  const before = f.input(f.initial);
  for (const component of components) {
    const after = f.input(f.initial, { parameters: { ...parameters, [component]: 'new environment' } });
    changed(before, after, [component]);
  }
  for (const invalid of [{}, { pwa: 'only' }, { ...parameters, pwa: ' ' }, { ...parameters, host: null }, { ...parameters, id: '1' }]) {
    assert.throws(() => f.input(f.initial, { parameters: invalid }), /parameters/u);
  }
  f.git('tag', '-a', 'fixture', '-m', 'not a commit object');
  for (const sha of [f.initial.slice(0, 7), `${f.initial}\n`, f.initial.toUpperCase(), 'HEAD',
    f.git('rev-parse', 'HEAD^{tree}'), f.git('rev-parse', 'fixture'), f.git('rev-parse', `HEAD:${outer}`)]) {
    assert.throws(() => f.input(sha), /SHA|不是提交/u);
  }
  const head = execFileSync('git', ['--no-replace-objects', 'rev-parse', '--verify', 'HEAD'], {
    cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
  const pinned = componentInputs({ cwd: repo, sha: head, parameters });
  assert.deepEqual(Object.keys(pinned), components);
  for (const hash of Object.values(pinned)) assert.match(hash, /^[a-f0-9]{64}$/u);
  assert.deepEqual(componentInputs({ cwd: join(repo, 'scripts'), sha: head, parameters }), pinned);
});

test('拒绝不安全 Git 路径与模式，以及无法解释的锁和 workspace 输入', (t) => {
  const f = fixture(t);
  f.write('docs/uneven\nname.md', 'ordinary content');
  assert.throws(() => f.input(), /路径|记录/u);
  rmSync(f.file('docs/uneven\nname.md'));
  symlinkSync('package.json', f.file('pwa/public/unsafe'));
  assert.throws(() => f.input(), /危险模式/u);
  rmSync(f.file('pwa/public/unsafe'));
  f.write('.pnpmfile.cjs', 'module.exports = {}');
  assert.throws(() => f.input(), /pnpm hook/u);
  rmSync(f.file('.pnpmfile.cjs'));
  delete f.lock.snapshots['esbuild@1.0.0'];
  f.write('pnpm-lock.yaml', f.lock);
  assert.throws(() => f.input(), /lock.snapshots\/esbuild@1.0.0/u);
  f.write('pnpm-lock.yaml', { ...lockTemplate, newFormat: 'unrecognized' });
  assert.throws(() => f.input(), /不支持/u);
  f.write('pnpm-lock.yaml', { ...lockTemplate, lockfileVersion: '10.0' });
  assert.throws(() => f.input(), /v9.0/u);
  f.write('pnpm-lock.yaml', lockTemplate);
  f.write('pnpm-workspace.yaml', { ...workspace, patchedDependencies: { 'native@1.0.0': 'patches/native.patch' } });
  assert.throws(() => f.input(), /不支持/u);
});
