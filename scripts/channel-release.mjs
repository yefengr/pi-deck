import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { buildCandidate, buildParameters } from './lib/channel-build.mjs';
import { buildEnv, prepareBuildTools } from './lib/channel-build-process.mjs';
import { componentInputs } from './lib/channel-inputs.mjs';
import { assembleChannel, planChannel, verifyChannelSource } from './lib/channel-plan.mjs';
import { currentController, verifySourceGate } from './lib/channel-gate.mjs';
import { RELEASE_REPO } from '../pwa/src/release/repository.ts';
import { prepareDownloads, verifyDownloads } from './lib/channel-downloads.mjs';
import { publishGitHub, verifyAttachmentSource } from './lib/channel-github.mjs';
import { proofBinding, readProof, recordProof } from './lib/channel-proof.mjs';
import { startTiming } from './lib/channel-timing.mjs';
import { listCandidates, promoteCandidate } from './lib/channel-promote-controller.mjs';
import { channelServer, isJob, targetConfig } from './lib/channel-ssh.mjs';
import { fileSummary, SITE } from './lib/channel-mac-format.mjs';
import { need } from './lib/channel-transaction-files.mjs';
import { isSha } from './lib/verify-source.mjs';
import { parallel, run } from './lib/release-pr.mjs';

const PREVIOUS = 'd81c75a6c8862fe669f1743c696a8cdbc56ac005';
const proofDir = resolve('.pi/tmp/channel-proof');
const numeric = value => /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
const flags = ['stable', 'initialize', 'authorize', 'authorize-github', 'require-full-macos'];
const argsByMode = {
  candidates: [],
  verify: ['sha', 'base', 'full-macos'],
  receipt: ['generation'],
  abandon: ['job', 'authorize'],
  publish: ['resume', 'sha', 'main', 'base', 'head', 'pr', 'run', 'attempt', 'main-run', 'main-attempt', 'repo', 'legacy', 'runtime', 'force', 'bump', 'promote', 'target', ...flags],
};

export function channelArguments([action, ...args], repository = RELEASE_REPO) {
  need(Object.hasOwn(argsByMode, action), '请选择 verify、publish、candidates、receipt 或 abandon');
  const options = Object.fromEntries(argsByMode[action].map(key => [key, { type: flags.includes(key) || key === 'full-macos' ? 'boolean' : 'string' }]));
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  need(new Set(tokens.map(t => t.name)).size === tokens.length, '重复参数');
  if (action === 'candidates') return { action };
  if (action === 'abandon') {
    need(isJob(values.job) && values.authorize, '弃发须明确授权并提供原任务 ID');
    return { action, job: values.job };
  }
  if (action === 'receipt') {
    need(numeric(values.generation), '须提供正整数 generation');
    return { action, generation: Number(values.generation) };
  }
  const channel = values.stable ? 'stable' : 'preview';
  need(isSha(values.sha) && (values.stable || isSha(values.base)), '须提供完整 sha，Preview 另需 base');
  if (action === 'verify') {
    return { action, sha: values.sha, base: values.base, mode: 'fast', profile: values['full-macos'] ? 'full-macos' : 'scoped' };
  }
  const supplement = [values['main-run'], values['main-attempt']];
  need(supplement.every(v => v === undefined) || !values.stable && supplement.every(numeric), 'Preview 主干补验须同时绑定运行和轮次');
  need(!values.stable || !values['require-full-macos'], '仅 Preview 可断言完整取证');
  need(values['authorize-github'] && values.repo === repository, '须明确授权 GitHub 发布并指定当前源码仓库');
  need(values.resume === undefined || isJob(values.resume), '续办须提供原任务 ID');
  need(values.authorize && isSha(values.main) && values.legacy &&
    (values.repo === 'yefengr/pi-air' || values.repo === 'yefengr/pi-deck' && !values.stable), '须明确授权并提供允许的仓库、主干与入口');
  if (values.stable) {
    // 只读查重允许不带 target，命中时不再占号。
    need(numeric(values.promote) && ['initialize', 'runtime', 'force', 'bump', 'base', 'head', 'pr', 'run', 'attempt']
      .every(key => !Object.hasOwn(values, key)), '正式版只能晋升指定成功 Preview，不能指定构建或新验证轮次');
  } else {
    need(values.promote === undefined && values.target === undefined && values.sha === values.main && isSha(values.head) &&
      [values.pr, values.run, values.attempt].every(numeric), 'Preview 须提供主干来源、PR 与轮次，不能指定晋升或正式号');
  }
  need(!values.initialize || channel === 'preview' && !values.bump && !values.force, '首次仅允许默认 Preview');
  return { action, channel, ...values, initialize: Boolean(values.initialize), promoteGeneration: values.promote ? Number(values.promote) : undefined };
}

