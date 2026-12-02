import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const production = join(repo, 'docker-compose.yml');
const staging = join(repo, 'docker/staging/compose.yml');
const previewRelay = 'wss://deck-relay-stg.example.com';
const mainRelay = 'wss://deck-relay.example.com';
const image = (digit, platform = 'linux/amd64') => ({ id: `sha256:${digit.repeat(64)}`, platform });
const imageRepo = (service, env = 'staging') => `pi-deck-local/pi-deck-${service}-${env}`;

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(process.platform === 'darwin' ? '/tmp' : tmpdir()), 'deck-deploy-test.'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const config = join(root, 'local.env');
  const remote = (suffix = 'staging') => join(root, 'remote', suffix);
  const files = {};
  for (const side of ['local', 'remote']) files[side] = join(root, `${side}.json`);
  function seed(side, images = {}, containers = {}) { writeFileSync(files[side], JSON.stringify({ images, containers })); }
  for (const side of ['local', 'remote']) seed(side);
  for (const tool of ['docker', 'docker-compose', 'ssh', 'scp', 'curl']) {
    writeFileSync(join(bin, tool), '#!/bin/bash\nexec "$MOCK_NODE" "$MOCK_FIXTURE" "${0##*/}" "$@"\n', { mode: 0o700 });
  }
  symlinkSync(process.execPath, join(bin, 'node'));
  const calls = join(root, 'calls');
  function run({ args = ['staging', 'both'], values, extra = '', raw, mock, env = 'staging' } = {}) {
    writeFileSync(calls, '');
    writeFileSync(config, raw ?? Object.entries({
      DEPLOY_SSH: 'your-ssh-alias', DEPLOY_USER: 'deploy-example', REMOTE_DIR: remote(env), IMAGE_NAMESPACE: 'pi-deck-local',
      RELAY_VERSION: 'v5', PWA_VERSION: 'v5', PI_DECK_DEFAULT_RELAY_URL: env === 'staging' ? previewRelay : mainRelay,
      RELAY_URL: env === 'staging' ? 'https://deck-relay-stg.example.com' : 'https://deck-relay.example.com',
      PWA_URL: env === 'staging' ? 'https://deck-stg.example.com/app' : 'https://deck.example.com/app', ...values,
    }).map(([key, value]) => `${key}=${value}`).join('\n') + '\n' + extra);
    const result = spawnSync(join(repo, 'scripts/deploy-self-hosted.sh'), args, {
      cwd: root, encoding: 'utf8', timeout: 30000,
      env: {
        PATH: `${bin}:/usr/bin:/bin`, HOME: root, TMPDIR: root, DEPLOY_CONFIG: 'local.env',
        PI_DECK_DEFAULT_RELAY_URL: 'wss://stale.example.com', MOCK_ROOT: root, MOCK_NODE: process.execPath,
        MOCK_FIXTURE: fileURLToPath(new URL('./deploy-command-mock.mjs', import.meta.url)), ...mock,
      },
    });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(output, /your-ssh-alias|deploy-example|example\.com|mock private target diagnostics|deck-deploy-test\./);
    return { ...result, output, commands: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) };
  }
  return {
    run, seed, remote, db: (side) => JSON.parse(readFileSync(files[side], 'utf8')),
    state: (env = 'staging') => readFileSync(join(remote(env), '.env'), 'utf8'),
  };
}

function selected(commands) { return commands.find(({ tool, args }) => tool.startsWith('docker') && args.includes('up'))?.args.slice(-2); }

