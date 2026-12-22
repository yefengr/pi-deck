import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoSource = fileURLToPath(new URL('../..', import.meta.url));
const mockPath = fileURLToPath(new URL('./host-release-command-mock.mjs', import.meta.url));
const productionScripts = [
  'host/scripts/publish-npm.sh',
  'scripts/host-github-release.sh',
  'scripts/lib/host-release-common.sh',
];
const nullSha = '0'.repeat(40);
const oidcEnv = {
  GITHUB_ACTIONS: 'true',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example.invalid',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fake-oidc',
};
const tarballMarker = 'oidc-release';
const expectedIntegrity = `sha512-${createHash('sha512')
  .update(`mock tarball bytes for @yefengr/pi-deck ${tarballMarker}`).digest('base64')}`;
const registryMetadata = { name: '@yefengr/pi-deck', version: '2.0.0', dist: { integrity: expectedIntegrity } };
const realGitPath = (() => {
  const result = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' });
  assert.equal(result.status, 0, 'git must be available for the Host release tests');
  return result.stdout.trim();
})();

function fixture(t, { version = '2.0.0' } = {}) {
  const root = mkdtempSync(join(realpathSync(process.platform === 'darwin' ? '/tmp' : tmpdir()), 'deck-host-release-test.'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  const tmp = join(root, 'tmp');
  mkdirSync(repo);
  mkdirSync(bin);
  mkdirSync(tmp);
  for (const script of productionScripts) {
    const target = join(repo, script);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(repoSource, script), target);
  }
  const manifest = join(repo, 'host/package.json');
  const writeManifest = (next) => writeFileSync(manifest, `${JSON.stringify({ name: '@yefengr/pi-deck', version: next }, null, 2)}\n`);
  writeManifest(version);
  // 隔离用户与系统 git 配置，避免 fixture 的 init/config/commit 受 hooks、签名或全局设置影响。
  const gitEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: tmp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig-global'),
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = (gitArgs, options = {}) => {
    const result = spawnSync('git', gitArgs, { cwd: repo, encoding: 'utf8', env: gitEnv, ...options });
    assert.equal(result.status, 0, `git ${gitArgs.join(' ')} failed:\n${result.stderr}`);
    return result.stdout.trim();
  };
  git(['init', '-q']);
  git(['config', 'user.name', 'Host Release Test']);
  git(['config', 'user.email', 'host-release@example.invalid']);
  const commit = (message) => {
    git(['add', '-A']);
    git(['commit', '-q', '-m', message]);
    return git(['rev-parse', 'HEAD']);
  };
  const initial = commit('release');
  git(['update-ref', 'refs/remotes/origin/main', initial]);
  // origin 指向不存在的本地路径：即使 mock 漏拦某条命令，也不会写出仓库。
  git(['remote', 'add', 'origin', join(root, 'forbidden-origin.git')]);
  const statePath = join(root, 'remote-tags.json');
  writeFileSync(statePath, JSON.stringify({ tags: {} }));
  const callsPath = join(root, 'calls.jsonl');
  writeFileSync(callsPath, '');
  for (const tool of ['npm', 'pnpm', 'curl', 'gh', 'git', 'node', 'sleep']) {
    writeFileSync(join(bin, tool), `#!/bin/bash\nexec "$MOCK_NODE" "$MOCK_FIXTURE" ${tool} "$@"\n`, { mode: 0o700 });
  }
  const remoteState = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const f = {
    root, repo, bin, tmp,
    head: () => git(['rev-parse', 'HEAD']),
    revParse: (ref) => git(['rev-parse', ref]),
    git,
    commitVersion(next) {
      writeManifest(next);
      return commit(`release ${next}`);
    },
    commitFile(name, content) {
      writeFileSync(join(repo, name), content);
      return commit(`add ${name}`);
    },
    sideCommit: () => git(['commit-tree', git(['rev-parse', 'HEAD^{tree}']), '-p', 'HEAD', '-m', 'side']),
    remoteState,
    setRemoteTag(tag, object, commitSha) {
      const state = remoteState();
      state.tags[`refs/tags/${tag}`] = { object, commit: commitSha };
      writeFileSync(statePath, JSON.stringify(state));
    },
    clearRemoteTags() {
      writeFileSync(statePath, JSON.stringify({ tags: {} }));
    },
    localTag(tag) {
      const result = spawnSync(realGitPath, ['cat-file', '-t', `refs/tags/${tag}`], { cwd: repo, encoding: 'utf8', env: gitEnv });
      return result.status === 0 ? result.stdout.trim() : null;
    },
    calls: () => readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    run(script, args = [], env = {}) {
      writeFileSync(callsPath, '');
      const result = spawnSync('bash', [join(repo, script), ...args], {
        cwd: repo,
        encoding: 'utf8',
        timeout: 30000,
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: root,
          TMPDIR: tmp,
          MOCK_ROOT: root,
          MOCK_NODE: process.execPath,
          MOCK_FIXTURE: mockPath,
          MOCK_GIT: realGitPath,
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: join(root, 'gitconfig-global'),
          ...env,
        },
      });
      assert.ifError(result.error);
      return { ...result, output: result.stdout + result.stderr, calls: f.calls() };
    },
  };
  return f;
}

