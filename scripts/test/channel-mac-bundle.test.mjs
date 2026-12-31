import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { wrapMacCore } from '../lib/channel-mac-bundle.mjs';
import { CLI, cliScript, fileSummary, indexFiles, INSTALL_FILES, NODE, readManifest, SEARCH_LICENSES, SITE, verifyApp, WORKER } from '../lib/channel-mac-format.mjs';
import { targetContext } from '../channel-install.mjs';

function files(t, legacy = false) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "mac 'zip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, 'app');
  for (const path of [NODE, CLI, WORKER, 'host/package.json', 'host/LICENSE', 'host/Pi-LICENSE', 'runtime/LICENSE']) {
    mkdirSync(dirname(join(app, path)), { recursive: true });
    writeFileSync(join(app, path), path, { mode: path === NODE ? 0o700 : 0o600 });
  }
  for (const path of SEARCH_LICENSES) {
    mkdirSync(join(app, dirname(path)), { recursive: true });
    writeFileSync(join(app, path), path, { mode: 0o600 });
  }
  const installer = INSTALL_FILES.map(name => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `fixture ${name}`);
    return [name, fileSummary(path).sha256];
  });
  const core = { schema: 1, data: 1, build: 18, site: SITE, arch: process.arch };
  const index = join(app, 'files.json');
  let entries = indexFiles(app);
  if (legacy) {
    rmSync(join(app, 'host/licenses'), { recursive: true });
    entries = entries.filter(([path]) => !path.startsWith('host/licenses/'));
    installer.splice(installer.findIndex(([name]) => name === 'lib/channel-mac-search.mjs'), 1);
  }
  writeFileSync(index, JSON.stringify({ core, installer, app: entries }));
  const manifest = { ...core, files: fileSummary(index).sha256, channel: 'preview' };
  return { dir, app, manifest };
}

test('同一核心 ZIP 可确定性生成两个渠道包，拒绝错构建、摘要、架构及覆盖已有输出', t => {
  const { dir, manifest } = files(t);
  const source = join(dir, 'core.zip');
  execFileSync('/usr/bin/zip', ['-q', '-X', '-r', source, 'app', ...INSTALL_FILES], { cwd: dir });
  const expected = fileSummary(source);
  const base = { source, expected, arch: process.arch, channel: 'preview', version: '1.0.0-rc.10', build: 18 };
  const output = join(dir, 'one.zip');
  for (const wrong of [{ arch: 'other' }, { build: 2 }, { channel: 'rc' }, { version: '1.0.0' }, { version: undefined }, { expected: { ...expected, bytes: 1 } },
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
    assert.deepEqual(verifyApp(join(target, 'app'), undefined, true), { ...manifest, channel });
  }
});

test('旧核心仍可原样换渠道，但不能作为新版安装源；旧的已装清单仍可识别', t => {
  const { dir, manifest } = files(t, true);
  const source = join(dir, 'legacy-core.zip');
  execFileSync('/usr/bin/zip', ['-q', '-X', '-r', source, 'app', ...INSTALL_FILES], { cwd: dir });
  const expected = fileSummary(source);
  const output = join(dir, 'stable.zip');
  wrapMacCore({ source, expected, build: manifest.build, arch: manifest.arch, channel: 'stable', version: '1.0.0', output });
  assert.deepEqual(fileSummary(source), expected);
  const list = zip => execFileSync('/usr/bin/unzip', ['-Z1', zip], { encoding: 'utf8' }).trimEnd().split('\n');
  assert.deepEqual(list(output), [...list(source), 'app/manifest.json']);
  const payload = zip => execFileSync('/usr/bin/unzip', ['-p', zip, ...list(source).filter(name => !name.endsWith('/'))]);
  assert.deepEqual(payload(output), payload(source));
  const target = join(dir, 'legacy');
  execFileSync('/usr/bin/unzip', ['-qq', output, '-d', target]);
  const app = join(target, 'app');
  assert.deepEqual(readManifest(app), { ...manifest, channel: 'stable' });
  assert.throws(() => verifyApp(app, undefined, true));
});

test('离线包不跟随链接或目录外读取，识别文件内容、权限与外层脚本篡改', t => {
  const { app, dir, manifest } = files(t);
  const path = join(app, 'manifest.json');
  const read = () => verifyApp(app, manifest, true);
  for (const item of [{ site: 'https://example.com' }, { relay: 'wss://example.com' }, { data: 2 }, { channel: 'stable' },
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
  assert.deepEqual(verifyApp(app, manifest), manifest);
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
