// 仓库外安装验收：只使用 pnpm pack 产物与离线 store，运行真实 CLI、Worker 和 SDK 会话。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SDK_VERSION } from '../../dist/daemon/environment.js';
import { fixture } from '../fixture.mjs';
import { pairAndTalk } from './air-smoke.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const PACKAGE_NAME = '@yefengr/pi-air';
const PROVIDER_MANAGER = '@yefengr/pi-provider-manager';
const WORKTREE = '@yefengr/pi-worktree';
const PNPM = process.env.PNPM ?? 'pnpm';
const TIMEOUT = 300_000;
const SDK_RELEASE_AGE_EXCLUDES = [
  'pi-agent-core', 'pi-ai', 'pi-codemode', 'pi-coding-agent',
  'pi-mcp', 'pi-schema', 'pi-telemetry', 'pi-tui',
].map((name) => `@earendil-works/${name}@${SDK_VERSION}`);

function parseOptions(argv) {
  const options = { archive: undefined, prefetch: false, launchAgent: false, storeDir: process.env.PI_AIR_PACK_STORE_DIR };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--prefetch') {
      options.prefetch = true;
    } else if (arg === '--launch-agent') {
      options.launchAgent = true;
    } else if (arg === '--provider-archive') {
      const source = argv[++index];
      if (!source) throw new Error('--provider-archive requires a path');
      options.providerArchive = resolve(source);
    } else if (arg === '--worktree-archive') {
      const source = argv[++index];
      if (!source) throw new Error('--worktree-archive requires a path');
      options.worktreeArchive = resolve(source);
    } else if (arg === '--store-dir') {
      index += 1;
      if (argv[index] === undefined) throw new Error('--store-dir requires a path');
      options.storeDir = resolve(argv[index]);
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      if (options.archive !== undefined) throw new Error('only one tarball argument is supported');
      options.archive = resolve(arg);
    }
  }
  return options;
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', timeout: TIMEOUT, ...options });
}

function prepareConsumer(directory, archive) {
  mkdirSync(directory);
  writeFileSync(join(directory, 'package.json'), `${JSON.stringify({
    name: 'packed-host-smoke', private: true,
    dependencies: { [PACKAGE_NAME]: `file:${archive}` },
  }, null, 2)}\n`);
  // 两仓联调时只覆盖隔离消费者中的安装来源，不改变 Host 产物或正式安装路径。
  const overrides = [[WORKTREE,options.worktreeArchive],[PROVIDER_MANAGER,options.providerArchive]].filter(([,path])=>path);
  const local = overrides.length ? `overrides:\n${overrides.map(([name,path])=>`  '${name}': ${JSON.stringify(`file:${path}`)}\n`).join('')}` : '';
  writeFileSync(join(directory, 'pnpm-workspace.yaml'), `${local}allowBuilds:
  '@google/genai': false
  koffi: true
  protobufjs: false
  sharp: true
# 内置扩展例外固定到本次核验的版本，不随 Host 升级自动放行新版本。
minimumReleaseAgeExclude:
${SDK_RELEASE_AGE_EXCLUDES.map((specifier) => `  - '${specifier}'`).join('\n')}
  - '${PROVIDER_MANAGER}@0.2.0'
  - '${WORKTREE}@0.5.1'
`);
  return directory;
}

function poisonInheritedPaths(env) {
  const legacyPi = join(env.HOME, '.pi', 'agent');
  const legacyDeck = join(env.HOME, '.pi-deck');
  const legacySessions = join(env.HOME, 'inherited-sessions');
  const fakeSdk = join(env.HOME, 'inherited-sdk-package');
  const sentinels = [
    [legacyPi, 'settings.json', '{"defaultProvider":"legacy-fixture","defaultModel":"legacy-only"}'],
    [legacyDeck, 'state.json', '{"deviceId":"legacy-only"}'],
    [legacySessions, 'sentinel.jsonl', 'legacy session fixture\n'],
    // SDK 求值时读 package.json；如果在清理 PI_PACKAGE_DIR 前加载，坏 JSON 必须使冒烟失败。
    [fakeSdk, 'package.json', '{'],
  ];
  for (const [dir, name, value] of sentinels) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, name), value, { mode: 0o600 });
  }
  Object.assign(env, {
    PI_CODING_AGENT_DIR: legacyPi, PI_DECK_HOME: legacyDeck,
    PI_CODING_AGENT_SESSION_DIR: legacySessions, PI_PACKAGE_DIR: fakeSdk,
  });
  return () => {
    for (const [dir, name, value] of sentinels) {
      assert.deepEqual(readdirSync(dir), [name]);
      assert.equal(readFileSync(join(dir, name), 'utf8'), value);
    }
  };
}

