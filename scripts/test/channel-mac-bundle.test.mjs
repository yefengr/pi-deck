import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { wrapMacCore } from '../lib/channel-mac-bundle.mjs';
import { CLI, cliScript, fileSummary, indexFiles, INSTALL_FILES, NODE, readManifest, SEARCH_LICENSES, SITE, verifyApp, WORKER } from '../lib/channel-mac-format.mjs';
import { APP_MEMBERS, LAUNCHER } from '../lib/channel-mac-launcher.mjs';
import { targetContext } from '../channel-install.mjs';

const runtimeFixture = { verifySignature() {} };
function files(t, { legacy = false, data = 2, native = false } = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "mac 'zip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, 'app');
  const core = { schema: 1, data, build: 18, site: SITE, arch: process.arch };
  for (const path of [NODE, CLI, WORKER, 'host/package.json', 'host/LICENSE', 'host/Pi-LICENSE', 'runtime/LICENSE']) {
    mkdirSync(dirname(join(app, path)), { recursive: true });
    const content = path === 'host/package.json' ? JSON.stringify({ name: '@yefengr/pi-air', piAirBuild: core.build,
      ...(data === 2 && { piAirDataFormat: data }) }) : path;
    writeFileSync(join(app, path), content, { mode: path === NODE ? 0o700 : 0o600 });
  }
  for (const path of SEARCH_LICENSES) {
    mkdirSync(join(app, dirname(path)), { recursive: true });
    writeFileSync(join(app, path), path, { mode: 0o600 });
  }
  if (native) for (const [name, executable] of APP_MEMBERS) {
    mkdirSync(dirname(join(app, name)), { recursive: true, mode: 0o700 });
    writeFileSync(join(app, name), name, { mode: executable ? 0o700 : 0o600 });
  }
  const scripts = INSTALL_FILES.filter(name => (native || !name.endsWith('-launcher.mjs')) && (!legacy || !/mac-(search|fetch)/u.test(name)));
  const installer = scripts.map(name => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `fixture ${name}`, { mode: name === 'install.command' ? 0o700 : 0o600 });
    return [name, fileSummary(path).sha256];
  });
  const index = join(app, 'files.json');
  let entries = indexFiles(app);
  if (legacy) {
    rmSync(join(app, 'host/licenses'), { recursive: true });
    entries = entries.filter(([path]) => !path.startsWith('host/licenses/'));
  }
  writeFileSync(index, JSON.stringify({ core: native ? { ...core, launcher: LAUNCHER } : core, installer, app: entries }), { mode: 0o600 });
  const manifest = { ...core, files: fileSummary(index).sha256, channel: 'preview' };
  return { dir, app, manifest, scripts };
}

test('同一核心 ZIP 可确定性生成两个渠道包，拒绝错构建、摘要、架构及覆盖已有输出', t => {
  const { dir, manifest, scripts } = files(t);
  const source = join(dir, 'core.zip');
  execFileSync('/usr/bin/zip', ['-q', '-X', '-r', '-D', source, 'app', ...scripts], { cwd: dir });
  const expected = fileSummary(source);
  const base = { source, expected, arch: process.arch, channel: 'preview', version: '1.0.0-rc.10', build: 18, data: 2 };
  const output = join(dir, 'one.zip');
  for (const wrong of [{ arch: 'other' }, { build: 2 }, { data: 1 }, { data: undefined }, { channel: 'rc' }, { version: '1.0.0' }, { version: undefined }, { expected: { ...expected, bytes: 1 } },
    { expected: { ...expected, sha256: '1'.repeat(64) } }]) assert.throws(() => wrapMacCore({ ...base, ...wrong, output }));
  const first = wrapMacCore({ ...base, output });
  assert.throws(() => wrapMacCore({ ...base, output }), { code: 'EEXIST' });
  assert.deepEqual(wrapMacCore({ ...base, output: join(dir, 'two.zip') }), first);
  const stable = join(dir, 'stable.zip');
  assert.notDeepEqual(wrapMacCore({ ...base, channel: 'stable', version: '1.0.0', output: stable }), first);
  assert.deepEqual(fileSummary(source), expected);
  for (const [file, channel] of [[stable, 'stable'], [output, 'preview']]) {
    const target = join(dir, channel);
    execFileSync('/usr/bin/unzip', ['-qq', file, '-d', target]);
    assert.deepEqual(verifyApp(join(target, 'app')), { ...manifest, channel });
    assert.throws(() => verifyApp(join(target, 'app'), undefined, true), /缺少正式应用入口/u);
  }
});