const callsOf = (calls, tool) => calls.filter((entry) => entry.tool === tool);
const packageCalls = (calls) => callsOf(calls, 'npm').filter(({ args }) => args[0] !== '--version');
const gitCalls = (calls, command) => callsOf(calls, 'git').filter(({ args }) => args[0] === command);
const metadataCalls = (calls) => callsOf(calls, 'curl').filter(({ output }) => output !== '/dev/null');
const releaseCreates = (calls) => callsOf(calls, 'gh').filter(({ args }) => args[0] === 'release' && args[1] === 'create');

function assertNoTagOrRelease(f, { calls }, label) {
  assert.deepEqual(gitCalls(calls, 'push'), [], label);
  assert.deepEqual(releaseCreates(calls), [], label);
  assert.equal(f.localTag('host-v2.0.0'), null, label);
  assert.deepEqual(f.remoteState(), { tags: {} }, label);
}

test('decide skips a push that kept the Host version before touching the registry', (t) => {
  const f = fixture(t);
  const before = f.head();
  f.commitFile('NOTES.md', 'unrelated change\n');
  const outputFile = join(f.root, 'gh-output');
  writeFileSync(outputFile, '');
  const result = f.run('scripts/host-github-release.sh', ['decide', 'push', before], { GITHUB_OUTPUT: outputFile });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Host 版本仍为 2\.0\.0，跳过。/);
  assert.deepEqual(callsOf(result.calls, 'curl'), []);
  assert.equal(readFileSync(outputFile, 'utf8'), 'version=2.0.0\nrelease=false\n');
});

test('decide allows direct publishing only for a 404 registry response', (t) => {
  const f = fixture(t, { version: '1.0.0' });
  const before = f.head();
  f.commitVersion('2.0.0');
  const outputFile = join(f.root, 'gh-output');
  const summaryFile = join(f.root, 'gh-summary');
  writeFileSync(outputFile, '');
  writeFileSync(summaryFile, '');
  const missing = f.run('scripts/host-github-release.sh', ['decide', 'push', before], {
    GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: summaryFile, MOCK_REGISTRY: '404',
  });
  assert.equal(missing.status, 0, missing.output);
  assert.match(missing.output, /尚未上线，可以直接发布/);
  assert.equal(readFileSync(outputFile, 'utf8'), 'version=2.0.0\nrelease=true\n');
  assert.match(readFileSync(summaryFile, 'utf8'), /尚未上线/);
  assert.equal(callsOf(missing.calls, 'curl')[0].args.at(-1), 'https://registry.npmjs.org/@yefengr%2fpi-deck/2.0.0');

  writeFileSync(outputFile, '');
  const published = f.run('scripts/host-github-release.sh', ['decide', 'workflow_dispatch'], {
    GITHUB_OUTPUT: outputFile, MOCK_REGISTRY: '200',
  });
  assert.equal(published.status, 0, published.output);
  assert.match(published.output, /已在 npm 上，跳过/);
  assert.equal(readFileSync(outputFile, 'utf8'), 'version=2.0.0\nrelease=false\n');

  for (const [mode, pattern] of [
    ['500', /无法确认 @yefengr\/pi-deck@2\.0\.0 的 npm 状态（HTTP 500）/],
    ['network', /查询 npm registry 失败/],
  ]) {
    const failed = f.run('scripts/host-github-release.sh', ['decide', 'workflow_dispatch'], { MOCK_REGISTRY: mode });
    assert.equal(failed.status, 1, mode);
    assert.match(failed.output, pattern);
  }
});

test('decide treats a fresh branch push as a new version and rejects malformed events', (t) => {
  const f = fixture(t);
  const outputFile = join(f.root, 'gh-output');
  writeFileSync(outputFile, '');
  const fresh = f.run('scripts/host-github-release.sh', ['decide', 'push', nullSha], {
    GITHUB_OUTPUT: outputFile, MOCK_REGISTRY: '404',
  });
  assert.equal(fresh.status, 0, fresh.output);
  assert.match(fresh.output, /尚未上线，可以直接发布/);
  assert.equal(readFileSync(outputFile, 'utf8'), 'version=2.0.0\nrelease=true\n');

  const malformed = f.run('scripts/host-github-release.sh', ['decide', 'push', 'not-a-sha'], { MOCK_REGISTRY: '404' });
  assert.equal(malformed.status, 1);
  assert.match(malformed.output, /缺少有效的 push before SHA/);
  assert.deepEqual(callsOf(malformed.calls, 'curl'), []);

  const unknownEvent = f.run('scripts/host-github-release.sh', ['decide', 'tag'], { MOCK_REGISTRY: '404' });
  assert.equal(unknownEvent.status, 1);
  assert.match(unknownEvent.output, /不支持的发布事件：tag/);
  assert.deepEqual(callsOf(unknownEvent.calls, 'curl'), []);

  const usage = f.run('scripts/host-github-release.sh', ['decide'], { MOCK_REGISTRY: '404' });
  assert.equal(usage.status, 1);
  assert.match(usage.output, /用法：bash scripts\/host-github-release\.sh/);
});

