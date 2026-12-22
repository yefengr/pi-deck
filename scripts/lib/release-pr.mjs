import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const repository = 'yefengr/pi-deck';
const origin = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)yefengr\/pi-deck(?:\.git)?$/i;
const isSha = value => /^[0-9a-f]{40}$/.test(value);
const githubActions = 15368;

// 不把子进程参数、Git 远端、SSH 或包管理器的原始错误带入发布回执。
export async function run(command, args, options = {}) {
  try {
    const { stdout } = await exec(command, args, { maxBuffer: 8 * 1024 * 1024, ...options });
    return stdout.trim();
  } catch (error) {
    const label = args[0] === '--no-replace-objects' ? (args[1] === '-C' ? args[3] : args[1]) :
      args[0] === '--filter' ? args[2] : args[0];
    const step = command === 'pnpm' && label === 'verify:macos' ? String(error.stdout).matchAll(/^\[macOS:(\w+)\] (?:pnpm|node) .+$/gm) : [];
    const lane = [...step].at(-1)?.[1];
    throw new Error(`${command} ${label} 失败（${error.signal || error.code}）${lane ? `，最后启动的测试组：${lane}` : ''}。`);
  }
}

export async function parallel(tasks) {
  // 清理临时目录前等所有读取它的进程退出。
  const results = await Promise.allSettled(tasks);
  const failure = results.find(r => r.status === 'rejected');
  if (failure) throw failure.reason;
  return results.map(r => r.value);
}

const git = (...args) => run('git', ['--no-replace-objects', ...args]);
const api = async (path, ...args) => JSON.parse(await run('gh', ['api', `repos/${repository}/${path}`, ...args]));

export async function checkMain(sha) {
  const ref = await git('ls-remote', '--exit-code', 'origin', 'refs/heads/main');
  if (ref !== `${sha}\trefs/heads/main`) throw new Error('远端 main 已变化，停止切换。');
}

export function checkComponents(paths, { host, pwa, relay }) {
  // 不根据代码猜测是否允许混跑；涉及私有协议时要求显式选择配套端。
  const protocol = paths.some(path => /^packages\/protocol\/(src\/|package\.json$)/.test(path));
  for (const [name, selected] of Object.entries({ host, pwa, relay })) {
    const changed = paths.some(path => path.startsWith(`${name}/src/`) || path === `${name}/package.json` ||
      path === `${name}/Dockerfile` || path.startsWith(`${name}/public/`));
    if (!selected && (changed || (protocol && name !== 'relay'))) {
      throw new Error(`发布涉及 ${name}，请先确认配套范围并显式指定 --${name}。`);
    }
  }
}

async function prepareHead({ message, ...options }) {
  const urls = await parallel([git('remote', 'get-url', 'origin'), git('remote', 'get-url', '--push', '--all', 'origin')]);
  if (!urls.every(url => origin.test(url))) throw new Error('origin 的读写目标不是指定仓库。');
  const branch = await git('symbolic-ref', '--short', 'HEAD');
  if (branch === 'main') throw new Error('请从最新 main 创建工作分支后发布。');
  await git('fetch', '--no-tags', 'origin', 'refs/heads/main');
  const base = await git('rev-parse', 'FETCH_HEAD');
  await git('merge-base', '--is-ancestor', base, 'HEAD');
  const staged = await git('diff', '--cached', '--name-only', '-z');
  if (Boolean(staged) !== Boolean(message?.trim())) throw new Error('有暂存内容时须用 -m 指定提交标题；否则发布已提交的 HEAD。');
  await git('diff', '--quiet');
  const tree = await git('write-tree');
  const diff = await git('diff', '--name-only', '--no-renames', '-z', base, tree, '--');
  if (!diff) throw new Error('没有待发布的提交。');
  if (!options.mergeOnly) checkComponents(diff.split('\0'), options);
  if (message) await git('commit', '-m', message);
  const head = await git('rev-parse', 'HEAD');
  if (!isSha(head) || tree !== await git('rev-parse', `${head}^{tree}`)) throw new Error('待发布代码树已变化。');
  return { head, base, title: await git('log', '-1', '--format=%s', head) };
}

