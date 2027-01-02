import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { buildCandidate, buildParameters } from '../lib/channel-build.mjs';
import { buildEnv, prepareBuildTools, runBuildCommand } from '../lib/channel-build-process.mjs';

test('空 HOME 仅准备锁定的 Corepack 工具与 buildx，不带入用户配置或其他版本', async t => {
  const root = await mkdtemp(join(tmpdir(), 'channel-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const user = join(root, 'user');
  const version = JSON.parse(await readFile(new URL('../../package.json', import.meta.url))).packageManager.split('@')[1];
  const pnpm = `.cache/node/corepack/v1/pnpm/${version}`;
  for (const file of [`${pnpm}/bin/pnpm.cjs`, '.cache/node/corepack/v1/pnpm/other/index', '.docker/cli-plugins/docker-buildx', '.docker/config.json', '.npmrc']) {
    await mkdir(dirname(join(user, file)), { recursive: true });
    await writeFile(join(user, file), 'test');
  }
  await prepareBuildTools(home, { docker: true, user, source: {} });
  assert.deepEqual(await readdir(home), ['.cache', '.docker']);
  assert.deepEqual(await readdir(join(home, '.docker')), ['cli-plugins']);
  assert.deepEqual(await readdir(join(home, dirname(pnpm))), [version]);
  assert.equal(await realpath(join(home, '.docker/cli-plugins/docker-buildx')), await realpath(join(user, '.docker/cli-plugins/docker-buildx')));
  assert.equal(await readFile(join(home, pnpm, 'bin/pnpm.cjs'), 'utf8'), 'test');
});
import { assembleChannel, planChannel } from '../lib/channel-plan.mjs';
import { HOST_PACKAGE, SITE } from '../lib/channel-mac-format.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const proof = text => ({ bytes: Buffer.byteLength(text), sha256: hash(text) });
const dockerId = `sha256:${'e'.repeat(64)}`;
const protocol = { outer: 8, control: 5, session: 6 };
const legacy = '<!doctype html><title>RC.2 fragment</title>\n';
const inputs = { pwa: 'c'.repeat(64), relay: 'd'.repeat(64), host: 'a'.repeat(64) };
const platform = 'linux/arm64';

async function absent(path) {
  await assert.rejects(access(path, constants.F_OK), { code: 'ENOENT' });
}

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pi-air-channel-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'selected');
  const stage = join(root, 'candidate');
  const home = join(root, 'home');
  const runtimeDir = join(root, 'runtime');
  const legacyHtml = join(root, 'rc2.html');
  await Promise.all([cwd, stage, home, runtimeDir].map(path => mkdir(path, { mode: 0o700 })));
  await writeFile(legacyHtml, legacy);
  await Promise.all(['arm64', 'x64'].map(arch => writeFile(join(runtimeDir, `${arch}.tar.xz`), arch)));
  const source = {
    '.gitignore': 'dist/\nnode_modules/\n', '.node-version': `${process.versions.node}\n`, '.npmrc': 'strict-dep-builds=true\n',
    'relay/Dockerfile': 'FROM node:24-alpine\n', 'relay/node_modules/should-not-be-copied': 'ignore',
    'packages/protocol/package.json': JSON.stringify({ type: 'module', exports: {
      './outer': './dist/outer/index.js', './control': './dist/control/index.js', './session': './dist/session/index.js',
    } }),
    'packages/protocol/dist/outer/index.js': `export const PROTOCOL_VERSION = ${protocol.outer};`,
    'packages/protocol/dist/control/index.js': `export const CONTROL_VERSION = ${protocol.control};`,
    'packages/protocol/dist/session/index.js': `export const PROTOCOL_VERSION = ${protocol.session};`,
    'package.json': '{"packageManager":"pnpm@11.20.0"}',
  };
  for (const [name, content] of Object.entries(source)) {
    const target = join(cwd, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  const git = (...args) => runBuildCommand('/usr/bin/git', args, { cwd, env: buildEnv(home) });
  await git('init', '-q', '--template=');
  await git('add', '.');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'candidate');
  const sha = (await git('rev-parse', 'HEAD')).trim();
  const config = { state: null, sha, inputs };
  return { config, args: { cwd, stage, plan: planChannel(config), state: null, platform, runtimeDir, home, legacyHtml } };
}

function mockBuilder({ cwd, stage, home }, overrides = {}) {
  const calls = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const run = async (file, args, opts) => {
    assert.notEqual(opts.env.HOME, home);
    assert.ok(opts.env.HOME.startsWith(`${home}/candidate-home-`));
    assert.equal(opts.env.TMPDIR, opts.env.HOME);
    for (const key of ['NODE_OPTIONS', 'DOCKER_CONFIG', 'DOCKER_HOST', 'SSH_AUTH_SOCK', 'GH_TOKEN', 'NPM_TOKEN', 'HTTP_PROXY']) {
      assert.equal(Object.hasOwn(opts.env, key), false);
    }
    if (file === '/usr/bin/git' || file === process.execPath && args[0] === '--input-type=module' && !args.includes('--')) {
      return runBuildCommand(file, args, opts);
    }
    calls.push([file, args]);
    if (file === process.execPath && args[0] === 'pwa/scripts/channel-build.mjs') {
      const [, rawId, out, snapshot] = args;
      assert.equal(opts.cwd, cwd);
      assert.ok(out.startsWith(`${stage}/.build-`));
      assert.equal(await readFile(snapshot, 'utf8'), legacy);
      const id = Number(rawId);
      const version = join(out, 'versions', rawId);
      const index = JSON.stringify({ schema: 1, build: id, files: [] });
      await mkdir(version, { recursive: true });
      await mkdir(join(out, 'shell'));
      await writeFile(join(version, 'index.json'), index);
      await writeFile(join(out, 'shell/index.html'), `<!DOCTYPE html><script>\nwindow.__PI_AIR_LEGACY_HTML__=${JSON.stringify(overrides.legacy ?? legacy)};\n</script>`);
      return `rollup output\n${JSON.stringify({ id, cache: 1, indexSha256: overrides.indexSha256 ?? hash(index) })}\n`;
    }
    if (file === 'pnpm' && args[0] === '--version') return '11.20.0\n';
    if (file === 'pnpm' && args.join(' ') === '--filter @yefengr/pi-air run build' ||
        file === process.execPath && args[0] === 'host/scripts/build-package.mjs') return '';
    if (file === process.execPath && args.includes('--')) {
      assert.equal(opts.cwd, cwd);
      assert.match(args[2], /scripts\/lib\/channel-mac-bundle.mjs/u);
      assert.ok(calls.some(([, argv]) => argv[0] === 'host/scripts/build-package.mjs'));
      const [, arch, runtime, out] = args.slice(args.indexOf('--') + 1);
      assert.equal(await readFile(runtime, 'utf8'), arch);
      assert.ok(out.startsWith(`${stage}/.build-`) && out.endsWith(`/${arch}.zip`));
      maxConcurrent = Math.max(maxConcurrent, ++concurrent);
      try {
        await delay(arch === 'arm64' ? 2 : 20);
        if (overrides.failCore === arch) throw new Error('internal path and token must not be forwarded');
        const payload = `core:${arch}`;
        await writeFile(out, payload);
        return JSON.stringify(proof(payload));
      } finally { concurrent--; }
    }
    if (file === '/usr/bin/unzip') {
      const [, out, member] = args;
      const [, arch] = (await readFile(out, 'utf8')).split(':');
      const build = Number(out.split('/').at(-2));
      const piAirDataFormat = Object.hasOwn(overrides.packageFields ?? {}, arch) ? overrides.packageFields[arch] : 2;
      const pkg = JSON.stringify({ name: '@yefengr/pi-air', piAirBuild: build, piAirDataFormat });
      if (member === `app/${HOST_PACKAGE}`) return pkg;
      assert.equal(member, 'app/files.json');
      return JSON.stringify({ core: { site: SITE, schema: 1, data: overrides.coreFormats?.[arch] ?? 2, build, arch: overrides.arch ?? arch },
        app: [[HOST_PACKAGE, false, overrides.packageHash ?? hash(pkg)]], installer: [] });
    }
    if (file === 'docker' && args[0] === 'buildx') {
      assert.ok(opts.cwd.startsWith(`${stage}/.build-`));
      assert.ok(args.includes(platform) && args.some(value => /^PI_AIR_RELAY_BUILD=[1-9]\d*$/u.test(value)));
      assert.equal(await readFile(join(opts.cwd, 'relay/Dockerfile'), 'utf8'), 'FROM node:24-alpine\n');
      await absent(join(opts.cwd, '.git'));
      await absent(join(opts.cwd, 'relay/node_modules'));
      await absent(join(opts.cwd, 'packages/protocol/dist'));
      await writeFile(args[args.indexOf('--iidfile') + 1], dockerId);
      return '';
    }
    if (file === 'docker' && args[1] === 'inspect') {
      assert.equal(args.at(-1), dockerId);
      const [, build] = calls.find(([, argv]) => argv[0] === 'buildx');
      const [key, sha] = build[build.indexOf('--label') + 1].split('=');
      const flag = build[build.indexOf('--build-arg') + 1];
      return JSON.stringify({ Id: dockerId, Os: 'linux', Architecture: overrides.platform ?? 'arm64',
        Config: { Labels: { [key]: sha }, Env: [flag] } });
    }
    if (file === 'docker' && args[0] === 'run') {
      assert.ok(args.includes(dockerId) && args.includes('--read-only') && args.includes('none'));
      assert.match(args.at(-1), /health/);
      return '';
    }
    if (file === 'docker' && args[1] === 'save') {
      assert.equal(args.at(-1), dockerId);
      return writeFile(args[args.indexOf('--output') + 1], 'relay image');
    }
    assert.fail(`unexpected mocked build command ${file} ${args[0]}`);
  };
  return { deps: { run, inputs: () => inputs }, calls, maxConcurrent: () => maxConcurrent };
}

function firstCatalog(config, plan, artifacts) {
  const download = { host: plan.components.host.id, channel: plan.channel, version: plan.version, sha: plan.sha,
    arm64: proof('wrapped arm'), x64: proof('wrapped intel') };
  return assembleChannel(config, plan, { ...artifacts, download });
}

test('参数按组件绑定真实本机 Node、部署架构和冻结的旧入口字节', async t => {
  const { args } = await fixture(t);
  const base = buildParameters(args);
  assert.deepEqual(Object.keys(base).sort(), ['host', 'pwa', 'relay']);
  assert.match(base.pwa, new RegExp(process.versions.node.replaceAll('.', '\\.')));
  assert.ok(base.pwa.includes(hash(legacy)) && base.host.includes(SITE));
  await writeFile(args.legacyHtml, `${legacy}\n`);
  const next = buildParameters({ ...args, platform: 'linux/amd64' });
  assert.equal(next.host, base.host);
  assert.notEqual(next.relay, base.relay);
  assert.notEqual(next.pwa, base.pwa);
  const link = join(args.home, 'legacy.html');
  await symlink(args.legacyHtml, link);
  assert.throws(() => buildParameters({ ...args, legacyHtml: link }), /普通 HTML/u);
  assert.throws(() => buildParameters({ ...args, platform: 'darwin/arm64' }), /只支持/u);
});

test('初次候选用指定检出的协议和打包入口；两种 Host 架构并行且目录可组装', async t => {
  const { args, config } = await fixture(t);
  const mock = mockBuilder(args);
  const artifacts = await buildCandidate(args, mock.deps);
  const { builds } = artifacts;
  assert.equal(mock.maxConcurrent(), 2);
  assert.deepEqual(Object.keys(builds).sort(), ['host', 'pwa', 'relay']);
  assert.deepEqual(builds.relay, { id: 1, input: inputs.relay, outer: protocol.outer, imageSha256: dockerId.slice(7) });
  assert.deepEqual(builds.host, { id: 1, input: inputs.host, ...protocol, data: 2,
    payloads: { arm64: proof('core:arm64'), x64: proof('core:x64') } });
  for (const key of Object.keys(protocol)) assert.equal(builds.pwa[key], protocol[key]);
  assert.deepEqual((await readdir(args.stage)).sort(), ['cores', 'relay.tar', 'shell', 'versions']);
  assert.deepEqual((await readdir(join(args.stage, 'cores/1'))).sort(), ['arm64.zip', 'x64.zip']);
  assert.deepEqual(await readdir(args.home), []);
  const { catalog } = firstCatalog(config, args.plan, artifacts);
  assert.equal(catalog.channels.preview[0].version, '1.0.0-rc.3');
  assert.equal(catalog.builds.host[0].data, 2);
});

test('空站构建按已结算水位分配新编号，拒绝已放弃的编号和缺失的水位', async t => {
  const { args, config } = await fixture(t);
  const floor = { generation: 1, highWater: { pwa: 7, relay: 1, host: 3 }, versionWater: { preview: '1.0.0-rc.3' } };
  const options = { ...config, floor };
  const plan = planChannel(options);
  const mock = mockBuilder(args);
  await assert.rejects(buildCandidate({ ...args, floor }, mock.deps), /构建编号未按候选基线分配/u);
  await assert.rejects(buildCandidate({ ...args, plan }, mock.deps), /构建编号未按候选基线分配/u);
  await assert.rejects(buildCandidate({ ...args, floor: null, plan }, mock.deps), /分发结算水位无效/u);
  assert.deepEqual(mock.calls, []);
  assert.deepEqual(await readdir(args.stage), []);
  const artifacts = await buildCandidate({ ...args, floor, plan }, mock.deps);
  const result = firstCatalog(options, plan, artifacts);
  assert.deepEqual(result.highWater, { pwa: 8, relay: 2, host: 4 });
  assert.equal(result.catalog.generation, 2);
  assert.deepEqual(await readdir(join(args.stage, 'cores/4')), ['arm64.zip', 'x64.zip']);
});

test('晋升仅复用，不生成壳、ZIP、镜像，也不读取未用于构建的运行时目录', async t => {
  const { args, config } = await fixture(t);
  const mock = mockBuilder(args);
  const state = firstCatalog(config, args.plan, await buildCandidate(args, mock.deps));
  const stage = join(dirname(args.stage), 'promote');
  await mkdir(stage, { mode: 0o700 });
  const next = { ...args, state, stage, runtimeDir: join(stage, 'missing'),
    plan: planChannel({ sha: config.sha, state, channel: 'stable', promote: '1.0.0-rc.3' }) };
  const reused = mockBuilder(next);
  await assert.rejects(buildCandidate(next, reused.deps), /晋升不得进入构建/);
  assert.deepEqual(reused.calls, []);
  assert.deepEqual(await readdir(stage), []);
});

test('强制只重建 PWA 不触碰 Host 和 Relay', async t => {
  const { args, config } = await fixture(t);
  const state = firstCatalog(config, args.plan, await buildCandidate(args, mockBuilder(args).deps));
  const stage = join(dirname(args.stage), 'force');
  await mkdir(stage, { mode: 0o700 });
  const floor = { generation: 2, highWater: { pwa: 7, relay: 1, host: 1 }, versionWater: { preview: '1.0.0-rc.4' } };
  const next = { ...args, state, floor, stage, plan: planChannel({ ...config, state, floor, force: 'pwa' }) };
  const mock = mockBuilder(next);
  const { builds } = await buildCandidate(next, mock.deps);
  assert.deepEqual(Object.keys(builds), ['pwa']);
  assert.equal(builds.pwa.id, 8);
  assert.deepEqual((await readdir(stage)).sort(), ['shell', 'versions']);
  assert.deepEqual(mock.calls.map(([, argv]) => argv[0]), ['pwa/scripts/channel-build.mjs']);
});

test('构建前阻断错指纹、脏检出和错提交', async t => {
  const { args } = await fixture(t);
  const mock = mockBuilder(args);
  await assert.rejects(buildCandidate(args, { ...mock.deps, inputs: () => ({ ...inputs, pwa: 'f'.repeat(64) }) }), /指纹不匹配/u);
  await assert.rejects(buildCandidate({ ...args, plan: { ...args.plan, sha: 'b'.repeat(40) } }, mock.deps), /干净的指定 Git/u);
  await writeFile(join(args.cwd, 'relay/Dockerfile'), 'changed');
  await assert.rejects(buildCandidate(args, mock.deps), /干净的指定 Git/u);
  assert.deepEqual(mock.calls, []);
  assert.deepEqual(await readdir(args.stage), []);
});

for (const [label, overrides, error] of [
  ['PWA 回执摘要', { indexSha256: 'f'.repeat(64) }, /资源索引或稳定入口/u],
  ['PWA 壳旧入口', { legacy: 'not RC.2' }, /未绑定选定的 RC.2/u],
  ['Relay 镜像平台', { platform: 'amd64' }, /镜像的平台、来源或实际构建号/u],
  ['核心架构', { arch: 'arm64' }, /核心架构或编号/u],
  ['x64 核心格式', { coreFormats: { x64: 1 } }, /新构建必须使用当前 Host 数据格式/u],
  ['两架构都为旧核心格式', { coreFormats: { arm64: 1, x64: 1 } }, /新构建必须使用当前 Host 数据格式/u],
  ['x64 包声明与核心不符', { packageFields: { x64: 1 } }, /Host 包的构建或数据格式声明不符/u],
  ['x64 包声明缺失', { packageFields: { x64: undefined } }, /Host 包的构建或数据格式声明不符/u],
  ['Host 包索引摘要', { packageHash: 'f'.repeat(64) }, /离线包文件/u],
  ['核心子进程', { failCore: 'arm64' }, /arm64 核心构建及离线加载未完成/u],
]) test(`${label}失败时等待其余工作退出，并不留下半成品`, async t => {
  const { args } = await fixture(t);
  const mock = mockBuilder(args, overrides);
  await assert.rejects(buildCandidate(args, mock.deps), error);
  assert.equal(mock.maxConcurrent(), 2);
  assert.deepEqual(await readdir(args.stage), []);
  assert.deepEqual(await readdir(args.home), []);
  if (overrides.platform) assert.ok(!mock.calls.some(([, argv]) => argv[1] === 'save'));
});