test('publish refuses an already published version and gates the offline switch to dry runs', (t) => {
  const f = fixture(t);
  const published = f.run('host/scripts/publish-npm.sh', ['--dry-run'], { MOCK_REGISTRY: '200' });
  assert.equal(published.status, 1);
  assert.match(published.output, /已在 npm 上；不能复用已发布版本/);
  assert.deepEqual(callsOf(published.calls, 'pnpm'), []);

  const offline = f.run('host/scripts/publish-npm.sh', ['--dry-run'], { SKIP_REGISTRY_CHECK: '1' });
  assert.equal(offline.status, 0, offline.output);
  assert.deepEqual(callsOf(offline.calls, 'curl'), []);
  assert.match(offline.output, /离线干跑：跳过 npm registry 查询。/);
  assert.match(offline.output, /干跑完成：不会上传/);
  assert.deepEqual(packageCalls(offline.calls), []);

  const leaked = f.run('host/scripts/publish-npm.sh', [], { SKIP_REGISTRY_CHECK: '1' });
  assert.equal(leaked.status, 1);
  assert.match(leaked.output, /SKIP_REGISTRY_CHECK=1 只能用于 --dry-run/);
  assert.deepEqual(callsOf(leaked.calls, 'pnpm'), []);

  const usage = f.run('host/scripts/publish-npm.sh', ['--nope']);
  assert.equal(usage.status, 1);
  assert.match(usage.output, /用法：bash host\/scripts\/publish-npm\.sh/);
});

test('stage publishing requires npm >= 11.15.0', (t) => {
  const f = fixture(t);
  for (const npmVersion of ['10.24.0', '11.14.0', '12.0.0-beta.1']) {
    const result = f.run('host/scripts/publish-npm.sh', ['--stage', '--dry-run'], {
      SKIP_REGISTRY_CHECK: '1', MOCK_NPM_VERSION: npmVersion,
    });
    assert.equal(result.status, 1, npmVersion);
    assert.match(result.output, /--stage 需要 npm >= 11\.15\.0/);
    assert.deepEqual(callsOf(result.calls, 'pnpm'), []);
  }

  const accepted = f.run('host/scripts/publish-npm.sh', ['--stage', '--dry-run'], {
    SKIP_REGISTRY_CHECK: '1', MOCK_NPM_VERSION: '11.15.0',
  });
  assert.equal(accepted.status, 0, accepted.output);
  assert.match(accepted.output, /^mode=npm stage publish$/m);

  const plain = f.run('host/scripts/publish-npm.sh', ['--dry-run'], {
    SKIP_REGISTRY_CHECK: '1', MOCK_NPM_VERSION: '10.24.0',
  });
  assert.equal(plain.status, 0, plain.output);
  assert.match(plain.output, /^mode=npm publish$/m);
  assert.deepEqual(packageCalls(plain.calls), []);
});