export async function waitForVerify({ branch, head, created, mode }, request = api, sleep = delay) {
  const query = `event=pull_request&head_sha=${head}&branch=${encodeURIComponent(branch)}&per_page=1`;
  const deadline = Date.now() + (mode === 'fast' ? 180 : 2700) * 1000;
  while (Date.now() < deadline) {
    const runs = await request(`actions/workflows/verify.yml/runs?${query}`);
    const job = runs.workflow_runs[0];
    if (job && job.created_at >= created && job.head_sha === head && job.head_branch === branch &&
        job.head_repository?.full_name === repository && job.status === 'completed') {
      if (job.conclusion !== 'success') throw new Error('Verify 未通过，停止合并。');
      const checks = await request(`commits/${head}/check-runs?check_name=Verify%20required`);
      const required = checks.check_runs.filter(c => c.app?.id === githubActions && c.name === 'Verify required' &&
        c.head_sha === head && c.details_url?.startsWith(`https://github.com/${repository}/actions/runs/${job.id}/job/`));
      if (required.length !== 1 || required[0].conclusion !== 'success') throw new Error('本轮缺少成功的 Verify required。');
      return;
    }
    await sleep(mode === 'fast' ? 3000 : 15000);
  }
  throw new Error('等待本轮 Verify 超时，未合并。');
}

async function verifyMac(head, cwd) {
  const start = Date.now();
  await git('clone', '--quiet', '--local', '--no-checkout', '.', cwd);
  await git('-C', cwd, 'checkout', '--quiet', '--detach', head);
  await run('pnpm', ['verify:macos'], { cwd });
  return Math.ceil((Date.now() - start) / 1000);
}

export async function mergeRelease(options, checkout) {
  const { mode } = options;
  const { head, base, title } = await prepareHead(options);
  const before = Date.now();
  const branch = `release/${mode}-${head}`;
  await git('push', 'origin', `${head}:refs/heads/${branch}`);
  const pr = await api('pulls', '-f', `head=${branch}`, '-f', 'base=main', '-f', `title=${title}`,
    '-f', `body=Pi Deck ${mode} · ${options.mergeOnly ? '仅合并，不部署' : '发布'} · ${head} · ${mode === 'fast' ? '轻量检查，不含完整回归' : '完整 CI 与 macOS 验证并行'}`);
  console.log(`PR #${pr.number} · ${head} · 等待 ${mode} 检查`);
  const [, seconds] = await parallel([
    waitForVerify({ branch, head, mode, created: pr.created_at }),
    mode === 'standard' ? verifyMac(head, checkout) : undefined,
  ]);
  if (seconds) await api(`issues/${pr.number}/comments`, '-f', `body=${head} · pnpm verify:macos 通过（${seconds} 秒）`);
  console.log(`PR 门禁通过（${Math.ceil((Date.now() - before) / 1000)} 秒）`);
  const current = await api(`pulls/${pr.number}`);
  if (current.state !== 'open' || current.draft || current.base.ref !== 'main' || current.base.sha !== base ||
      current.head.sha !== head || current.head.ref !== branch || current.mergeable_state !== 'clean') {
    throw new Error('PR 状态、提交或基线发生变化，停止合并。');
  }
  const source = await git('remote', 'get-url', 'origin');
  if (!origin.test(source)) throw new Error('origin 已变化。');
  const result = await api(`pulls/${pr.number}/merge`, '-X', 'PUT', '-f', `sha=${head}`, '-f', 'merge_method=squash');
  if (!result.merged || !isSha(result.sha)) throw new Error('未确认合入提交。');
  console.log(`已合并 ${result.sha}`);
  // 隔离检出的 origin 指向本地开发仓库。直接从已核实的 GitHub main 获取 squash，不依赖本地裸 SHA 可达性。
  const location = mode === 'standard' ? ['-C', checkout] : [];
  await git(...location, 'fetch', '--no-tags', source, 'refs/heads/main');
  const [sha, parent, tree, tested] = await parallel(['FETCH_HEAD', `${result.sha}^`, `${result.sha}^{tree}`, `${head}^{tree}`]
    .map(ref => git(...location, 'rev-parse', ref)));
  if (sha !== result.sha || base !== parent || tree !== tested) throw new Error('合入 SHA、基线或代码树不匹配，未部署。');
  if (mode === 'standard') await git(...location, 'checkout', '--quiet', '--detach', sha);
  return sha;
}
