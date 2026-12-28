import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { previewChannel } from '../channel-plan.mjs';
import { assembleChannel } from '../lib/channel-plan.mjs';

test('预演针对本地 origin/main，不读取工作区或写入仓库，损坏的发布状态不能变成首次发布', t => {
  const root = mkdtempSync(join(tmpdir(), 'channel-preview-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: {
    HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '',
  } }).trim();
  // 浅检出也只依赖可见的 HEAD 树；测试用仓库只持有本地只读对象引用。
  git('init', '-q', '-b', 'main');
  const objects = git('-C', repo, 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
  const sha = git('-C', repo, 'rev-parse', 'HEAD');
  writeFileSync(join(root, '.git/objects/info/alternates'), `${objects}\n`);
  // alternates 只共享对象，不继承浅检出边界。夹具只承诺 HEAD，不能让祖先检查去读 CI 未拉取的父提交。
  writeFileSync(join(root, '.git/shallow'), `${sha}\n`);
  git('update-ref', 'refs/remotes/origin/main', sha);
  const statePath = join(root, 'state.json');
  const parameterPath = join(root, 'parameters.json');
  writeFileSync(parameterPath, JSON.stringify({ host: 'test-arm64+x64', relay: 'linux-test', pwa: 'test' }));
  writeFileSync(join(root, 'package.json'), 'bad-working-copy');
  const parameters = ['--parameters', parameterPath];
  const run = (...args) => previewChannel([...parameters, ...args], root);
  const first = run('--bootstrap-rc2');
  assert.equal(first.version, '1.0.0-rc.3');
  assert.equal(first.sha, sha);
  const floorPath = join(root, 'floor.json');
  writeFileSync(floorPath, JSON.stringify({ generation: 1, versionWater: { preview: first.version }, highWater: { pwa: 1, host: 1, relay: 1 } }));
  const afterAbandon = run('--bootstrap-rc2', '--floor', floorPath);
  assert.equal(afterAbandon.version, '1.0.0-rc.4');
  assert.equal(afterAbandon.generation, 2);
  assert.equal(afterAbandon.components.host.id, 2);
  const inputs = Object.fromEntries(Object.entries(first.components).map(([name, build]) => [name, build.input]));
  const asset = { sha256: 'a'.repeat(64), bytes: 1 };
  const files = { arm64: asset, x64: asset };
  const peer = { outer: 4, control: 1, session: 2, id: 1 };
  const state = assembleChannel({ state: null, sha, inputs }, first, {
    builds: {
      host: { ...peer, data: 1, payloads: files, input: inputs.host },
      pwa: { ...peer, cache: 1, indexSha256: asset.sha256, input: inputs.pwa },
      relay: { id: 1, outer: 4, imageSha256: asset.sha256, input: inputs.relay },
    },
    download: { host: 1, channel: 'preview', version: first.version, sha, ...files },
  });
  writeFileSync(statePath, JSON.stringify(state));
  const status = git('status', '--short');
  assert.equal(run('--state', statePath).changed, false);
  const stable = run('--state', statePath, '--channel', 'stable', '--promote', '1.0.0-rc.3');
  assert.equal(stable.components.host.action, 'reuse');
  assert.equal(stable.version, '1.0.0');
  assert.equal(git('status', '--short'), status);
  assert.equal(git('show-ref'), `${sha} refs/remotes/origin/main`);
  assert.throws(() => run('--state', statePath, '--bootstrap-rc2'));
  assert.throws(() => run('--state', statePath, '--channel', 'stable', '--promote', '1.0.0-rc.2'));
  const oldDownload = { host: 1, channel: 'preview', ...files };
  writeFileSync(statePath, JSON.stringify({ ...state, catalog: { ...state.catalog, downloads: [oldDownload] } }));
  assert.throws(() => run('--state', statePath), /Invalid release catalog/u);
  for (const invalid of ['null', '{}', 'not-json']) {
    writeFileSync(statePath, invalid);
    assert.throws(() => run('--state', statePath));
  }
});