for (const legacy of [false, true]) test(`格式 1 核心原样换渠道，${legacy ? '不新增旧安装器不接受的显示文件' : '有显示文件也不能作为新版安装源'}`, t => {
  const { dir, manifest, scripts } = files(t, { legacy, data: 1 });
  const source = join(dir, 'legacy-core.zip');
  execFileSync('/usr/bin/zip', ['-q', '-X', '-r', '-D', source, 'app', ...scripts], { cwd: dir });
  const expected = fileSummary(source);
  const output = join(dir, 'stable.zip');
  wrapMacCore({ source, expected, build: manifest.build, data: manifest.data,
    arch: manifest.arch, channel: 'stable', version: '1.0.0', output });
  assert.deepEqual(fileSummary(source), expected);
  const list = zip => execFileSync('/usr/bin/unzip', ['-Z1', zip], { encoding: 'utf8' }).trimEnd().split('\n');
  assert.deepEqual(list(output), [...list(source), 'app/manifest.json', ...(legacy ? [] : ['host-release.json'])]);
  const payload = zip => execFileSync('/usr/bin/unzip', ['-p', zip, ...list(source).filter(name => !name.endsWith('/'))]);
  assert.deepEqual(payload(output), payload(source));
  const target = join(dir, 'legacy');
  execFileSync('/usr/bin/unzip', ['-qq', output, '-d', target]);
  const app = join(target, 'app');
  const installed = { ...manifest, channel: 'stable' };
  assert.deepEqual(readManifest(app), installed);
  if (!legacy) assert.deepEqual(verifyApp(app, installed), installed);
  assert.throws(() => verifyApp(app, undefined, true), /数据格式不兼容/u);
});

test('离线包不跟随链接或目录外读取，识别文件内容、权限与外层脚本篡改', t => {
  const { app, dir, manifest } = files(t, { native: true });
  const path = join(app, 'manifest.json');
  const read = () => verifyApp(app, manifest, true, runtimeFixture);
  for (const item of [{ site: 'https://example.com' }, { relay: 'wss://example.com' }, { data: 3 }, { channel: 'stable' },
    { schema: 2 }, { files: '0'.repeat(64) }, { arch: 'other' }, { build: 0 }]) {
    writeFileSync(path, JSON.stringify({ ...manifest, ...item }));
    assert.throws(read);
  }
  writeFileSync(path, JSON.stringify(manifest));
  const release = { version: '1.0.0-rc.10', build: manifest.build, arch: manifest.arch, channel: manifest.channel };
  const metadata = join(dir, 'host-release.json');
  assert.throws(read);
  symlinkSync(path, metadata);
  assert.throws(read);
  rmSync(metadata);
  for (const bad of [{ version: '1.0.0' }, { version: '1.0.0-rc.01' }, { version: '1.0.0-rc.9007199254740992' },
    { arch: 'other' }, { build: 19 }, { channel: 'stable' }, { extra: 'unused' }]) {
    writeFileSync(metadata, JSON.stringify({ ...release, ...bad }));
    assert.throws(read);
  }
  writeFileSync(metadata, JSON.stringify(release).padEnd(2048));
  assert.throws(read);
  writeFileSync(metadata, JSON.stringify(release));
  writeFileSync(join(dir, '.DS_Store'), 'finder');
  writeFileSync(join(dir, 'lib/.DS_Store'), 'finder');
  for (const name of ['host/LICENSE', 'host/Pi-LICENSE', 'runtime/LICENSE']) {
    rmSync(join(app, name));
    assert.throws(() => indexFiles(app));
    writeFileSync(join(app, name), name);
  }
  assert.deepEqual(read(), manifest);
  const extra = join(app, 'host/unused.js');
  for (const make of [() => linkSync(join(app, CLI), extra), () => symlinkSync(dir, extra), () => writeFileSync(extra, '')]) {
    make();
    assert.throws(read);
    rmSync(extra);
  }
  chmodSync(join(app, NODE), 0o600);
  assert.throws(read);
  chmodSync(join(app, NODE), 0o700);
  writeFileSync(join(app, WORKER), 'edited');
  assert.throws(read);
  writeFileSync(join(app, WORKER), WORKER);
  mkdirSync(join(app, 'runtime/search'));
  assert.throws(() => indexFiles(app));
  rmSync(join(app, 'runtime/search'), { recursive: true });
  for (const name of SEARCH_LICENSES) {
    const file = join(app, name);
    rmSync(file);
    assert.throws(() => indexFiles(app));
    writeFileSync(file, 'modified license', { mode: 0o600 });
    assert.throws(read);
    writeFileSync(file, name);
    chmodSync(file, 0o700);
    assert.throws(() => indexFiles(app));
    chmodSync(file, 0o600);
    assert.deepEqual(read(), manifest);
  }
  writeFileSync(join(dir, 'install.command'), 'edited');
  assert.throws(read);
  assert.deepEqual(verifyApp(app, manifest, false, runtimeFixture), manifest);
});

