import { spawn } from 'node:child_process';
import { closeSync, cpSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { planChannel } from './channel-plan.mjs';
import { candidateRows, carrierFor, promotionInfo, promotionPlan } from './channel-promotion.mjs';
import { checkReservation, promotionContext } from './channel-reservation.mjs';
export { verifyPreviewProof } from './channel-promotion.mjs';
import {
  abandonChannel, buildsNewShell, channelReceipt, publishChannel, readChannelState, readDistribution, reserveChannel,
} from './channel-transaction.mjs';
import { checkRoot, checkStage, directory, need } from './channel-transaction-files.mjs';
import { pathsFor, readJson, readState } from './channel-transaction-state.mjs';
import { SITE } from './channel-mac-format.mjs';

const JOB = /^job-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const ACCEPT_TIMEOUT = 60_000;

export function findPreview(root, generation) {
  return promotionInfo(promotionContext(root), generation).sourceRecord;
}

export function deploymentInfo(root, generation) {
  const state = readChannelState(root);
  const paths = pathsFor(root);
  const stored = state && readState(paths, checkRoot(root));
  const evidence = stored?.operation.evidence;
  return { state, ...readDistribution(root), platform: `linux/${process.arch === 'x64' ? 'amd64' : process.arch}`,
    siteImage: evidence?.siteImage, legacyHtmlSha256: evidence?.legacyHtmlSha256,
    ...(generation ? promotionInfo(promotionContext(root), generation) : {}) };
}

export function availablePreviews(root) {
  const ctx = promotionContext(root);
  const { pending } = ctx;
  const reserved = pending && { job: pending.job, channel: pending.intent.plan.channel, generation: pending.intent.plan.generation,
    version: pending.intent.plan.version, sha: pending.intent.plan.sha, promoteGeneration: pending.intent.promoteGeneration };
  return { state: ctx.state, floor: ctx.floor, reserved, rows: candidateRows(ctx) };
}

export async function inspectPromotion(root, generation, resume, spec, adapter) {
  const ctx = promotionContext(root);
  const { state, floor, saved, pending, paths, dev } = ctx;
  const owner = spec ? spec.job : resume;
  need(pending ? pending.job === owner && pending.intent.plan.channel === 'stable' &&
    pending.intent.promoteGeneration === generation : !owner, '晋升预约或来源已变化');
  const { plan, sourceRecord } = promotionPlan(ctx, generation);
  if (pending) need(isDeepStrictEqual(pending.intent.plan, plan), '晋升意图已变化');
  if (spec) {
    const args = candidate(root, join(root, spec.job, 'stage'), spec);
    checkReservation(paths, dev, args);
  }
  const { siteImage, legacyHtmlSha256 } = saved.operation.evidence;
  const carrier = carrierFor(ctx, plan);
  const { preflightPromotion } = await import('./channel-preflight.mjs');
  const checks = await preflightPromotion({ root, state, plan, siteImage, legacyHtmlSha256, recheck: Boolean(spec) }, adapter);
  const latest = promotionContext(root);
  need(isDeepStrictEqual(latest.state, state) && isDeepStrictEqual(latest.floor, floor) &&
    isDeepStrictEqual(latest.pending, pending) && checks.shellSha256 === latest.saved.active.shellSha256, '预检期间基线或预约变化');
  return { ...checks, digest: state.digest, floor, siteImage, legacyHtmlSha256, plan, sourceRecord, carrier };
}

function candidate(root, stage, spec) {
  checkStage(root, stage, checkRoot(root));
  const { job, resume, options, plan, builds, download, evidence, initialize, promoteGeneration } = spec;
  const { gate } = evidence;
  const previous = deploymentInfo(root, promoteGeneration);
  need(JOB.test(job) && evidence.site === SITE && evidence.authorized === true && evidence.githubAuthorized === true &&
    gate?.tree === evidence.tree && gate.sha === plan.sha && gate.channel === plan.channel &&
    (plan.channel === 'stable' ? gate.mode === 'promote' && gate.repo === 'yefengr/pi-air' :
      ['full', 'quick'].includes(gate.mode) && ['yefengr/pi-air', 'yefengr/pi-deck'].includes(gate.repo)), '发布未获核验');
  need(evidence.platform === previous.platform && (previous.state === null ? initialize && plan.channel === 'preview' :
    !initialize && previous.siteImage === evidence.siteImage && previous.legacyHtmlSha256 === evidence.legacyHtmlSha256), '站点基线变化');
  need(isDeepStrictEqual(options.state, previous.state) && isDeepStrictEqual(options.floor, previous.floor) &&
    isDeepStrictEqual(plan, planChannel(options)) && plan.changed &&
    (options.promote ? previous.sourceRecord?.sha === plan.sha && previous.sourceRecord.version === options.promote : !promoteGeneration),
  '发布计划已过期');
  return { root, stage, job, resume, options, plan, artifacts: { builds, download }, evidence, initialize, promoteGeneration };
}

export function reserveJob(root, stage, spec) {
  return reserveChannel(candidate(root, stage, spec));
}

export async function activateJob(root, stage, spec, adapter, onAccepted) {
  const args = candidate(root, stage, spec);
  // 历史晋升不能将整个站点壳倒退到来源版本。
  if (!buildsNewShell(args)) {
    const shell = join(pathsFor(root).generations, String(args.options.state.catalog.generation), 'shell');
    directory(shell);
    cpSync(shell, join(stage, 'shell'), { recursive: true, errorOnExist: true, force: false });
  }
  return publishChannel({ ...args, onAccepted }, adapter);
}

// 父进程不持发布锁。子进程落盘接管后才应答；SSH 断开不会终止它或释放预约。
export function launchActivation(entry, dir) {
  const log = openSync(join(dir, 'operation.log'), 'ax', 0o600);
  let child;
  try {
    child = spawn(process.execPath, [entry, 'activate'], { cwd: dir, detached: true, stdio: ['ignore', log, log, 'ipc'] });
  } finally { closeSync(log); }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(fail, ACCEPT_TIMEOUT);
    function finish() {
      clearTimeout(timeout);
      if (child.connected) child.disconnect();
      child.unref();
    }
    function fail() {
      finish();
      reject(new Error('后台任务未确认接管，请核对回执'));
    }
    child.once('error', fail);
    child.once('exit', fail);
    child.once('message', message => {
      if (message !== 'accepted') return fail();
      child.off('exit', fail);
      finish();
      resolve({ status: 'dispatched', job: basename(dir) });
    });
  });
}

