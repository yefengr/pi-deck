import { cpSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { planChannel } from './channel-plan.mjs';
import { channelReceipt, publishChannel, readChannelState } from './channel-transaction.mjs';
import { checkRoot, checkStage, directory, need, regular } from './channel-transaction-files.mjs';
import { pathsFor, readJson, readState } from './channel-transaction-state.mjs';
import { wrapMacCore } from './channel-mac-bundle.mjs';
import { SITE } from './channel-mac-format.mjs';

// SSH 断开不改变发布意图。仅已明确启动的独立 job 有权进入远端事务。
export function findPreview(root, generation) {
  const receipt = channelReceipt(root, generation);
  need(receipt?.status === 'success' && receipt.channel === 'preview', '找不到指定代次的成功 Preview 回执');
  return { version: receipt.version, sha: receipt.sha };
}

export function deploymentInfo(root, generation) {
  const state = readChannelState(root);
  const paths = pathsFor(root);
  const stored = state && readState(paths, checkRoot(root));
  const evidence = stored?.operation.evidence;
  return { state, platform: `linux/${process.arch === 'x64' ? 'amd64' : process.arch}`,
    siteImage: evidence?.siteImage, legacyHtmlSha256: evidence?.legacyHtmlSha256,
    sourceRecord: generation ? findPreview(root, generation) : undefined };
}

export function wrapDownloads(root, stage, options, plan, builds) {
  if (!plan.wrapHost) return;
  const host = plan.components.host.id;
  const source = builds.host ?? options.state?.catalog.builds.host.find(build => build.id === host);
  need(source?.id === host, '未找到安装包主体');
  const folder = join(builds.host ? stage : pathsFor(root).privateDir, 'cores', String(host));
  need(realpathSync(folder) === folder, '安装包主体目录不可信');
  directory(folder);
  const channel = plan.channel;
  const target = join(stage, 'downloads', String(host), channel);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const download = { host, channel };
  for (const arch of ['arm64', 'x64']) {
    const file = join(folder, `${arch}.zip`);
    regular(file);
    download[arch] = wrapMacCore({ source: file, expected: source.payloads[arch], build: host, arch, channel,
      output: join(target, `${arch}.zip`) });
  }
  return download;
}

export async function activateJob(root, stage, job, adapter) {
  checkStage(root, stage, checkRoot(root));
  const { options, plan, builds, evidence, initialize } = job;
  const previous = deploymentInfo(root, job.promoteGeneration);
  need(evidence?.site === SITE && evidence.authorized === true && evidence.gate && evidence.proof &&
    evidence.proof.binding.mode === plan.mode && evidence.proof.binding.tree === evidence.tree &&
    evidence.proof.status === 'passed' && evidence.proof.binding.commands?.length > 0, '发布未获核验');
  need(evidence.platform === previous.platform && (previous.state === null ? initialize && plan.channel === 'preview' :
    !initialize && previous.siteImage === evidence.siteImage && previous.legacyHtmlSha256 === evidence.legacyHtmlSha256), '站点基线变化');
  need(isDeepStrictEqual(options.state, previous.state) && isDeepStrictEqual(plan, planChannel(options)) &&
    plan.changed && (!options.promote || previous.sourceRecord?.sha === plan.sha && previous.sourceRecord.version === options.promote), '发布计划已过期');
  // 复用版本或历史晋升时壳跟随当前可信控制端，绝不将站点壳倒退到历史代码。
  if (!builds.pwa || options.promote) {
    const shell = join(pathsFor(root).generations, String(previous.state.catalog.generation), 'shell');
    directory(shell);
    cpSync(shell, join(stage, 'shell'), { recursive: true, errorOnExist: true, force: false });
  }
  const download = wrapDownloads(root, stage, options, plan, builds);
  return publishChannel({ root, stage, options, plan, artifacts: { builds, download }, evidence, initialize }, adapter);
}

export async function jobMain([action, argument]) {
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const root = dirname(dir);
  const stage = join(dir, 'stage');
  need(/^job-[a-f0-9-]{36}$/.test(dir.split('/').at(-1)), '工作目录不合法');
  checkStage(root, dir, checkRoot(root));
  if (action === 'inspect') return deploymentInfo(root, argument ? Number(argument) : undefined);
  if (action === 'receipt') return channelReceipt(root, Number(argument));
  need(action === 'activate' && process.platform === 'linux' && process.versions.node.startsWith('24.'), '发布环境不受支持');
  const path = join(dir, 'job.json');
  need(lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(), '发布计划不合法');
  const job = readJson(path);
  const { dockerAdapter } = await import('./channel-docker.mjs');
  const result = await activateJob(root, stage, job, dockerAdapter());
  // 已有持久化终态才清理本次载荷；不明状态保留现场供对账。
  if (['success', 'failed', 'rolled-back'].includes(result.status)) {
    for (const path of [stage, join(dir, 'packages'), join(dir, 'scripts')]) {
      try { rmSync(path, { recursive: true, force: true }); }
      catch { result.jobCleanup = 'pending'; }
    }
  }
  return result;
}

if (import.meta.main) {
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const output = value => {
    const text = JSON.stringify(value);
    if (process.argv[2] !== 'activate') return console.log(text);
    writeFileSync(join(dir, 'result.json'), text, { flag: 'wx', mode: 0o600 });
  };
  try { output(await jobMain(process.argv.slice(2))); }
  catch {
    output({ status: 'unconfirmed' });
    if (process.argv[2] === 'activate') process.exitCode = 1;
  }
}
