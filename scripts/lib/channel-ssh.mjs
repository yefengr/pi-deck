import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './release-pr.mjs';
import { need } from './channel-transaction-files.mjs';

const control = fileURLToPath(new URL('../../', import.meta.url));
const sshFlags = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10'];
const modules = ['air-mac', 'release-host', 'channel-mac-format', 'channel-mac-launcher', 'channel-reservation',
  'channel-promotion', 'channel-repository', 'channel-preflight', 'channel-remote', 'verify-steps', 'verify-macos-tests', 'channel-nginx', 'channel-plan', 'channel-transaction', 'channel-transaction-state', 'channel-transaction-files',
  'channel-docker', 'channel-docker-files', 'channel-docker-engine', 'channel-docker-probe'];

// 新站只有一个 origin，不套用旧 PWA/Relay 双域约束，也不接受任意远端路径。
export function targetConfig(path) {
  const stat = lstatSync(path);
  need(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600, '渠道配置必须是本人 0600 文件');
  const values = new Map();
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const match = /^(DEPLOY_USER|DEPLOY_SSH|PWA_URL)=([^\s]+)$/.exec(line);
    need(match && !values.has(match[1]), '渠道部署配置不规范');
    values.set(match[1], match[2]);
  }
  const user = values.get('DEPLOY_USER');
  const host = values.get('DEPLOY_SSH');
  need(user === 'deploy' && host && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(host) &&
    values.get('PWA_URL') === 'https://air.yefengr.cn', '请核对渠道站点与 SSH 目标');
  return `${user}@${host}`;
}

export function prepareController(folder) {
  const lib = join(folder, 'scripts/lib');
  mkdirSync(lib, { recursive: true, mode: 0o700 });
  for (const name of modules) copyFileSync(join(control, 'scripts/lib', `${name}.mjs`), join(lib, `${name}.mjs`));
  const protocol = join(folder, 'packages/protocol');
  mkdirSync(join(protocol, 'dist/release'), { recursive: true });
  for (const name of ['index', 'catalog', 'route', 'version']) {
    const file = `dist/release/${name}.js`;
    copyFileSync(join(control, 'packages/protocol', file), join(protocol, file));
  }
  writeFileSync(join(protocol, 'package.json'), '{"type":"module"}');
  cpSync(realpathSync(join(control, 'packages/protocol/node_modules/zod')), join(protocol, 'node_modules/zod'), { recursive: true });
}

const stageEntries = new Set(['shell', 'versions', 'relay.tar', 'site.tar']);
export const isJob = id => typeof id === 'string' && /^job-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id);

function checkTree(folder, stage) {
  const base = lstatSync(folder);
  need(base.isDirectory() && base.uid === process.getuid(), '拒绝上传异常目录');
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (stage) {
      need(folder !== stage || stageEntries.has(entry.name) && entry.isFile() === entry.name.endsWith('.tar'), '站点候选含未授权产物');
      need(!/^(?:cores|downloads)$|\.zip$/iu.test(entry.name), '站点不接收安装包');
    }
    const path = join(folder, entry.name);
    const stat = lstatSync(path);
    need(stat.uid === process.getuid() && (stat.isDirectory() || stat.isFile() && stat.nlink === 1), '拒绝上传链接或异常文件');
    if (stat.isDirectory()) checkTree(path, stage);
  }
}

export async function channelServer({ target, scratch, execute = run }) {
  need(/^deploy@[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(target), 'SSH 目标无效');
  const job = `job-${randomUUID()}`;
  const root = '/home/deploy/pi-air-channels';
  const path = `${root}/${job}`;
  const bundle = join(scratch, job);
  // 即使用户在 SSH 配置中启用了 SendEnv，也不把本机 gh 环境交给传输进程。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GH|GITHUB)_/u.test(key)));
  const ssh = command => execute('ssh', ['-T', ...sshFlags, target, command], { env });
  const copy = (files, remote) => execute('scp', ['-q', '-p', '-r', ...sshFlags, '--', ...files, `${target}:${remote}/`], { env });
  const invoke = `cd ${path} && node scripts/lib/channel-remote.mjs`;
  prepareController(bundle);
  checkTree(bundle);
  await ssh(`set -eu; umask 077; test "$(id -un)" = deploy; test -d ${root}; test ! -L ${root}; test "$(stat -c %a:%U ${root})" = 700:deploy; mkdir ${path}`);
  let detached = false;
  try { await copy([join(bundle, 'scripts'), join(bundle, 'packages')], path); }
  catch {
    await ssh(`rm -rf -- ${path}`);
    throw new Error('控制端上传失败，未开始发布');
  }
  const read = async (action, argument, resume) => {
    const id = Number.isSafeInteger(argument) && argument > 0;
    need(action === 'preflight-promotion' ? id && (resume === undefined || isJob(resume)) :
      resume === undefined && (action === 'abandon' ? isJob(argument) : argument === undefined || id), '无效发布任务或代次');
    const data = JSON.parse(await ssh(`${invoke} ${action} ${argument ?? ''}${resume ? ` ${resume}` : ''}`));
    need(data?.status !== 'unconfirmed', '未能确认远端状态');
    return data;
  };
  return {
    job, inspect: generation => read('inspect', generation), receipt: generation => read('receipt', generation),
    reserve: () => read('reserve'), abandon: id => read('abandon', id),
    candidates: () => read('candidates'), preflight: (id, resume) => read('preflight-promotion', id, resume),
    recheck: () => read('recheck-promotion'),
    async upload(stage, specification) {
      need(stage === join(scratch, 'stage') && !detached, '私有候选位置无效');
      checkTree(stage, stage);
      chmodSync(stage, 0o700);
      const file = join(bundle, 'job.json');
      writeFileSync(file, JSON.stringify({ ...specification, job }), { mode: 0o600, flag: 'wx' });
      await copy([file, stage], path);
    },
    async start(github) {
      need(!detached, '禁止重复启动');
      const file = join(bundle, 'github.json');
      writeFileSync(file, JSON.stringify(github), { mode: 0o600, flag: 'wx' });
      await copy([file], path);
      // 应答丢失时也不能删除可能已由后台任务接管的目录。
      detached = true;
      const result = await read('start');
      need(result?.status === 'dispatched' && result.job === job, '远端接管未确认，请查发布回执');
      return job;
    },
    async close() {
      if (!detached) await ssh(`rm -rf -- ${path}`);
    },
  };
}