async function checkout(scratch, sha, install = true) {
  const home = join(scratch, 'home');
  mkdirSync(home, { mode: 0o700 });
  await prepareBuildTools(home);
  const cwd = join(scratch, 'source');
  const env = { ...buildEnv(home), GIT_ALLOW_PROTOCOL: 'file', PATH: `/opt/homebrew/opt/openssl@3/bin:${buildEnv(home).PATH}` };
  delete env.NODE_ENV;
  delete env.npm_config_offline;
  await run('git', ['--no-replace-objects', 'clone', '--quiet', '--local', '--no-hardlinks', '--no-checkout', '.', cwd], { env });
  await run('git', ['--no-replace-objects', 'checkout', '--detach', '--quiet', sha], { cwd, env });
  env.GIT_ALLOW_PROTOCOL = '';
  if (install) {
    await run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], { cwd, env });
    await run('pnpm', ['--filter', '@pi-air/protocol', 'build'], { cwd, env });
  }
  return { home, cwd, env };
}

async function siteImage({ scratch, platform, stage, main }) {
  const file = join(scratch, 'image-id');
  await run('docker', ['buildx', 'build', '--load', '--platform', platform, '--iidfile', file, '--label',
    `org.opencontainers.image.revision=${main}`, '-f', 'scripts/channel-site/Dockerfile', '.']);
  const image = readFileSync(file, 'utf8').trim();
  need(/^sha256:[a-f0-9]{64}$/.test(image), '站点镜像无效');
  await run('node', ['scripts/test/channel-nginx-smoke.mjs', image]);
  await run('docker', ['image', 'save', '--output', join(stage, 'site.tar'), image]);
  return image;
}

export function releasePlan(input, remote, inputs, cwd) {
  const { sha, main, channel, initialize, force, bump } = input;
  const { sourceRecord, state, floor, pending } = remote;
  need(pending ? pending.status === 'reserved' && isJob(input.resume) && pending.job === input.resume : !input.resume,
    '预约不存在或已被占用，请凭原任务 ID 和代次核对回执');
  need(channel === 'preview' && initialize === (state === null) && !input.promoteGeneration && !sourceRecord, '远端基线不符');
  const previous = state?.catalog.channels[channel][0]?.sha ?? PREVIOUS;
  verifyChannelSource({ cwd, sha, main, previous });
  const options = { state, floor, inputs, sha, channel, force, bump };
  const plan = planChannel(options);
  return { options, plan, previous };
}

async function trustedController(main) {
  const git = (...args) => run('git', ['--no-replace-objects', ...args]);
  need(await git('rev-parse', 'HEAD') === main && !(await git('status', '--porcelain=v1', '--untracked-files=all')),
    '渠道操作须从已核对的干净 main 检出执行');
}

// 区分本轮的 GitHub 公开与网站接管。所有重型上传在公开前完成，失败时只输出安全的对账标识。
export async function distributeCandidate({ stage, spec, server, download, files, recheck, checkLocal, step },
  { publishRelease = publishGitHub, checkLinks = verifyDownloads } = {}) {
  const { plan, evidence } = spec;
  const { repo } = evidence.gate;
  const { generation, version } = plan;
  const { job } = server;
  const owns = pending => need(pending?.status === 'reserved' && pending.job === job && pending.generation === generation &&
    pending.version === version && pending.sha === plan.sha && pending.channel === plan.channel, '分发预约不一致');
  await step('upload', () => server.upload(stage, spec));
  await recheck();
  console.log(`即将预约 ${job} · ${version} · receipt --generation ${generation}`);
  let phase = 'reserve';
  try {
    owns(await step(phase, () => server.reserve()));
    phase = 'github';
    const verifiedSource = evidence.attachment && { releaseId: evidence.attachment.releaseId, assets: evidence.attachment.assets };
    const github = await step(phase, () => publishRelease({ repo, plan, download, files, step, verifiedSource,
      beforePublish: async () => {
        await recheck(true);
        owns(await server.receipt(generation));
      },
      verifyLinks: async ({ range } = {}) => {
        await checkLinks({ repo, plan, download, step, range });
        if (evidence.gate.legacyLinks) await checkLinks({ repo, plan, download, step, range, legacyLink: true });
      },
    }));
    phase = 'dispatch';
    await checkLocal();
    need(await step(phase, () => server.start(github)) === job, '接管任务身份不符');
    return { status: 'dispatched', job, channel: plan.channel, version, generation, sha: plan.sha, github };
  } catch (error) {
    const why = !error?.code && error instanceof Error ? error.message : '操作未确认';
    throw new Error(`${phase}：${why}。请先核对 ${job}、${version} 和 receipt --generation ${generation}，不要直接重发。`);
  }
}