const options = parseOptions(process.argv.slice(2));
const pnpmArgs = options.storeDir === undefined ? [] : ['--store-dir', options.storeDir];

test('packed host runs cold launch queries and a real SDK session outside the repository', { timeout: TIMEOUT }, async (t) => {
  const scratch = mkdtempSync(join(realpathSync(process.platform === 'darwin' ? '/tmp' : tmpdir()), 'air-packed-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const archive = options.archive ?? join(scratch, 'pi-air-host.tgz');
  if (options.archive === undefined) {
    run(PNPM, ['--filter', PACKAGE_NAME, 'pack', '--out', archive], { cwd: ROOT });
  }
  assert.ok(existsSync(archive), 'tarball must exist');
  t.diagnostic(`tarball: ${archive}`);

  const extract = (member) => run('tar', ['-xOzf', archive, `package/${member}`]);
  const chapters = readdirSync(join(ROOT, 'host/docs')).filter(name => name.endsWith('.md')).sort();
  const members = run('tar', ['-tzf', archive]).trim().split('\n').sort();
  assert.deepEqual(members, [
    'package/LICENSE',
    'package/README.md',
    'package/dist/packed/cli/main.js',
    'package/dist/packed/worker/main.js',
    ...chapters.map(name => `package/docs/${name}`),
    'package/package.json',
  ]);

  const manifest = JSON.parse(extract('package.json'));
  const rootManifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const hostManifest = JSON.parse(readFileSync(join(ROOT, 'host', 'package.json'), 'utf8'));
  assert.equal(manifest.name, PACKAGE_NAME);
  assert.equal('private' in manifest, false, 'published manifest must not stay private');
  assert.equal(manifest.license, 'MIT');
  // pnpm 打包时会按 publishConfig 白名单改写到 manifest 顶层并移除 publishConfig，
  // 因此公开权限要在源 manifest 强制、在产物上接受两种等价形态。
  assert.deepEqual(hostManifest.publishConfig, { access: 'public' }, 'package must publish publicly');
  assert.equal(manifest.publishConfig?.access ?? manifest.access, 'public', 'packed manifest must keep public access');
  assert.equal(manifest.version, hostManifest.version, 'packed version must match the repository manifest');
  assert.equal(manifest.repository?.directory, 'host');
  assert.ok(manifest.description && manifest.homepage, 'published manifest needs discovery metadata');
  assert.deepEqual(manifest.engines, rootManifest.engines);
  const readme = extract('README.md');
  assert.match(readme, /^# @yefengr\/pi-air\n/, 'packed README documents the published name');
  assert.deepEqual(manifest.bin, { 'pi-air': './dist/packed/cli/main.js' });
  assert.deepEqual(manifest.files, ['dist/packed/cli/main.js', 'dist/packed/worker/main.js', 'docs/*.md']);
  for (const name of chapters) assert.ok(readme.includes(`](docs/${name})`), `missing manual entry: ${name}`);

  const dependencies = manifest.dependencies ?? {};
  assert.equal(hostManifest.dependencies['@earendil-works/pi-coding-agent'], SDK_VERSION);
  assert.equal(dependencies['@earendil-works/pi-coding-agent'], SDK_VERSION);
  if (options.providerArchive) {
    const pkg = JSON.parse(run('tar', ['-xOzf', options.providerArchive, 'package/package.json']));
    assert.equal(pkg.name, PROVIDER_MANAGER);
    assert.equal(pkg.version, dependencies[PROVIDER_MANAGER]);
  }
  if (options.worktreeArchive) {
    const pkg = JSON.parse(run('tar', ['-xOzf', options.worktreeArchive, 'package/package.json']));
    assert.equal(pkg.name, WORKTREE);
    assert.equal(pkg.version, dependencies[WORKTREE]);
    t.diagnostic(`local worktree package: ${options.worktreeArchive}`);
  }
  for (const name of [WORKTREE, PROVIDER_MANAGER, 'typebox', 'ws', 'zod']) assert.equal(typeof dependencies[name], 'string', `${name} must be a runtime dependency`);
  assert.equal(dependencies['@pi-air/protocol'], undefined, 'bundled protocol must not be a runtime dependency');
  assert.equal(typeof manifest.devDependencies?.['@pi-air/protocol'], 'string', 'protocol stays a dev dependency');
  for (const [name, specifier] of Object.entries(dependencies)) {
    assert.match(specifier, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, `${name} must pin one exact registry version`);
  }

  const cli = extract('dist/packed/cli/main.js');
  const worker = extract('dist/packed/worker/main.js');
  assert.ok(cli.startsWith('#!/usr/bin/env node\n'), 'packed CLI keeps its shebang');
  assert.doesNotMatch(cli, /@pi-air\/protocol/);
  assert.doesNotMatch(worker, /@pi-air\/protocol/);
  assert.match(cli, /from "ws"/);
  const eagerSdk = /(?:\bfrom\s+|\bimport\s*)["'](?:@earendil-works\/pi-coding-agent|@yefengr\/pi-provider-manager)(?:\/[^"']*)?["']/;
  assert.ok(!eagerSdk.test(cli) && !eagerSdk.test(worker), 'packed CLI and Worker must not eagerly import the SDK or provider manager');
  assert.match(worker, /\bimport\(\s*["']@earendil-works\/pi-coding-agent["']\s*\)/);
  assert.match(worker, /from "typebox"/);

  const consumer = prepareConsumer(join(scratch, 'Air consumer'), archive);
  if (options.prefetch) {
    // 只在单独种子目录解析并缓存 registry 依赖；目标 consumer 从未联网安装。
    const seed = prepareConsumer(join(scratch, 'seed'), archive);
    run(PNPM, [...pnpmArgs, 'install', '--lockfile-only', '--ignore-scripts', '--prod'], { cwd: seed });
    run(PNPM, [...pnpmArgs, 'fetch', '--prod', '--ignore-scripts'], { cwd: seed });
    copyFileSync(join(seed, 'pnpm-lock.yaml'), join(consumer, 'pnpm-lock.yaml'));
  }
  assert.equal(existsSync(join(consumer, 'node_modules')), false);
  run(PNPM, [...pnpmArgs, 'install', '--offline', '--prod', ...(options.prefetch ? ['--frozen-lockfile'] : [])], { cwd: consumer });

  const bin = join(consumer, 'node_modules', '.bin', 'pi-air');
  assert.ok(existsSync(bin), 'installed package exposes the pi-air bin');
  const installedCliDir = realpathSync(join(consumer, 'node_modules', '@yefengr', 'pi-air', dirname(manifest.bin['pi-air'])));
  const sdkUrl = run(process.execPath, ['--input-type=module', '-e', 'console.log(import.meta.resolve("@earendil-works/pi-coding-agent"))'], {
    cwd: installedCliDir, env: { HOME: consumer },
  }).trim();
  const coreUrl = run(process.execPath, ['--input-type=module', '-e',
    'import "@yefengr/pi-provider-manager/managed"; import "@yefengr/pi-worktree/managed"; import "@yefengr/pi-worktree/core"; console.log(import.meta.resolve("@yefengr/pi-worktree/core"))'],
  { cwd: installedCliDir, env: { HOME: consumer } }).trim();
  assert.ok(fileURLToPath(coreUrl).startsWith(`${consumer}${sep}`), 'worktree core must resolve from the installed dependency');
  const sdkDirectory = dirname(dirname(fileURLToPath(sdkUrl)));
  assert.ok(sdkDirectory.startsWith(`${consumer}${sep}`), 'SDK must resolve from the installed package');
  const installedSdk = JSON.parse(readFileSync(join(sdkDirectory, 'package.json'), 'utf8'));
  assert.equal(installedSdk.name, '@earendil-works/pi-coding-agent');
  assert.equal(installedSdk.version, SDK_VERSION);
  assert.ok(existsSync(join(sdkDirectory, 'schemas', 'settings.schema.json')));
  assert.ok(existsSync(join(sdkDirectory, 'dist', 'modes', 'interactive', 'theme', 'dark.json')));
  // 从真实安装的 Worker 发出的提示中找入口，交给 SDK read，不能误读授权项目的同名文件。
  const packageDir = realpathSync(join(consumer, 'node_modules', '@yefengr', 'pi-air'));
  const manual = join('~', relative(scratch, packageDir), 'README.md');
  const f = await fixture(t, { bin, modelToolCall(body, count) {
    if (count === 1 && body.messages[0].content.includes(`Pi Air manual: "${manual}"`)) {
      return { name: 'read', args: { path: manual, limit: 20 } };
    }
    if (count === 2 && body.messages.at(-1).content.includes('](docs/files.md)')) {
      return { name: 'read', args: { path: join(dirname(manual), 'docs/files.md') } };
    }
  } });
  // 让真实 read 处理主目录缩写和含空格的安装路径。Air 配置仍由 fixture 的 PI_AIR_HOME 指定。
  f.world.HOME = scratch;
  writeFileSync(join(f.project, 'README.md'), 'project, not the Pi Air manual');
  const checkSentinels = poisonInheritedPaths(f.world);
  const help = await f.cliText('--help');
  assert.match(help, /pi-air \[--data-dir PATH\]/);
  assert.match(help, /service install\|start\|stop\|status\|uninstall/);
  const doctor = await f.cli('doctor');
  assert.equal(doctor.identity_ok, true);
  assert.equal(doctor.node_ok, true);
  assert.equal(doctor.node_path_ok, true);
  assert.equal(doctor.sdk_ok, true, 'doctor must resolve the installed SDK');
  assert.equal(doctor.git_ok, true);
  assert.equal(doctor.sh_ok, true);
  assert.equal(doctor.auth_file_configured, true);

  const prompts = join(f.project, '.pi', 'prompts');
  mkdirSync(prompts, { recursive: true });
  writeFileSync(join(prompts, 'packed-launch.md'), 'private fixture body');
  await f.host();
  const talk = await pairAndTalk(f, f.server.port, { expectedRequests: 3, beforeStart: async (request) => {
    const [launch, models, commands] = await Promise.all([
      request('inspect_project_launch'), request('list_project_models'), request('list_project_commands'),
    ]);
    assert.equal(launch.default_model?.id, 'synthetic-1');
    assert.equal(launch.has_commands, true);
    assert.deepEqual(models.items.map(({ id }) => id), ['synthetic-1', 'synthetic-2', 'synthetic-thinking']);
    assert.deepEqual(commands, { commands: [{ name: 'packed-launch', source: 'prompt' }], truncated: false });
    assert.deepEqual(f.state().slots, []);
    assert.equal(existsSync(join(f.agentDir, 'sessions')), false, 'cold query must not create sessions');
    assert.equal(f.inputs.length, 0, 'cold query must not contact the model');
  } });
  assert.ok(talk.slot.runtime_instance_id, 'a real SDK Worker must start');
  const report = await f.cli('env', '--slot', talk.slot.slot_id, 'sh', '--compare');
  for (const entry of [report.worker, report.fresh]) assert.ok(entry.bash_path.some(candidate => candidate.executable));
  assert.match(f.inputs[2].text, /# 附件与文件/);
  const sessionPath = f.state().slots.find((slot) => slot.slot_id === talk.slot.slot_id)?.sessionPath;
  assert.ok(sessionPath?.startsWith(`${join(f.agentDir, 'sessions')}${sep}`), 'Worker writes into the selected Air profile');
  checkSentinels();
  if (options.launchAgent) {
    assert.equal(process.platform, 'darwin', '--launch-agent needs a logged-in macOS GUI user');
    run(process.execPath, ['--test', fileURLToPath(new URL('./launch-agent-smoke.mjs', import.meta.url))], {
      env: { ...process.env, AIR_SMOKE_BIN: bin }, stdio: 'inherit',
    });
  }
});
