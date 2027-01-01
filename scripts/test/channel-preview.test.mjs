import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { previewChannel } from '../channel-plan.mjs';
import { assembleChannel } from '../lib/channel-plan.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'channel-preview-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env }).trim();
  const write = (name, value) => writeFileSync(join(root, name), JSON.stringify(value));
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'older');
  const members = ['host', 'pwa', 'relay', 'packages/protocol'];
  for (const member of members) {
    mkdirSync(join(root, member), { recursive: true });
    write(`${member}/package.json`, { name: member });
  }
  write('package.json', { name: 'fixture', packageManager: 'pnpm@11.20.0' });
  write('pnpm-workspace.yaml', { packages: members });
  write('pnpm-lock.yaml', { lockfileVersion: '9.0', packages: {}, snapshots: {},
    importers: Object.fromEntries(['.', ...members].map(member => [member, {}])) });
  git('add', '.');
  git('commit', '-qm', 'origin');
  const sha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', sha);
  // 浅检出也只依赖当前可见树；不用主仓对象或父提交提供夹具数据。
  writeFileSync(join(root, '.git/shallow'), `${sha}\n`);
  writeFileSync(join(root, 'package.json'), 'bad-package');
  git('commit', '-qam', 'not origin');
  writeFileSync(join(root, 'package.json'), 'bad-working-copy');
  const parameterPath = join(root, 'parameters.json');
  write('parameters.json', { host: 'test-arm64+x64', relay: 'linux-test', pwa: 'test' });
  return { root, env, git, sha, statePath: join(root, 'state.json'), floorPath: join(root, 'floor.json'),
    run: (...args) => previewChannel(['--parameters', parameterPath, ...args], root) };
}

function firstState(first) {
  const { sha } = first;
  const inputs = Object.fromEntries(Object.entries(first.components).map(([name, build]) => [name, build.input]));
  const asset = { sha256: 'a'.repeat(64), bytes: 1 };
  const files = { arm64: asset, x64: asset };
  const peer = { outer: 4, control: 1, session: 2, id: 1 };
  return assembleChannel({ state: null, sha, inputs }, first, {
    builds: {
      host: { ...peer, data: 1, payloads: files, input: inputs.host },
      pwa: { ...peer, cache: 1, indexSha256: asset.sha256, input: inputs.pwa },
      relay: { id: 1, outer: 4, imageSha256: asset.sha256, input: inputs.relay },
    },
    download: { host: 1, channel: 'preview', version: first.version, sha, ...files },
  });
}

test('Preview 针对本地 origin/main，不读取工作区或写入仓库，损坏的状态不能变成首次发布', t => {
  const { git, sha, statePath, floorPath, run } = fixture(t);
  const first = run('--bootstrap-rc2');
  assert.equal(first.version, '1.0.0-rc.3');
  assert.equal(first.sha, sha);
  writeFileSync(floorPath, JSON.stringify({ generation: 1, versionWater: { preview: first.version }, highWater: { pwa: 1, host: 1, relay: 1 } }));
  const afterAbandon = run('--bootstrap-rc2', '--floor', floorPath);
  assert.equal(afterAbandon.version, '1.0.0-rc.4');
  assert.equal(afterAbandon.generation, 2);
  assert.equal(afterAbandon.components.host.id, 2);
  const state = firstState(first);
  writeFileSync(statePath, JSON.stringify(state));
  const status = git('status', '--short');
  assert.equal(run('--state', statePath).changed, false);
  assert.equal(git('status', '--short'), status);
  assert.equal(git('rev-parse', 'refs/remotes/origin/main'), sha);
  assert.throws(() => run('--state', statePath, '--bootstrap-rc2'));
  assert.throws(() => run('--state', statePath, '--promote', first.version));
  const { arm64, x64 } = state.catalog.downloads[0];
  const oldDownload = { host: 1, channel: 'preview', arm64, x64 };
  writeFileSync(statePath, JSON.stringify({ ...state, catalog: { ...state.catalog, downloads: [oldDownload] } }));
  assert.throws(() => run('--state', statePath), /Invalid release catalog/u);
  for (const invalid of ['null', '{}', 'not-json']) {
    writeFileSync(statePath, invalid);
    assert.throws(() => run('--state', statePath));
  }
});

test('Stable 仅用本地状态与水位，不读取构建输入或推定远端资格', t => {
  const { root, env, git, statePath, floorPath, run } = fixture(t);
  const first = run('--bootstrap-rc2');
  const state = firstState(first);
  const snapshot = JSON.stringify(state);
  writeFileSync(statePath, snapshot);
  writeFileSync(floorPath, JSON.stringify({ generation: 2, highWater: state.highWater,
    versionWater: { preview: first.version, stable: '1.0.10' } }));
  git('update-ref', '-d', 'refs/remotes/origin/main');
  const status = git('status', '--short');
  const args = ['--state', statePath, '--channel', 'stable'];
  const request = [...args, '--promote', first.version];
  const plan = previewChannel(request, root);
  assert.equal(plan.mode, 'promote');
  assert.equal(plan.sha, first.sha);
  assert.equal(plan.version, '1.0.0');
  assert.deepEqual(Object.values(plan.components).map(c => [c.action, c.id]), Array(3).fill(['reuse', 1]));
  assert.deepEqual(previewChannel([...request, '--parameters', join(root, 'missing.json')], root), plan);
  const revisedRequest = [...request, '--floor', floorPath];
  const revised = previewChannel(revisedRequest, root);
  assert.equal(revised.version, '1.0.11');
  assert.equal(revised.generation, 3);
  assert.deepEqual(revised.components, plan.components);
  const cli = fileURLToPath(new URL('../channel-plan.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, ...revisedRequest], { cwd: root, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), revised);
  assert.match(result.stderr, /条件预演.*远端.*candidates/u);
  assert.equal(git('status', '--short'), status);
  assert.equal(readFileSync(statePath, 'utf8'), snapshot);
  for (const invalid of [
    args, [...args, '--promote', '1.0.0-rc.2'], [...request, '--bootstrap-rc2'], [...request, '--bump', 'minor'],
    [...request, '--force', 'pwa'], ['--bootstrap-rc2', '--channel', 'stable', '--promote', first.version],
  ]) assert.throws(() => previewChannel(invalid, root));
});