test('文件摘要重算后仍拒绝内外数据格式冲突，或实际 Host 包声明缺失、不符', t => {
  const { app, manifest, dir } = files(t, { native: true });
  const indexPath = join(app, 'files.json');
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  const put = value => {
    writeFileSync(indexPath, JSON.stringify(value));
    writeFileSync(join(app, 'manifest.json'), JSON.stringify({ ...manifest, files: fileSummary(indexPath).sha256 }));
  };
  const { build, arch, channel } = manifest;
  writeFileSync(join(dir, 'host-release.json'), JSON.stringify({ build, arch, channel, version: '1.0.0-rc.10' }));
  put({ ...index, core: { ...index.core, data: 1 } });
  assert.throws(() => verifyApp(app, undefined, true));
  for (const piAirDataFormat of [undefined, 1, 3, '2']) {
    writeFileSync(join(app, 'host/package.json'), JSON.stringify({ name: '@yefengr/pi-air', piAirBuild: build, piAirDataFormat }));
    put({ ...index, app: indexFiles(app) });
    assert.throws(() => verifyApp(app, undefined, true, runtimeFixture), /Host 包的构建或数据格式声明不符/u);
  }
});

test('固定入口保留空格、单引号和参数边界，安装上下文拒绝 sudo、定制 Node 和受管进程', t => {
  const { app, dir } = files(t);
  const path = join(dir, 'cli');
  writeFileSync(path, cliScript(dir), { mode: 0o700 });
  writeFileSync(join(app, NODE), '#!/bin/sh\nprintf "%s\\n" "$@"\n');
  const args = ['--help', 'a b', '$(exit 99)', "'quoted'"];
  assert.equal(execFileSync(path, args, { env: { PATH: '' }, encoding: 'utf8' }), ['--no-warnings', join(app, CLI), ...args, ''].join('\n'));
  const env = { HOME: dir };
  const runtime = { env, platform: 'darwin', tty: true, uid: process.getuid(), home: () => dir, version: 'v24.22.3', node: join(app, NODE) };
  assert.equal(targetContext(runtime, dir).root, join(dir, '.pi-air/host'));
  for (const bad of [{ tty: false }, { uid: 0 }, { platform: 'linux' }, { node: process.execPath }, { version: 'v24.22.2' },
    ...['NODE_OPTIONS', 'PI_AIR_DATA_ROOT', 'PI_CODING_AGENT_DIR', 'PI_SESSION_ID', 'PI_DECK_HOST'].map(key => ({ env: { ...env, [key]: 'x' } }))]) {
    assert.throws(() => targetContext({ ...runtime, ...bad }, dir));
  }
  assert.match(readFileSync(path, 'utf8'), /exec .*--no-warnings/u);
});
