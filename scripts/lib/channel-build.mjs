import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { componentInputs } from './channel-inputs.mjs';
import { CURRENT_DATA, fileSummary, HOST_PACKAGE, isKnownHostData, MAX_PACKAGE_JSON, SITE, validateCore,
  validateIndex, verifyPackagedHost } from './channel-mac-format.mjs';
import { validateChannelFloor } from './channel-plan.mjs';
import {
  buildEnv, buildRelay, checkSource, jsonResult, prepareBuildTools, requireBuild, runBuildCommand, runner,
} from './channel-build-process.mjs';

const COMPONENTS = ['pwa', 'relay', 'host'];
const ARCHES = ['arm64', 'x64'];
const PLATFORMS = ['linux/amd64', 'linux/arm64'];
const CONTROL_ROOT = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/u, '');
const MAX_HTML = 2 * 1024 * 1024;
const SHA = /^(?!0+$)[a-f0-9]{40}$/u;
const HASH = /^(?!0+$)[a-f0-9]{64}$/u;
const positive = n => Number.isSafeInteger(n) && n > 0;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const inside = (base, path) => {
  const rel = relative(base, path);
  return !rel || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

function legacyBytes(path) {
  requireBuild(typeof path === 'string' && isAbsolute(path), 'RC.2 入口必须是绝对路径');
  const stat = lstatSync(path);
  requireBuild(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= MAX_HTML, 'RC.2 入口必须是有界普通 HTML 文件');
  const bytes = readFileSync(path);
  requireBuild(bytes.length === stat.size, 'RC.2 入口在读取期间变化');
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  return bytes;
}

function parameters(platform, legacy) {
  requireBuild(PLATFORMS.includes(platform), '只支持 linux/amd64 或 linux/arm64 Relay');
  const localNode = `node@${process.versions.node}:${process.platform}/${process.arch}`;
  // pnpm、Vite、Rolldown、运行时固定摘要及基础镜像的版本来自选定 Git 树，由 P1 按实际输入绑定。
  return {
    pwa: JSON.stringify([localNode, 'vite-channel-v1', '/versions/<id>/', '/app', SITE, `legacy-sha256:${hash(legacy)}`]),
    relay: JSON.stringify(['buildx-load-save-v1', platform, 'relay/Dockerfile', 'PI_AIR_RELAY_BUILD=<id>']),
    host: JSON.stringify([localNode, 'host-build-package+mac-core-v1', 'darwin-arm64+x64', 'zip-x-mm-6', SITE]),
  };
}

export function buildParameters({ platform, legacyHtml }) {
  return parameters(platform, legacyBytes(legacyHtml));
}

async function directory(path, privateDir = false) {
  requireBuild(typeof path === 'string' && isAbsolute(path) && path !== '/', '构建目录必须为绝对路径');
  const stat = await lstat(path);
  requireBuild(stat.isDirectory() && await realpath(path) === path && (!privateDir ||
    stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700), '构建目录必须为直接目录，候选和 HOME 必须私有');
}

function checkPlan(plan, state, floor, inputs, metadata) {
  requireBuild(plan.baseDigest === (state === null ? null : state?.digest), '候选版本基线已变化');
  if (state !== null) {
    requireBuild(HASH.test(state?.digest ?? '') && hash(JSON.stringify(state.catalog)) === state.digest, '候选基线目录摘要不匹配');
  }
  for (const name of COMPONENTS) {
    const value = plan.components?.[name];
    requireBuild(positive(value?.id) && ['build', 'keep', 'reuse'].includes(value.action) && value.input === inputs[name],
      '选定来源、构建参数与计划指纹不匹配');
    const prior = state?.catalog?.builds?.[name]?.find(build => build.id === value.id);
    const { outer, control, session } = metadata;
    if (value.action === 'build') {
      const base = state === null ? 0 : state.highWater?.[name];
      const highWater = Math.max(base, floor?.highWater[name] ?? 0);
      requireBuild(!prior && Number.isSafeInteger(base) && base >= 0 && value.id === highWater + 1, '构建编号未按候选基线分配');
    } else {
      requireBuild(prior?.input === value.input && prior.outer === outer &&
        (name === 'relay' || prior.control === control && prior.session === session) &&
        (name !== 'host' || isKnownHostData(prior.data)), '复用构建与实际来源协议、指纹或数据格式不匹配');
    }
  }
}

const READ_PROTOCOL = `
  import { readFileSync, realpathSync } from 'node:fs';
  import { join } from 'node:path';
  import { pathToFileURL } from 'node:url';
  const base = join(process.cwd(), 'packages/protocol');
  const { exports } = JSON.parse(readFileSync(join(base, 'package.json')));
  async function get(name, key) {
    const path = exports['./' + name];
    if (typeof path !== 'string' || !/^\\.\\/dist\\/(?:[\\w-]+\\/)*[\\w-]+\\.js$/u.test(path)) throw new Error();
    const file = join(base, path);
    if (realpathSync(file) !== file) throw new Error();
    return (await import(pathToFileURL(file).href))[key];
  }
  console.log(JSON.stringify({ outer: await get('outer', 'PROTOCOL_VERSION'),
    control: await get('control', 'CONTROL_VERSION'), session: await get('session', 'PROTOCOL_VERSION') }));
`;
const MAKE_CORE = `
  import { join } from 'node:path';
  import { pathToFileURL } from 'node:url';
  const { buildMacCore } = await import(pathToFileURL(join(process.cwd(), 'scripts/lib/channel-mac-bundle.mjs')));
  const [build, arch, runtime, output] = process.argv.slice(1);
  console.log(JSON.stringify(await buildMacCore({ build: Number(build), arch, runtime, output })));
`;

async function metadataFrom(run) {
  const result = jsonResult(await run('选定来源的协议元数据读取', process.execPath, ['--input-type=module', '--eval', READ_PROTOCOL]),
    '选定来源未导出有效协议版本');
  requireBuild(['outer', 'control', 'session'].every(key => positive(result?.[key])), '选定来源未导出有效协议版本');
  return { outer: result.outer, control: result.control, session: result.session };
}

async function allSettled(jobs) {
  const results = await Promise.allSettled(jobs);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return results.map(result => result.value);
}

async function buildPwa({ run, scratch, legacy, id }) {
  const snapshot = join(scratch, 'legacy.html');
  const output = join(scratch, 'pwa');
  await writeFile(snapshot, legacy, { flag: 'wx', mode: 0o600 });
  const proof = jsonResult(await run('PWA 版本及选择器构建', process.execPath, ['pwa/scripts/channel-build.mjs', String(id), output, snapshot]),
    'PWA 成品回执无效');
  const version = join(output, 'versions', String(id));
  const shell = join(output, 'shell');
  await Promise.all([output, join(output, 'versions'), version, shell].map(path => directory(path)));
  const index = fileSummary(join(version, 'index.json'));
  const entry = fileSummary(join(shell, 'index.html'));
  requireBuild(proof?.id === id && positive(proof.cache) && index.bytes > 0 && HASH.test(proof.indexSha256 ?? '') &&
    index.sha256 === proof.indexSha256 && entry.bytes > 0 && entry.bytes <= MAX_HTML, 'PWA 资源索引或稳定入口不符');
  const html = await readFile(join(shell, 'index.html'), 'utf8');
  const captures = [...html.matchAll(/(?:^|\n)window\.__PI_AIR_LEGACY_HTML__=("(?:[^"\\\r\n]|\\.)*");\n/gu)];
  requireBuild(captures.length === 1 && hash(JSON.parse(captures[0][1])) === hash(legacy), 'PWA 壳未绑定选定的 RC.2 入口');
  return { cache: proof.cache, indexSha256: index.sha256 };
}

async function macCore({ arch, run, runtimeDir, coreDir, id }) {
  const runtime = join(runtimeDir, `${arch}.tar.xz`);
  const output = join(coreDir, `${arch}.zip`);
  requireBuild((await lstat(runtime)).isFile() && await realpath(runtime) === runtime, 'Node 运行时归档不是直接的普通文件');
  const reported = jsonResult(await run(`macOS ${arch} 核心构建及离线加载`, process.execPath,
    ['--input-type=module', '--eval', MAKE_CORE, '--', String(id), arch, runtime, output]), 'macOS 核心回执无效');
  const actual = fileSummary(output);
  requireBuild(actual.bytes > 0 && isDeepStrictEqual(actual, reported), 'macOS 核心归档回执与产物不符');
  const bytes = await run(`macOS ${arch} 核心清单读取`, '/usr/bin/unzip', ['-p', output, 'app/files.json'],
    { maxBuffer: 16 * 1024 * 1024 });
  let index;
  try { index = JSON.parse(bytes); }
  catch { throw new Error('macOS 核心清单无效'); }
  const core = index?.core;
  requireBuild(core?.arch === arch && core.build === id, 'macOS 核心架构或编号不符');
  requireBuild(core.data === CURRENT_DATA, 'macOS 新构建必须使用当前 Host 数据格式');
  validateIndex(index, validateCore({ ...core, files: hash(bytes) }));
  const pkg = await run(`macOS ${arch} Host 包声明读取`, '/usr/bin/unzip', ['-p', output, `app/${HOST_PACKAGE}`],
    { maxBuffer: MAX_PACKAGE_JSON });
  verifyPackagedHost(pkg, index);
  return [arch, { actual, data: core.data }];
}

async function buildHost({ run, scratch, runtimeDir, id, cwd }) {
  await directory(runtimeDir);
  const { packageManager } = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'));
  const pnpm = (await run('pnpm 版本核对', 'pnpm', ['--version'])).trim();
  requireBuild(/^\d+\.\d+\.\d+$/u.test(pnpm) && packageManager === `pnpm@${pnpm}`, 'pnpm 与选定来源的版本锁定不符');
  // Protocol 由主控预构建；复用 Host 真实 prepack 的其余两个步骤，避免在两架构子进程中争写 dist。
  await run('Host TypeScript 构建', 'pnpm', ['--filter', '@yefengr/pi-air', 'run', 'build']);
  await run('Host CLI 和 Worker 打包', process.execPath, ['host/scripts/build-package.mjs']);
  const coreDir = join(scratch, 'cores', String(id));
  await mkdir(coreDir, { recursive: true, mode: 0o700 });
  const cores = Object.fromEntries(await allSettled(ARCHES.map(arch => macCore({ arch, run, runtimeDir, coreDir, id }))));
  requireBuild(cores.arm64.data === cores.x64.data, '两架构的 Host 数据格式不一致');
  return { data: cores.arm64.data, payloads: Object.fromEntries(ARCHES.map(arch => [arch, cores[arch].actual])) };
}

async function publishCandidate(stage, scratch, builds) {
  const paths = [builds.pwa && ['pwa/versions', 'versions'], builds.pwa && ['pwa/shell', 'shell'],
    builds.host && ['cores', 'cores'], builds.relay && ['relay.tar', 'relay.tar']].filter(Boolean);
  const moved = [];
  try {
    requireBuild((await readdir(stage)).every(name => join(stage, name) === scratch), '候选目录在构建期间变化');
    for (const [source, name] of paths) {
      const target = join(stage, name);
      await rename(join(scratch, source), target);
      moved.push(target);
    }
  } catch (error) {
    await Promise.all(moved.map(path => rm(path, { recursive: true, force: true })));
    throw error;
  }
}

export async function buildCandidate({ cwd, stage, plan, state, floor, platform, runtimeDir, legacyHtml, home }, deps = {}) {
  requireBuild(plan?.channel === 'preview' && plan.mode === 'fast', '正式晋升不得进入构建入口');
  requireBuild(plan.changed === true && typeof plan.sha === 'string' && SHA.test(plan.sha), '候选缺少实际变化或完整来源提交');
  validateChannelFloor(floor);
  await Promise.all([directory(cwd), directory(stage, true), directory(home, true)]);
  requireBuild(cwd !== CONTROL_ROOT && !inside(cwd, stage) && !inside(stage, cwd) && !inside(cwd, home) &&
    !inside(stage, home) && !inside(home, stage) && (await readdir(stage)).length === 0, '需提供独立干净源码、空候选目录和临时 HOME');
  const legacy = legacyBytes(legacyHtml);
  const buildInputs = parameters(platform, legacy);
  const cleanHome = await mkdtemp(join(home, 'candidate-home-'));
  let scratch;
  try {
    if (!deps.run) await prepareBuildTools(cleanHome, { docker: plan.components.relay.action === 'build' });
    const run = runner(deps.run ?? runBuildCommand, cwd, buildEnv(cleanHome));
    await checkSource(run, cwd, plan.sha);
    requireBuild((await readFile(join(cwd, '.node-version'), 'utf8')).trim() === process.versions.node, 'Node 与选定来源的版本锁定不符');
    const inputs = (deps.inputs ?? componentInputs)({ cwd, sha: plan.sha, parameters: buildInputs });
    const meta = await metadataFrom(run);
    checkPlan(plan, state, floor, inputs, meta);
    scratch = await mkdtemp(join(stage, '.build-'));
    const actions = { pwa: buildPwa, relay: buildRelay, host: buildHost };
    const jobs = COMPONENTS.filter(name => plan.components[name].action === 'build');
    const builds = Object.fromEntries(await allSettled(jobs.map(async name => {
      const { id, input } = plan.components[name];
      const artifact = await actions[name]({ run, cwd, scratch, legacy, platform, runtimeDir, id, sha: plan.sha });
      return [name, { id, input, ...(name === 'relay' ? { outer: meta.outer } : meta), ...artifact }];
    })));
    await checkSource(run, cwd, plan.sha);
    await publishCandidate(stage, scratch, builds);
    return { builds };
  } finally {
    await Promise.all([scratch && rm(scratch, { recursive: true, force: true }), rm(cleanHome, { recursive: true, force: true })]);
  }
}