for (const scenario of [
  { label: 'staging', compose: staging, firstPort: 13100, project: 'pi-deck-staging', arch: 'aarch64', platform: 'linux/arm64' },
  { label: 'production', compose: production, firstPort: 13000, project: 'pi-deck', arch: 'x86_64', platform: 'linux/amd64' },
]) {
  test(`${scenario.label} selects Compose, loopback ports, platform and both health checks`, (t) => {
    const f = fixture(t);
    const meta = scenario.label === 'staging' ? previewRelay : mainRelay;
    const mock = { MOCK_ARCH: scenario.arch, MOCK_META: meta, MOCK_STANDALONE: scenario.label === 'staging' ? '1' : '0' };
    const { status, output, commands } = f.run({ args: [scenario.label], env: scenario.label, mock });
    assert.equal(status, 0, output);
    assert.deepEqual(selected(commands), ['relay', 'pwa']);
    assert.equal(commands.find(({ args }) => args.includes('up')).tool, scenario.label === 'staging' ? 'docker-compose' : 'docker');
    const build = commands.filter(({ args }) => args[0] === 'buildx');
    assert.equal(build.length, 2);
    for (const [index, service] of ['relay', 'pwa'].entries()) {
      assert.deepEqual(build[index].args.slice(0, 7), ['buildx', 'build', '--platform', scenario.platform, '--load', '-f', join(repo, service, 'Dockerfile')]);
      assert.equal(build[index].args.at(-1), repo.replace(/\/$/, ''));
    }
    const source = readFileSync(scenario.compose, 'utf8');
    assert.equal(commands.find(({ tool }) => tool === 'scp').args.at(-2), scenario.compose);
    assert.equal(readFileSync(join(f.remote(scenario.label), 'docker-compose.yml'), 'utf8'), source);
    assert.match(source, new RegExp(`^name: ${scenario.project}\\n`));
    assert.deepEqual([...source.matchAll(/container_name: (\S+)/g)].map((m) => m[1]), [`${scenario.project}-relay`, `${scenario.project}-pwa`]);
    assert.deepEqual(source.match(/127\.0\.0\.1:\d+:3000/g), [scenario.firstPort, scenario.firstPort + 1].map((port) => `127.0.0.1:${port}:3000`));
    assert.equal(source.match(/restart: unless-stopped/g)?.length, 2);
    assert.match(source, /\$\{PI_DECK_DEFAULT_RELAY_URL:\?/);
    assert.doesNotMatch(source, /healthcheck:/);
    assert.equal(statSync(join(f.remote(scenario.label), '.env')).mode & 0o777, 0o600);
    assert.deepEqual(commands.filter(({ tool }) => tool === 'curl').map(({ args }) => new URL(args.at(-1)).pathname), ['/health', '/app']);
    assert.equal(existsSync(join(f.remote(scenario.label), 'archives')), false);
    assert.equal(existsSync(join(f.remote(scenario.label), '.deploy-lock')), false);
  });
}

test('argument and config validation fail before Docker or SSH', (t) => {
  const f = fixture(t);
  for (const args of [[], ['qa'], ['staging', 'all'], ['staging', 'both', 'extra']]) {
    const result = f.run({ args });
    assert.equal(result.status, 2);
    assert.deepEqual(result.commands, []);
  }
  for (const bad of ['ws://example.com', 'https://example.com', 'wss://example.com/a/..', 'wss://example.com/?a=b',
    'wss://user:pass@example.com', 'wss://example.com/#secret', 'wss://bad..example.com', 'wss://example.com:65536', 'wss://[::..]']) {
    const result = f.run({ values: { PI_DECK_DEFAULT_RELAY_URL: bad } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /PI_DECK_DEFAULT_RELAY_URL/);
    assert.deepEqual(result.commands, []);
  }
  for (const values of [{ REMOTE_DIR: '/srv/../etc' }, { KEEP_IMAGE_VERSIONS: '0' }, { KEEP_IMAGE_ARCHIVE: 'true' }, { PWA_VERSION: '' }, { RELAY_URL: 'http://example.com' }]) {
    const result = f.run({ values });
    assert.equal(result.status, 1);
    assert.deepEqual(result.commands, []);
  }
  for (const extra of ['UNEXPECTED=$(false)\n', 'PWA_VERSION=v6\n']) {
    const result = f.run({ extra });
    assert.equal(result.status, 1);
    assert.deepEqual(result.commands, []);
  }
  const result = f.run({ mock: { MOCK_ARCH: 'riscv64' } });
  assert.match(result.output, /unsupported server architecture/);
  assert.deepEqual(result.commands.map(({ tool }) => tool), ['ssh']);
});

test('single service preserves the other service, probes only the selected endpoint and prunes only its image repository', (t) => {
  const f = fixture(t);
  const relay = imageRepo('relay');
  const pwa = imageRepo('pwa');
  const productionRelay = imageRepo('relay', 'production');
  f.seed('remote', { [`${relay}:v4`]: image('4'), [`${relay}:v3`]: image('3'), [`${relay}:v2`]: image('2'), [`${relay}:v1`]: image('1'),
    [`${pwa}:v0`]: image('0'), [`${productionRelay}:v0`]: image('0'), [`${relay}-other:v0`]: image('0') }, { stopped: { image: image('2').id } });
  const initial = f.run({ args: ['staging', 'pwa'], values: { KEEP_IMAGE_VERSIONS: '6' } });
  assert.equal(initial.status, 0, initial.output);
  const before = f.db('remote').containers['pi-deck-staging-pwa'];
  const { status, output, commands } = f.run({ args: ['staging', 'relay'], values: {
    PWA_VERSION: 'not-deployed', PI_DECK_DEFAULT_RELAY_URL: 'wss://other-relay.example.com', KEEP_IMAGE_VERSIONS: '3', KEEP_IMAGE_ARCHIVE: '1',
  } });
  assert.equal(status, 0, output);
  assert.equal(selected(commands)?.at(-1), 'relay');
  assert.equal(commands.filter(({ args }) => args[0] === 'buildx').length, 1);
  assert.deepEqual(commands.filter(({ tool }) => tool === 'curl').map(({ args }) => args.at(-1)), ['https://deck-relay-stg.example.com/health']);
  assert.match(f.state(), /PWA_VERSION=v5\nPI_DECK_DEFAULT_RELAY_URL=wss:\/\/deck-relay-stg\.example\.com/);
  const after = f.db('remote');
  assert.deepEqual(after.containers['pi-deck-staging-pwa'], before);
  const expectedRelayImages = ['v2', 'v3', 'v4', 'v5'].map((tag) => `${relay}:${tag}`);
  assert.deepEqual(Object.keys(after.images).filter((ref) => ref.startsWith(`${relay}:`)).sort(), expectedRelayImages);
  for (const ref of [`${pwa}:v0`, `${productionRelay}:v0`, `${relay}-other:v0`]) assert.ok(after.images[ref]);
  const archives = join(f.remote(), 'archives');
  const jobs = readdirSync(archives);
  assert.equal(jobs.length, 1);
  assert.deepEqual(readdirSync(join(archives, jobs[0])), ['relay.tar.gz']);
});

test('retention prefers the previous accepted version over newer-created old images', (t) => {
  const f = fixture(t);
  const relay = imageRepo('relay');
  f.seed('remote', { [`${relay}:v2`]: image('2'), [`${relay}:v1`]: image('1') });
  const first = f.run({ args: ['staging', 'relay'], values: { RELAY_VERSION: 'v1', KEEP_IMAGE_VERSIONS: '3' } });
  assert.equal(first.status, 1, 'an existing tag with different contents is immutable');
  // 预置匹配 ID，保持模拟 Docker 列表里 v1 排在 v2 后面。
  const candidate = f.db('local').images[`${relay}:v1`];
  f.seed('remote', { [`${relay}:v2`]: image('2'), [`${relay}:v1`]: candidate });
  const previous = f.run({ args: ['staging', 'relay'], values: { RELAY_VERSION: 'v1', KEEP_IMAGE_VERSIONS: '3' } });
  assert.equal(previous.status, 0, previous.output);
  const next = f.run({ args: ['staging', 'relay'], values: { RELAY_VERSION: 'v3', KEEP_IMAGE_VERSIONS: '2' } });
  assert.equal(next.status, 0, next.output);
  assert.deepEqual(Object.keys(f.db('remote').images).sort(), [`${relay}:v1`, `${relay}:v3`]);
});

test('promotion reuses the locally accepted staging image and requires matching architecture', (t) => {
  const f = fixture(t);
  f.seed('local', { [`${imageRepo('pwa')}:v5`]: image('a') });
  const options = { args: ['production', 'pwa'], env: 'production', mock: { REUSE_STAGING_IMAGES: '1', MOCK_META: mainRelay } };
  const rejected = f.run({ ...options, mock: { ...options.mock, MOCK_ARCH: 'arm64' } });
  assert.match(rejected.output, /platform does not match/);
  assert.ok(!rejected.commands.some(({ tool }) => tool === 'scp'));
  const { status, output, commands } = f.run(options);
  assert.equal(status, 0, output);
  assert.ok(!commands.some(({ args }) => args[0] === 'buildx'));
  assert.deepEqual(f.db('remote').images[`${imageRepo('pwa', 'production')}:v5`], image('a'));
});

test('health, strict HTTP 200 and unique PWA metadata are required before retention', (t) => {
  const f = fixture(t);
  for (const [mock, error] of [
    [{ MOCK_HEALTH: 'unhealthy' }, /wait for container health/],
    [{ MOCK_RELAY_CODE: '301' }, /Relay public HTTPS health check/],
    [{ MOCK_PWA_CODE: '204' }, /PWA public HTTPS response check/],
    [{ MOCK_META: mainRelay }, /PWA public Relay metadata/],
    [{ MOCK_EXTRA_META: `<meta name='pi-deck-default-relay-url' content='${previewRelay}'>` }, /PWA public Relay metadata/],
  ]) {
    // 各用例从独立远端部署目录和容器状态开始。
    f.seed('remote');
    rmSync(f.remote(), { recursive: true, force: true });
    const result = f.run({ mock });
    assert.equal(result.status, 1);
    assert.match(result.output, error);
    assert.match(f.state(), /RELAY_VERSION=v5/, 'attempted version stays available for retry');
    assert.ok(!result.commands.some(({ args, side }) => side === 'remote' && args[0] === 'image' && args[1] === 'ls'));
    assert.equal(existsSync(join(f.remote(), '.deploy-lock')), false);
  }
});

test('refuses a remote tag collision, wrong deployment directory, and another job lock', (t) => {
  const f = fixture(t);
  f.seed('remote', { [`${imageRepo('relay')}:v5`]: image('f') });
  const collision = f.run({ args: ['staging', 'relay'] });
  assert.equal(collision.status, 1);
  assert.ok(!collision.commands.some(({ args }) => args[0] === 'load' || args.includes('up')));
  assert.deepEqual(f.db('remote').images[`${imageRepo('relay')}:v5`], image('f'));
  f.seed('remote');
  const existing = join(f.remote(), 'docker-compose.yml');
  writeFileSync(existing, 'name: unrelated\n');
  const unclaimed = f.run({ args: ['staging', 'relay'] });
  assert.equal(unclaimed.status, 1);
  assert.equal(readFileSync(existing, 'utf8'), 'name: unrelated\n');
  assert.ok(!unclaimed.commands.some(({ args }) => args[0] === 'load' || args.includes('up')));
  rmSync(existing);
  const result = f.run({ args: ['staging', 'relay'] });
  assert.equal(result.status, 0, result.output);
  const mismatch = f.run({ args: ['production', 'relay'], env: 'production', values: { REMOTE_DIR: f.remote() } });
  assert.equal(mismatch.status, 1);
  assert.ok(!mismatch.commands.some(({ args }) => args[0] === 'load' || args.includes('up')));
  const lock = join(f.remote(), '.deploy-lock', 'other-job');
  mkdirSync(lock, { recursive: true });
  const locked = f.run({ args: ['staging', 'relay'] });
  assert.match(locked.output, /prepare remote workspace/);
  assert.equal(existsSync(lock), true);
  assert.ok(!locked.commands.some(({ tool }) => tool === 'scp'));
});
