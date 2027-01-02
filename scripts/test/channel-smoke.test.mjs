import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileSummary, NODE } from '../lib/channel-mac-format.mjs';
import { INFO } from '../lib/channel-mac-launcher.mjs';
import { smokePromotion } from '../lib/channel-smoke.mjs';
import { alternate, buildFixture, fakeMac, fixture, put, routeHooks } from './channel-smoke-fixture.mjs';

for (const format of ['native', 'current', 'rc10', 'rc9', 'rc3']) {
  test(`实际双架构 ZIP 与核心还原，${format} 仅本机架构在隔离目录使用候选选路`, async t => {
    const f = fixture(t);
    const input = buildFixture(f, format);
    const hooks = routeHooks(input.catalog);
    const adapter = fakeMac(f, hooks);
    const receipt = await smokePromotion(input, adapter);
    await hooks.done();
    assert.deepEqual(receipt, { arch: process.arch, download: input.download, payloads: input.payloads });
    assert.deepEqual(adapter.calls, ['init', 'service install', 'service start', 'status', 'service status',
      'service stop', 'service uninstall', 'service status']);
    for (const arch of [process.arch, alternate]) assert.deepEqual(fileSummary(input.files[arch]), input.download[arch]);
    assert.equal(existsSync(f.marker), false);
    assert.equal(lstatSync(join(f.proofDir, 'smoke.lock')).mode & 0o777, 0o600);
  });
}

test('非本机架构也须核对核心、Mach-O、索引、清单、文件权限与实物，任何不符都不能执行', async t => {
  const f = fixture(t);
  const adapter = fakeMac(f);
  for (const change of [
    ({ app }) => { app[0][2] = 'f'.repeat(64); },
    ({ installer }) => { installer[0][1] = '0'.repeat(64); },
    ({ cwd }) => chmodSync(join(cwd, 'install.command'), 0o600),
    ({ cwd }) => chmodSync(join(cwd, 'app', NODE), 0o600),
    ({ cwd, binary, app }) => {
      const node = join(cwd, 'app', NODE);
      writeFileSync(node, binary(process.arch));
      app.find(([path]) => path === NODE)[2] = fileSummary(node).sha256;
    },
    ({ cwd }) => {
      const path = join(cwd, 'app/host/empty');
      rmSync(path);
      symlinkSync('other file', path);
    },
    ({ members, cwd }) => { put(join(cwd, 'unlisted'), 'extra'); members.push('unlisted'); },
    ({ members, cwd }) => { put(join(cwd, '../outside'), 'escape'); members.push('../outside'); },
  ]) await assert.rejects(smokePromotion(buildFixture(f, 'current', change), adapter), /双架构/u);
  for (const alter of [
    input => { input.download[alternate].bytes++; },
    input => { input.payloads[alternate].sha256 = '1'.repeat(64); },
    input => {
      const file = input.files[alternate];
      execFileSync('/usr/bin/zip', ['-qd', file, 'host-release.json'], { cwd: dirname(file) });
      input.download[alternate] = fileSummary(file);
    },
    input => {
      const file = input.files[alternate];
      put(join(dirname(file), 'host-release.json'), JSON.stringify({ version: '1.2.1', channel: 'stable', build: 37, arch: alternate }));
      execFileSync('/usr/bin/zip', ['-qX', file, 'host-release.json'], { cwd: dirname(file) });
      input.download[alternate] = fileSummary(file);
    },
  ]) {
    const input = buildFixture(f);
    alter(input);
    await assert.rejects(smokePromotion(input, adapter), /双架构/u);
  }
  assert.deepEqual(adapter.calls, []);
  assert.equal(existsSync(f.marker), false);
});

test('M8 还原实物后验签，索引、发布包和核心摘要都匹配也不能运行签名失效的原生包', { skip: process.platform !== 'darwin' && '真实 codesign' }, async t => {
  const f = fixture(t);
  const input = buildFixture(f, 'native', ({ cwd, app }) => {
    const file = join(cwd, 'app', INFO);
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text.replace('</dict>', '<key>FixtureChange</key><true/>\n</dict>'));
    app.find(([name]) => name === INFO)[2] = fileSummary(file).sha256;
  });
  const adapter = fakeMac(f);
  await assert.rejects(smokePromotion(input, adapter), /双架构/u);
  assert.deepEqual(adapter.calls, []);
  assert.equal(existsSync(f.marker), false);
});

test('拒绝错渠道/承载/载荷及错误选路，不把 relay_online 当做条件，失败也清理', async t => {
  const f = fixture(t);
  const input = buildFixture(f);
  const hooks = routeHooks(input.catalog, { channel: 'preview' });
  const adapter = fakeMac(f, hooks);
  for (const patch of [{ channel: 'preview' }, { version: '1.2.1' }, { sha: 'a'.repeat(40) }]) {
    await assert.rejects(smokePromotion({ ...input, download: { ...input.download, ...patch } }, adapter), /候选目录/u);
  }
  await assert.rejects(smokePromotion({ ...input, payloads: {} }, adapter), /候选目录/u);
  assert.deepEqual(adapter.calls, []);
  await assert.rejects(smokePromotion(input, adapter), /选路/u);
  await hooks.done();
  assert.deepEqual(adapter.calls.slice(-3), ['service stop', 'service uninstall', 'service status']);
  assert.equal(existsSync(f.marker), false);
});