test('dry run packs, smokes and reports the tarball without uploading', (t) => {
  const f = fixture(t);
  const token = 'fake-token-value-123';
  const outputFile = join(f.root, 'gh-output');
  writeFileSync(outputFile, '');
  const result = f.run('host/scripts/publish-npm.sh', ['--dry-run', '--prefetch'], {
    SKIP_REGISTRY_CHECK: '1', NPM_TOKEN: token, MOCK_TARBALL_MARKER: 'dry-run', GITHUB_OUTPUT: outputFile,
  });
  assert.equal(readFileSync(outputFile, 'utf8'), '');
  assert.equal(result.status, 0, result.output);
  const packCalls = callsOf(result.calls, 'pnpm');
  assert.deepEqual(packCalls.map(({ filter, args }) => [filter, args[0]]), [
    ['@pi-deck/protocol', 'build'],
    ['@pi-deck/relay', 'build'],
    ['@yefengr/pi-deck', 'typecheck'],
    ['@yefengr/pi-deck', 'build'],
    ['@yefengr/pi-deck', 'test'],
    ['@yefengr/pi-deck', 'pack'],
  ]);
  for (const call of packCalls) assert.equal(call.tokenSet, false, 'NPM_TOKEN must not reach the build');
  const pack = packCalls.at(-1);
  const smoke = callsOf(result.calls, 'node').find(({ kind }) => kind === 'smoke');
  assert.ok(smoke);
  assert.equal(smoke.tokenSet, false, 'NPM_TOKEN must not reach the packed smoke');
  assert.ok(smoke.bytes > 0);
  assert.equal(smoke.sha256, pack.archive.sha256);
  assert.deepEqual(smoke.args.slice(1), [pack.archive.path, '--prefetch']);
  assert.match(result.output, /^package=@yefengr\/pi-deck$/m);
  assert.match(result.output, /^version=2\.0\.0$/m);
  assert.match(result.output, /^tarball=pi-deck-2\.0\.0\.tgz$/m);
  assert.match(result.output, new RegExp(`^sha256=${smoke.sha256}$`, 'm'));
  assert.equal(result.output.includes(token), false);
  assert.deepEqual(packageCalls(result.calls), []);
  assert.equal(existsSync(dirname(pack.archive.path)), false, 'scratch directory must be cleaned after exit');
  assert.deepEqual(readdirSync(f.tmp).filter((name) => name.startsWith('pi-deck-npm.')), []);

  const plain = f.run('host/scripts/publish-npm.sh', ['--dry-run'], { SKIP_REGISTRY_CHECK: '1' });
  assert.equal(plain.status, 0, plain.output);
  const plainSmoke = callsOf(plain.calls, 'node').find(({ kind }) => kind === 'smoke');
  assert.deepEqual(plainSmoke.args.slice(2), []);
});

test('publish refuses tarballs that change or fail during the packed smoke check', (t) => {
  const f = fixture(t);
  const drift = f.run('host/scripts/publish-npm.sh', ['--dry-run'], {
    SKIP_REGISTRY_CHECK: '1', MOCK_SMOKE_MUTATE: '1',
  });
  assert.equal(drift.status, 1);
  assert.match(drift.output, /tarball 在冒烟期间发生变化；拒绝上传/);
  assert.deepEqual(packageCalls(drift.calls), []);
  const driftPack = callsOf(drift.calls, 'pnpm').at(-1);
  assert.equal(existsSync(dirname(driftPack.archive.path)), false);

  const failed = f.run('host/scripts/publish-npm.sh', ['--dry-run'], {
    SKIP_REGISTRY_CHECK: '1', MOCK_SMOKE_FAIL: '1',
  });
  assert.equal(failed.status, 1);
  assert.match(failed.output, /mock packed smoke failure/);
  assert.deepEqual(packageCalls(failed.calls), []);
});

test('publish keeps the token behind a literal npmrc placeholder and cleans up', (t) => {
  const f = fixture(t);
  const token = 'fake-token-value-123';
  const result = f.run('host/scripts/publish-npm.sh', ['--stage'], {
    MOCK_REGISTRY: '404', NPM_TOKEN: token,
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example.invalid', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fake-oidc',
  });
  assert.equal(result.status, 0, result.output);
  const pack = callsOf(result.calls, 'pnpm').at(-1);
  const smoke = callsOf(result.calls, 'node').find(({ kind }) => kind === 'smoke');
  const publish = packageCalls(result.calls).find(({ args }) => args[0] === 'stage');
  assert.ok(publish);
  assert.equal(callsOf(result.calls, 'npm').length, 2);
  assert.deepEqual(publish.args.slice(0, 3), ['stage', 'publish', pack.archive.path]);
  assert.ok(publish.args.includes('--access') && publish.args.includes('public'));
  assert.equal(publish.args[publish.args.indexOf('--registry') + 1], 'https://registry.npmjs.org');
  assert.equal(publish.cwd, dirname(pack.archive.path));
  assert.notEqual(publish.cwd, f.repo);
  assert.equal(publish.tokenSet, true);
  assert.equal(publish.oidcSet, true);
  assert.ok(callsOf(result.calls, 'pnpm').every(({ oidcSet }) => !oidcSet));
  assert.equal(smoke.oidcSet, false);
  assert.equal(pack.archive.sha256, smoke.sha256);
  assert.equal(publish.archive.sha256, smoke.sha256);
  assert.equal(publish.npmrc.mode, 0o600);
  assert.equal(publish.npmrc.placeholderOnly, true);
  assert.equal(result.output.includes(token), false);
  assert.match(result.output, /^mode=npm stage publish$/m);
  assert.equal(existsSync(dirname(pack.archive.path)), false);
  assert.deepEqual(readdirSync(f.tmp).filter((name) => name.startsWith('pi-deck-npm.')), []);

  const outputFile = join(f.root, 'gh-output');
  writeFileSync(outputFile, '');
  const stagedPrefetch = f.run('host/scripts/publish-npm.sh', ['--stage', '--prefetch'], {
    MOCK_REGISTRY: '404', NPM_TOKEN: token, GITHUB_OUTPUT: outputFile,
  });
  assert.equal(stagedPrefetch.status, 0, stagedPrefetch.output);
  assert.equal(packageCalls(stagedPrefetch.calls)[0].tokenSet, true);
  assert.equal(readFileSync(outputFile, 'utf8'), '');

  const anonymous = f.run('host/scripts/publish-npm.sh', [], { MOCK_REGISTRY: '404' });
  assert.equal(anonymous.status, 0, anonymous.output);
  const plain = packageCalls(anonymous.calls).find(({ args }) => args[0] === 'publish');
  assert.ok(plain);
  assert.equal(plain.tokenSet, false);
  assert.equal(plain.npmrc, null);
  assert.deepEqual(plain.args.slice(0, 2), ['publish', callsOf(anonymous.calls, 'pnpm').at(-1).archive.path]);

  writeFileSync(join(f.repo, 'dirty.txt'), 'untracked\n');
  const dirty = f.run('host/scripts/publish-npm.sh', [], { MOCK_REGISTRY: '404' });
  assert.equal(dirty.status, 1);
  assert.match(dirty.output, /工作树不干净/);
  assert.deepEqual(callsOf(dirty.calls, 'curl'), []);
  rmSync(join(f.repo, 'dirty.txt'));
});