async function publish(input, scratch, server, mark) {
  const cwd = process.cwd();
  const { sha, channel, main, repo, head, pr, base, attempt, promoteGeneration, initialize } = input;
  const legacyHtml = resolve(input.legacy);
  const times = {};
  async function step(name, task) {
    const start = Date.now();
    let ok = false;
    try {
      const result = await task();
      ok = true;
      return result;
    } finally {
      times[name] = Date.now() - start;
      mark('step', { name, start, ms: times[name], ok });
      console.log(`${name}: ${times[name]} ms`);
    }
  }
  const remote = await step('baseline', () => server.inspect(promoteGeneration));
  if (channel === 'stable') return promoteCandidate({ input, remote, scratch, server, proofDir, step, times, mark,
    checkLocal: () => trustedController(main), distribute: distributeCandidate });
  const { state, platform } = remote;
  const parameters = buildParameters({ platform, legacyHtml });
  const inputs = componentInputs({ cwd, sha, parameters });
  const { options, plan, previous } = releasePlan(input, remote, inputs, cwd);
  if (!plan.changed) return { status: 'unchanged', channel, sha };
  mark('plan', { job: server.job, generation: plan.generation, version: plan.version, sha, channel, wrapHost: plan.wrapHost });
  const binding = await proofBinding({ cwd, sha, base: previous, mode: plan.mode });
  const request = { cwd, repo, sha, main, channel, runId: input.run, attempt, pr, head, base,
    mainRunId: input['main-run'], mainAttempt: input['main-attempt'] };
  const gate = await step('verify', () => verifySourceGate(request));
  mark('gate', gate);
  const proof = readProof(proofDir, binding, gate, input['require-full-macos']);
  console.log(`本机验证：${proof.profile} · ${proof.requiredScope.join('、')} · ${proof.executedSha}`);
  const { home, cwd: source } = await step('install', () => checkout(scratch, sha));
  const stage = join(scratch, 'stage');
  mkdirSync(stage, { mode: 0o700 });
  const runtimeDir = input.runtime && resolve(input.runtime);
  need(plan.components.host.action !== 'build' || runtimeDir, '构建 Host 须指定两架构运行时目录');
  const { builds } = await step('candidate', () => buildCandidate({ cwd: source, stage, plan, state, floor: options.floor, platform, runtimeDir, legacyHtml, home }));
  const image = initialize ? await step('site', () => siteImage({ scratch, platform, stage, main })) : remote.siteImage;
  const { download, files } = await step('packages', () => prepareDownloads({ repo, plan, state, builds, stage, scratch,
    verifySource: verifyAttachmentSource }));
  const added = plan.wrapHost ? download : undefined;
  const { catalog } = assembleChannel(options, plan, { builds, download: added });
  need(isDeepStrictEqual(catalog.downloads.find(row => row.channel === channel && row.host === plan.components.host.id), download),
    '安装包与发布目录不一致');
  const evidence = { authorized: true, githubAuthorized: true, site: SITE, tree: gate.tree, gate, proof, parameters, platform, siteImage: image,
    legacyHtmlSha256: fileSummary(legacyHtml).sha256, startedAt: Date.now(), timings: times, retries: Number(gate.attempt) - 1 };
  const spec = { options, plan, builds, download: added, evidence, initialize, promoteGeneration, resume: input.resume };
  const checkLocal = async () => {
    await trustedController(main);
    need(isDeepStrictEqual(readProof(proofDir, binding, gate, input['require-full-macos']), proof), '上传期间验证证据发生变化');
  };
  const recheck = async () => {
    const [latest] = await parallel([verifySourceGate(request), checkLocal()]);
    need(isDeepStrictEqual(gate, latest), '上传期间来源门禁发生变化');
  };
  return { ...await distributeCandidate({ stage, spec, server, download, files, recheck, checkLocal, step }), times };
}