function accepted() {
  if (process.connected) process.send('accepted', () => {});
}

export async function jobMain([action, argument, resume, ...extra]) {
  const number = /^[1-9][0-9]*$/u.test(argument) && Number.isSafeInteger(Number(argument));
  need(!extra.length && (action === 'preflight-promotion' ? number && (resume === undefined || JOB.test(resume)) :
    resume === undefined && (action === 'abandon' ? JOB.test(argument) : action === 'receipt' ? number :
      argument === undefined || action === 'inspect' && number)), '远端参数不符');
  const entry = fileURLToPath(import.meta.url);
  const dir = resolve(dirname(entry), '../..');
  const root = dirname(dir);
  const stage = join(dir, 'stage');
  need(JOB.test(basename(dir)), '工作目录不合法');
  checkStage(root, dir, checkRoot(root));
  if (action === 'inspect') return deploymentInfo(root, argument ? Number(argument) : undefined);
  if (action === 'candidates') return availablePreviews(root);
  if (action === 'receipt') return channelReceipt(root, Number(argument));
  need(process.platform === 'linux' && process.versions.node.startsWith('24.'), '发布环境不受支持');
  if (action === 'abandon') return abandonChannel(root, argument);
  if (action === 'preflight-promotion') return inspectPromotion(root, Number(argument), resume);
  const spec = readJson(join(dir, 'job.json'));
  need(spec.job === basename(dir) && !Object.hasOwn(spec.evidence, 'github'), '发布任务归属异常');
  if (action === 'reserve') return reserveJob(root, stage, spec);
  if (action === 'recheck-promotion') return inspectPromotion(root, spec.promoteGeneration, undefined, spec);
  need(action === 'start' || action === 'activate', '未知操作');
  spec.evidence.github = readJson(join(dir, 'github.json'));
  if (action === 'start') return launchActivation(entry, dir);
  const { dockerAdapter } = await import('./channel-docker.mjs');
  const result = await activateJob(root, stage, spec, dockerAdapter(), accepted);
  if (['success', 'failed', 'rolled-back'].includes(result.status)) {
    for (const path of [stage, join(dir, 'packages'), join(dir, 'scripts')]) {
      try { rmSync(path, { recursive: true, force: true }); }
      catch { result.jobCleanup = 'pending'; }
    }
  }
  return result;
}

if (import.meta.main) {
  const output = value => {
    const text = JSON.stringify(value);
    if (process.argv[2] !== 'activate') return console.log(text);
    writeFileSync(join(process.cwd(), 'result.json'), text, { flag: 'wx', mode: 0o600 });
  };
  try { output(await jobMain(process.argv.slice(2))); }
  catch {
    output({ status: 'unconfirmed' });
    if (process.argv[2] === 'activate') process.exitCode = 1;
  }
}