test('prefetched publish uses Actions OIDC only for the smoke-verified tarball and emits its integrity', (t) => {
  const f = fixture(t);
  const outputFile = join(f.root, 'gh-output');
  writeFileSync(outputFile, '');
  const env = { ...oidcEnv, GITHUB_OUTPUT: outputFile, MOCK_TARBALL_MARKER: tarballMarker };
  const result = f.run('host/scripts/publish-npm.sh', ['--prefetch'], env);
  assert.equal(result.status, 0, result.output);
  const builds = callsOf(result.calls, 'pnpm');
  const pack = builds.at(-1);
  const smoke = callsOf(result.calls, 'node').find(({ kind }) => kind === 'smoke');
  const uploads = packageCalls(result.calls);
  assert.ok(smoke);
  assert.equal(uploads.length, 1);
  const [publish] = uploads;
  assert.deepEqual(publish.args.slice(0, 2), ['publish', pack.archive.path]);
  assert.equal(publish.args[publish.args.indexOf('--access') + 1], 'public');
  assert.equal(publish.args[publish.args.indexOf('--registry') + 1], 'https://registry.npmjs.org');
  assert.equal(publish.actionsOidcSet, true);
  assert.equal(publish.tokenSet, false);
  assert.equal(publish.npmrc, null);
  assert.deepEqual(smoke.args.slice(1), [pack.archive.path, '--prefetch']);
  for (const call of [...builds, smoke]) {
    assert.equal(call.tokenSet, false);
    assert.equal(call.oidcSet, false);
  }
  assert.equal(pack.archive.sha256, smoke.sha256);
  assert.equal(publish.archive.sha256, smoke.sha256);
  assert.ok(result.calls.indexOf(smoke) < result.calls.indexOf(publish));
  assert.equal(readFileSync(outputFile, 'utf8'), `integrity=${expectedIntegrity}\n`);

  writeFileSync(outputFile, '');
  const failed = f.run('host/scripts/publish-npm.sh', ['--prefetch'], { ...env, MOCK_NPM_FAIL: '1' });
  assert.equal(failed.status, 1, failed.output);
  assert.match(failed.output, /mock npm publish failure/);
  assert.deepEqual(packageCalls(failed.calls).map(({ args }) => args[0]), ['publish']);
  assert.equal(readFileSync(outputFile, 'utf8'), '');
});

test('finalize retries an npm 404, tags the verified commit and immediately creates one release', (t) => {
  const f = fixture(t);
  const sha = f.head();
  const main = f.commitFile('NOTES.md', 'main moved after the Host release commit\n');
  f.git(['update-ref', 'refs/remotes/origin/main', main]);
  const args = ['finalize', registryMetadata.version, sha, expectedIntegrity];
  const env = { MOCK_REGISTRY_METADATA: JSON.stringify(registryMetadata) };
  const created = f.run('scripts/host-github-release.sh', args, { ...env, MOCK_REGISTRY: '404,200' });
  assert.equal(created.status, 0, created.output);
  const steps = [
    ...metadataCalls(created.calls), ...callsOf(created.calls, 'sleep'),
    ...gitCalls(created.calls, 'push'), ...releaseCreates(created.calls),
  ].sort((a, b) => created.calls.indexOf(a) - created.calls.indexOf(b));
  assert.deepEqual(steps.map(({ tool, status }) => status ?? tool), ['404', 'sleep', '200', 'git', 'gh']);
  assert.equal(f.localTag('host-v2.0.0'), 'tag');
  assert.equal(f.revParse('refs/tags/host-v2.0.0^{commit}'), sha);
  assert.equal(f.remoteState().tags['refs/tags/host-v2.0.0'].commit, sha);
  const [create] = releaseCreates(created.calls);
  assert.deepEqual(create.args.slice(0, 5), ['release', 'create', 'host-v2.0.0', '--repo', 'yefengr/pi-deck']);
  assert.ok(create.args.includes('--verify-tag'));
  assert.ok(create.args.includes('--latest'));
  assert.deepEqual(f.remoteState().releases, ['host-v2.0.0']);

  const retried = f.run('scripts/host-github-release.sh', args, { ...env, MOCK_REGISTRY: '200' });
  assert.equal(retried.status, 0, retried.output);
  assert.deepEqual(metadataCalls(retried.calls).map(({ status }) => status), ['200']);
  assert.deepEqual(gitCalls(retried.calls, 'push'), []);
  assert.equal(callsOf(retried.calls, 'gh').filter(({ args }) => args[0] === 'api').length, 1);
  assert.deepEqual(releaseCreates(retried.calls), []);
  assert.deepEqual(callsOf(retried.calls, 'sleep'), []);
});