async function verify(input, scratch, mark) {
  const control = process.cwd();
  const main = await currentController(control, RELEASE_REPO);
  await trustedController(main);
  need(process.platform === 'darwin' && await run('git', ['--no-replace-objects', 'rev-parse', 'origin/main']) === main,
    '须在已同步 origin/main 的 Mac 控制端取证');
  if (input.mode === 'fast') await run('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', main, input.sha]);
  verifyChannelSource({ cwd: control, sha: input.sha, main: input.sha, previous: input.base });
  const binding = await proofBinding({ cwd: control, ...input });
  return recordProof({ root: proofDir, binding, sha: input.sha, profile: input.profile, mark, prepare: async () => {
    const { cwd, env } = await checkout(scratch, input.sha, false);
    // 仓库外打包冒烟没有 packageManager。只在隔离 HOME 注册已复制的锁定版，禁止 Corepack 联网找默认版本。
    if (input.profile === 'full-macos') {
      const version = binding.environment.at(-1);
      need(/^\d+\.\d+\.\d+$/.test(version), 'pnpm 版本不明');
      await run('corepack', ['install', '-g', `pnpm@${version}`], { cwd, env });
    }
    env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), 'Library/Caches/ms-playwright');
    const git = (...args) => run('git', ['--no-replace-objects', ...args], { cwd, env });
    return { cwd, env, check: async () => {
      need(await git('rev-parse', 'HEAD') === input.sha && !(await git('status', '--porcelain=v1', '--untracked-files=all')),
        '验证检出或提交变化');
    } };
  } });
}

async function operate(input, mark) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), `air-channel-${randomUUID()}-`));
  let server;
  try {
    if (input.action === 'verify') return await verify(input, scratch, mark);
    if (input.action === 'publish' || input.action === 'abandon') {
      need(process.stdin.isTTY && process.platform === 'darwin', '请在独立 Mac 终端执行');
      await trustedController(input.action === 'publish' ? input.main : await currentController(process.cwd(), RELEASE_REPO));
    }
    if (input.action === 'candidates') await trustedController(await run('git', ['--no-replace-objects', 'rev-parse', 'origin/main']));
    server = await channelServer({ target: targetConfig('deploy.air.channels.env'), scratch });
    if (input.action === 'receipt') return await server.receipt(input.generation);
    if (input.action === 'candidates') {
      const cwd = process.cwd();
      const facts = await server.candidates();
      let main;
      try {
        const checked = await currentController(cwd, RELEASE_REPO);
        await trustedController(checked);
        main = checked;
      } catch { /* 可展示受管目录，但不能凭本地引用判定源码可晋升。 */ }
      return { status: 'candidates', reserved: facts.reserved, rows: listCandidates(facts, { cwd, repo: RELEASE_REPO, main }) };
    }
    if (input.action === 'abandon') {
      const receipt = await server.abandon(input.job);
      need(receipt?.job === input.job && receipt.status === 'failed', '弃发未确认，请先查询回执');
      return { status: 'abandoned', receipt };
    }
    return await publish(input, scratch, server, mark);
  } finally {
    try { await server?.close(); } finally { if (existsSync(scratch)) rmSync(scratch, { recursive: true, force: true }); }
  }
}

export async function main(args) {
  const input = channelArguments(args);
  const timing = startTiming(input, resolve('.pi/tmp/channel-timing'));
  timing.mark('start');
  let result = { status: 'failed' };
  try {
    result = await operate(input, timing.mark);
    return result;
  } finally { timing.finish(result); }
}

if (import.meta.main) {
  try {
    const result = await main(process.argv.slice(2));
    console.log(JSON.stringify(result));
    const ok = process.argv[2] === 'receipt' ? result?.status === 'success' :
      ['passed', 'dispatched', 'abandoned', 'unchanged', 'candidates', 'already-promoted'].includes(result?.status);
    if (!ok) process.exitCode = 1;
  } catch (error) {
    console.error(error?.code || !(error instanceof Error) ? '渠道操作未确认，请核对本地输入及远端回执。' : error.message);
    process.exitCode = 1;
  }
}
