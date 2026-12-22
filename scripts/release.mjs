import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { buildRelease, deployProduction, releaseTargets } from './lib/release-deploy.mjs';
import { mergeRelease, run } from './lib/release-pr.mjs';
import { acceptStaging, checkPublic } from './lib/release-standard.mjs';

const usage = '仅合并：pnpm merge|merge:standard [-m 提交标题]\n发布：pnpm release:fast|release:standard [--pwa] [--host] [--relay] [-m 提交标题] [--staging-only（仅常规）]';
const budgets = { fast: 180, standard: 1500 };

export function releaseOptions([mode, ...args]) {
  if (!Object.hasOwn(budgets, mode)) throw new Error(usage);
  const flag = { type: 'boolean', default: false };
  const { values } = parseArgs({ args, options: {
    host: flag, pwa: flag, relay: flag, 'staging-only': flag, 'merge-only': flag, help: flag, message: { type: 'string', short: 'm' },
  } });
  const { host, pwa, relay, message, help, 'staging-only': stagingOnly, 'merge-only': mergeOnly } = values;
  if (mergeOnly && (host || pwa || relay || stagingOnly)) throw new Error('仅合并不能指定部署组件或预发。');
  if (stagingOnly && mode !== 'standard') throw new Error(usage);
  if (message !== undefined && (!message.trim() || /[\r\n]/.test(message))) throw new Error('提交标题须为非空单行。');
  return { mode, host, pwa: pwa || (!mergeOnly && !host && !relay), relay, message, help, stagingOnly, mergeOnly };
}

async function exportFastSource({ cwd, sha, scratch }) {
  mkdirSync(cwd);
  const archive = join(scratch, 'source.tar');
  await run('git', ['--no-replace-objects', 'archive', '--format=tar', '-o', archive, sha]);
  await run('tar', ['-xpf', archive, '-C', cwd]);
}

async function main() {
  const started = performance.now();
  const options = releaseOptions(process.argv.slice(2));
  if (options.help) return console.log(usage);
  const { mode, host, stagingOnly, mergeOnly } = options;
  if (mode === 'standard' && process.platform !== 'darwin') throw new Error('完整本机验证需要 macOS。');
  if (!mergeOnly && (host || mode === 'standard') && (process.platform !== 'darwin' || !process.stdin.isTTY || !process.stdout.isTTY ||
      process.env.PI_SESSION_ID || process.env.PI_DECK_DATA_ROOT)) {
    throw new Error('常规验收或升级本机 Host 需要从 Mac 独立终端执行。');
  }
  const targets = mergeOnly ? undefined : releaseTargets(mode);
  if (host && !stagingOnly) {
    const { checkHost } = await import('./lib/release-host.mjs');
    await checkHost(targets.production.PI_DECK_DEFAULT_RELAY_URL);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'pi-deck-release-'));
  // 私有父目录隔离临时数据；源码需要在非 root 容器中可读。
  process.umask(0o022);
  const cwd = join(scratch, 'source');
  let manualMs = 0;
  let phase = '合入';
  try {
    const sha = await mergeRelease(options, cwd);
    if (mergeOnly) return console.log('已核对合入代码树，仅合并，不部署。');
    phase = '构建';
    if (mode === 'fast') await exportFastSource({ cwd, sha, scratch });
    const context = await buildRelease({ ...options, sha, cwd, scratch, targets });
    let files;
    if (mode === 'standard') {
      phase = '预发';
      ({ files, manualMs } = await acceptStaging(context));
      if (stagingOnly) return console.log('预发验收通过，按要求停在预发。');
    }
    phase = '生产切换';
    await deployProduction(context);
    phase = '生产核验';
    if (mode === 'standard') await checkPublic(targets.production, files);
    const selected = Object.entries(context.versions).filter(([name]) => options[name]);
    console.log(`生产上线完成：${selected.map(([name, version]) => `${name} ${version}`).join('、')}。npm 公开状态单独确认。`);
  } catch (error) {
    console.error(`停止于${phase}，请按已完成步骤核对实际状态。`);
    throw error;
  } finally {
    const seconds = Math.ceil((performance.now() - started - manualMs) / 1000);
    console.log(`${mode} 自动耗时 ${seconds} 秒${seconds > budgets[mode] ? '（超出目标）' : ''}`);
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) main().catch(error => {
  console.error(error.code ? `发布失败：${error.code}。` : error.message);
  process.exitCode = 1;
});