test('finalize retries a failed Release without re-tagging or marking an older checkout as Latest', (t) => {
  const f = fixture(t);
  const sha = f.head();
  const args = ['finalize', registryMetadata.version, sha, expectedIntegrity];
  const env = { MOCK_REGISTRY: '200', MOCK_REGISTRY_METADATA: JSON.stringify(registryMetadata) };
  const failed = f.run('scripts/host-github-release.sh', args, { ...env, MOCK_GH_CREATE_FAIL: '1' });
  assert.equal(failed.status, 1, failed.output);
  assert.match(failed.output, /gh: release create failed/);
  assert.equal(f.remoteState().tags['refs/tags/host-v2.0.0'].commit, sha);

  // Actions 重试时检出原发包提交，但远端 main 已升版。
  f.git(['update-ref', 'refs/remotes/origin/main', f.commitVersion('2.0.1')]);
  f.git(['checkout', '--detach', sha]);
  const retried = f.run('scripts/host-github-release.sh', args, env);
  assert.equal(retried.status, 0, retried.output);
  assert.deepEqual(gitCalls(retried.calls, 'push'), []);
  const [create] = releaseCreates(retried.calls);
  assert.ok(create.args.includes('--latest=false'));
  assert.ok(!create.args.includes('--latest'));
});

test('finalize fails closed on registry errors and when the npm version never appears', (t) => {
  const f = fixture(t);
  const args = ['finalize', registryMetadata.version, f.head(), expectedIntegrity];
  for (const status of ['500', 'network', '404']) {
    const result = f.run('scripts/host-github-release.sh', args, {
      MOCK_REGISTRY: status, MOCK_REGISTRY_METADATA: JSON.stringify(registryMetadata),
    });
    assert.equal(result.status, 1, `${status}: ${result.output}`);
    const queries = metadataCalls(result.calls).map((call) => call.status);
    const waits = callsOf(result.calls, 'sleep');
    if (status === '404') {
      assert.ok(queries.length > 1 && queries.every((value) => value === '404'));
      assert.equal(waits.length, queries.length - 1);
    } else {
      assert.deepEqual(queries, [status]);
      assert.deepEqual(waits, []);
    }
    assertNoTagOrRelease(f, result, status);
  }
});

test('finalize rejects 200 metadata that does not identify the exact published package', (t) => {
  const f = fixture(t);
  const args = ['finalize', registryMetadata.version, f.head(), expectedIntegrity];
  const otherIntegrity = `sha512-${createHash('sha512').update('different tarball bytes').digest('base64')}`;
  const cases = [
    ['package name', JSON.stringify({ ...registryMetadata, name: '@yefengr/other' })],
    ['version', JSON.stringify({ ...registryMetadata, version: '2.0.1' })],
    ['digest', JSON.stringify({ ...registryMetadata, dist: { integrity: otherIntegrity } })],
    ['missing integrity', JSON.stringify({ ...registryMetadata, dist: {} })],
    ['malformed JSON', '{'],
  ];
  for (const [label, metadata] of cases) {
    const result = f.run('scripts/host-github-release.sh', args, { MOCK_REGISTRY: '200', MOCK_REGISTRY_METADATA: metadata });
    assert.equal(result.status, 1, `${label}: ${result.output}`);
    assert.deepEqual(metadataCalls(result.calls).map(({ status }) => status), ['200'], label);
    assert.deepEqual(callsOf(result.calls, 'sleep'), [], label);
    assertNoTagOrRelease(f, result, label);
  }

  const invalidIntegrity = 'sha512-not-a-valid-sri';
  const invalid = f.run('scripts/host-github-release.sh', ['finalize', registryMetadata.version, f.head(), invalidIntegrity], {
    MOCK_REGISTRY: '200',
    MOCK_REGISTRY_METADATA: JSON.stringify({ ...registryMetadata, dist: { integrity: invalidIntegrity } }),
  });
  assert.equal(invalid.status, 1, invalid.output);
  assertNoTagOrRelease(f, invalid, 'invalid integrity argument');
});

test('tag creates and pushes an annotated Host tag once', (t) => {
  const f = fixture(t);
  const sha = f.head();
  const created = f.run('scripts/host-github-release.sh', ['tag', '2.0.0', sha]);
  assert.equal(created.status, 0, created.output);
  assert.equal(f.localTag('host-v2.0.0'), 'tag');
  assert.equal(f.revParse('refs/tags/host-v2.0.0^{commit}'), sha);
  assert.deepEqual(gitCalls(created.calls, 'push').map(({ args }) => args), [['push', 'origin', 'refs/tags/host-v2.0.0']]);
  assert.equal(f.remoteState().tags['refs/tags/host-v2.0.0'].commit, sha);

  const again = f.run('scripts/host-github-release.sh', ['tag', '2.0.0', sha]);
  assert.equal(again.status, 0, again.output);
  assert.match(again.output, /host-v2\.0\.0 已指向 .*，跳过。/);
  assert.deepEqual(gitCalls(again.calls, 'push'), []);
});

test('tag refuses conflicting or off-main targets', (t) => {
  const f = fixture(t);
  const sha = f.head();
  const side = f.sideCommit();

  f.setRemoteTag('host-v2.0.0', 'a'.repeat(40), 'b'.repeat(40));
  const remoteConflict = f.run('scripts/host-github-release.sh', ['tag', '2.0.0', sha]);
  assert.equal(remoteConflict.status, 1);
  assert.match(remoteConflict.output, /远端 host-v2\.0\.0 不是指向 .* 的注解标签；不会覆盖/);
  assert.equal(f.localTag('host-v2.0.0'), null);
  assert.deepEqual(gitCalls(remoteConflict.calls, 'push'), []);

  f.clearRemoteTags();
  f.git(['tag', 'host-v2.0.0', side]);
  const localConflict = f.run('scripts/host-github-release.sh', ['tag', '2.0.0', sha]);
  assert.equal(localConflict.status, 1);
  assert.match(localConflict.output, /本地 host-v2\.0\.0 冲突/);
  assert.deepEqual(gitCalls(localConflict.calls, 'push'), []);
  f.git(['tag', '-d', 'host-v2.0.0']);

  const offMain = f.run('scripts/host-github-release.sh', ['tag', '2.0.0', side]);
  assert.equal(offMain.status, 1);
  assert.match(offMain.output, /标签目标必须是 origin\/main 上的提交/);
  assert.deepEqual(gitCalls(offMain.calls, 'push'), []);

  const wrongVersion = f.run('scripts/host-github-release.sh', ['tag', '1.0.0', sha]);
  assert.equal(wrongVersion.status, 1);
  assert.match(wrongVersion.output, /标签版本与目标提交的 Host 版本不同/);

  const badSha = f.run('scripts/host-github-release.sh', ['tag', '2.0.0', 'deadbeef']);
  assert.equal(badSha.status, 1);
  assert.match(badSha.output, /无效的目标提交 SHA/);

  const badVersion = f.run('scripts/host-github-release.sh', ['tag', '2.0', sha]);
  assert.equal(badVersion.status, 1);
  assert.match(badVersion.output, /Host 版本必须是 X\.Y\.Z 格式的正式版本/);
});

test('release waits for npm and refuses a published version without a remote tag', (t) => {
  const f = fixture(t);
  const waiting = f.run('scripts/host-github-release.sh', ['release'], { MOCK_REGISTRY: '404' });
  assert.equal(waiting.status, 0, waiting.output);
  assert.match(waiting.output, /@yefengr\/pi-deck@2\.0\.0 尚未在 npm 上线，等待下次检查。/);
  assert.deepEqual(callsOf(waiting.calls, 'gh'), []);
  assert.equal(callsOf(waiting.calls, 'curl').length, 1);

  const missingTag = f.run('scripts/host-github-release.sh', ['release'], { MOCK_REGISTRY: '200' });
  assert.equal(missingTag.status, 1);
  assert.match(missingTag.output, /已上线但缺少远端 host-v2\.0\.0/);
  assert.deepEqual(callsOf(missingTag.calls, 'gh'), []);
  assert.equal(gitCalls(missingTag.calls, 'ls-remote').length, 1);
});

test('release refuses lightweight tags and tags pointing to a different Host version', (t) => {
  const f = fixture(t, { version: '1.0.0' });
  const oldSha = f.head();
  const newSha = f.commitVersion('2.0.0');
  f.setRemoteTag('host-v2.0.0', newSha);
  const lightweight = f.run('scripts/host-github-release.sh', ['release'], { MOCK_REGISTRY: '200' });
  assert.equal(lightweight.status, 1);
  assert.match(lightweight.output, /必须是注解标签/);
  assert.deepEqual(callsOf(lightweight.calls, 'gh'), []);

  f.setRemoteTag('host-v2.0.0', 'a'.repeat(40), oldSha);
  const mismatch = f.run('scripts/host-github-release.sh', ['release'], { MOCK_REGISTRY: '200' });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.output, /目标提交不可用或 Host 版本不匹配/);
  assert.deepEqual(callsOf(mismatch.calls, 'gh'), []);
});

test('release is idempotent and creates a verified release for the current version', (t) => {
  const f = fixture(t);
  const sha = f.head();
  f.setRemoteTag('host-v2.0.0', 'a'.repeat(40), sha);
  const existing = f.run('scripts/host-github-release.sh', ['release'], { MOCK_REGISTRY: '200', MOCK_GH_API: '200' });
  assert.equal(existing.status, 0, existing.output);
  assert.match(existing.output, /host-v2\.0\.0 的 Release 已存在，跳过。/);
  assert.deepEqual(callsOf(existing.calls, 'gh').filter(({ args }) => args[0] === 'release'), []);

  const created = f.run('scripts/host-github-release.sh', ['release'], { MOCK_REGISTRY: '200', MOCK_GH_API: '404' });
  assert.equal(created.status, 0, created.output);
  const create = callsOf(created.calls, 'gh').find(({ args }) => args[0] === 'release');
  assert.ok(create);
  assert.deepEqual(create.args.slice(0, 5), ['release', 'create', 'host-v2.0.0', '--repo', 'yefengr/pi-deck']);
  assert.ok(create.args.includes('--verify-tag'));
  assert.ok(create.args.includes('--latest'));
  assert.equal(create.args.includes('--latest=false'), false);
  assert.equal(create.args[create.args.indexOf('--title') + 1], 'Pi Deck Host 2.0.0');
  assert.equal(create.args[create.args.indexOf('--notes') + 1], 'npm: https://www.npmjs.com/package/@yefengr/pi-deck/v/2.0.0');

  for (const [mode, pattern] of [
    ['500', /无法确认 host-v2\.0\.0 的 GitHub Release 状态（HTTP 500）/],
    ['network', /无法确认 host-v2\.0\.0 的 GitHub Release 状态/],
  ]) {
    const failed = f.run('scripts/host-github-release.sh', ['release'], { MOCK_REGISTRY: '200', MOCK_GH_API: mode });
    assert.equal(failed.status, 1, mode);
    assert.match(failed.output, pattern);
    assert.deepEqual(callsOf(failed.calls, 'gh').filter(({ args }) => args[0] === 'release'), []);
  }

  const readFailure = f.run('scripts/host-github-release.sh', ['release'], {
    MOCK_REGISTRY: '200', MOCK_GH_API: '200', MOCK_GH_EXIT: '1',
  });
  assert.equal(readFailure.status, 1);
  assert.match(readFailure.output, /读取 host-v2\.0\.0 Release 失败/);
  assert.deepEqual(callsOf(readFailure.calls, 'gh').filter(({ args }) => args[0] === 'release'), []);
});

test('release of an older version is created without the latest marker', (t) => {
  const f = fixture(t, { version: '1.0.0' });
  f.setRemoteTag('host-v1.0.0', 'c'.repeat(40), f.head());
  f.commitVersion('2.0.0');
  const result = f.run('scripts/host-github-release.sh', ['release', '1.0.0'], {
    MOCK_REGISTRY: '200', MOCK_REGISTRY_VERSION: '1.0.0', MOCK_GH_API: '404',
  });
  assert.equal(result.status, 0, result.output);
  const create = callsOf(result.calls, 'gh').find(({ args }) => args[0] === 'release');
  assert.ok(create);
  assert.ok(create.args.includes('--latest=false'));
  assert.equal(create.args.includes('--latest'), false);
  assert.equal(create.args[create.args.indexOf('--title') + 1], 'Pi Deck Host 1.0.0');
  assert.equal(create.args[create.args.indexOf('--notes') + 1], 'npm: https://www.npmjs.com/package/@yefengr/pi-deck/v/1.0.0');

  const invalid = f.run('scripts/host-github-release.sh', ['release', '1.0'], { MOCK_REGISTRY: '200' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.output, /Host 版本必须是 X\.Y\.Z 格式的正式版本/);
  assert.deepEqual(callsOf(invalid.calls, 'curl'), []);

  const usage = f.run('scripts/host-github-release.sh', ['release', '1.0.0', 'extra']);
  assert.equal(usage.status, 1);
  assert.match(usage.output, /用法：bash scripts\/host-github-release\.sh/);
});
