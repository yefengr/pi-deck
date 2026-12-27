import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { readConfig } from './deploy-self-hosted-config.mjs';
import { checkMain, parallel, run } from './release-pr.mjs';

export function configFor(environment) {
  const path = `deploy.air.${environment}.env`;
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.uid !== process.getuid() || (file.mode & 0o777) !== 0o600) {
    throw new Error(`请准备自有的 0600 ${path}。`);
  }
  const config = readConfig(path, environment);
  if (!config.PWA_URL || !config.RELAY_URL || Number(config.KEEP_IMAGE_VERSIONS) < 2) {
    throw new Error(`${path} 必须配置公网地址并至少保留两个版本。`);
  }
  return config;
}

export function releaseTargets(mode) {
  const production = configFor('production');
  if (mode === 'fast') return { production };
  const staging = configFor('staging');
  if (['PWA_URL', 'RELAY_URL', 'PI_AIR_DEFAULT_RELAY_URL'].some(k => new URL(production[k]).origin === new URL(staging[k]).origin) ||
      (production.DEPLOY_SSH === staging.DEPLOY_SSH && production.REMOTE_DIR === staging.REMOTE_DIR)) {
    throw new Error('预发和生产必须隔离。');
  }
  return { production, staging };
}

export async function buildImage(service, target, { cwd, scratch, sha }) {
  const arch = await run('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    `${target.DEPLOY_USER}@${target.DEPLOY_SSH}`, 'uname -m']);
  const platform = new Map([['x86_64', 'linux/amd64'], ['arm64', 'linux/arm64'], ['aarch64', 'linux/arm64']]).get(arch);
  if (!platform) throw new Error('无法确认服务器架构。');
  const file = join(scratch, `${service}.id`);
  await run('docker', ['buildx', 'build', '--platform', platform, '--load', '--iidfile', file,
    '--label', `org.opencontainers.image.revision=${sha}`, '-f', `${service}/Dockerfile`, '.'], { cwd });
  const id = readFileSync(file, 'utf8').trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error('未取得构建镜像 ID。');
  console.log(`${service} ${id}`);
  return id;
}

async function packHost({ cwd, scratch, mode }) {
  const archive = join(scratch, 'host.tgz');
  if (mode === 'fast') await run('pnpm', ['--filter', '@yefengr/pi-air...', 'install', '--frozen-lockfile', '--prefer-offline'], { cwd });
  await run('pnpm', ['--filter', '@yefengr/pi-air', 'pack', '--out', archive], { cwd });
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
  console.log(`Host tarball sha256:${digest}`);
  return { archive, digest };
}

export async function buildRelease(context) {
  const { host, relay, pwa, mode, targets, cwd } = context;
  const standard = mode === 'standard';
  const version = name => JSON.parse(readFileSync(join(cwd, name, 'package.json'), 'utf8')).version;
  const versions = { host: version('host'), pwa: version('pwa'), relay: version('relay') };
  if (!Object.values(versions).every(v => /^\d+\.\d+\.\d+$/.test(v))) throw new Error('需要正式版本号。');
  const target = targets.staging ?? targets.production;
  const [pkg, pwaId, relayId] = await parallel([
    (standard || host) && packHost(context),
    (standard || pwa) && buildImage('pwa', target, context),
    (standard || relay) && buildImage('relay', target, context),
  ]);
  return { ...context, ...pkg, versions, pwaId, relayId };
}

function requireRcUpgrade({ rcPrevious, pwa, relay, versions, sha }, environment) {
  const previous = typeof rcPrevious === 'string' && /^1\.0\.0-rc\.([1-9]\d{0,15})-[a-f0-9]{40}$/.exec(rcPrevious);
  const next = typeof versions?.pwa === 'string' && /^1\.0\.0-rc\.([1-9]\d{0,15})$/.exec(versions.pwa);
  if (environment !== 'production' || !pwa || !relay || versions?.relay !== versions?.pwa ||
      typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) || !previous || !next ||
      !Number.isSafeInteger(Number(next[1])) || Number(next[1]) !== Number(previous[1]) + 1) {
    throw new Error('RC 升级只接受生产双服务和连续的完整 RC 版本。');
  }
}

// SSH 脚本持有远端锁；预装载成功才允许停 Host，父进程终止或关闭输入都不会触发上线。
export async function withPreparedServer(context, environment, switchServices) {
  const { pwa, relay, pwaId, relayId, targets, versions, sha, scratch, cwd, rcPrevious } = context;
  if (rcPrevious !== undefined) requireRcUpgrade(context, environment);
  if (!pwa && !relay) return switchServices(async () => {});
  const config = { ...targets[environment] };
  if (pwa) config.PWA_VERSION = `${versions.pwa}-${sha}`;
  if (relay) config.RELAY_VERSION = `${versions.relay}-${sha}`;
  const path = join(scratch, `${environment}.env`);
  writeFileSync(path, Object.entries(config).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o600, flag: 'wx' });
  const services = relay && pwa ? 'both' : pwa ? 'pwa' : 'relay';
  const child = spawn('bash', ['scripts/deploy-self-hosted.sh', environment, services, '--prepared'], {
    cwd, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, DEPLOY_CONFIG: path, REUSE_STAGING_IMAGES: '0',
      RELEASE_PWA_ID: pwaId || '', RELEASE_RELAY_ID: relayId || '', RELEASE_RC_PREVIOUS: rcPrevious ?? '' },
  });
  const done = once(child, 'close').then(([code]) => code === 0, () => false);
  child.stdin.on('error', () => {}); // SSH 提前失败时以进程退出码为准。
  const lines = createInterface({ input: child.stdout });
  try {
    for await (const line of lines) {
      if (line !== 'release-ready') throw new Error('预装载回执错误。');
      await switchServices(async () => {
        child.stdin.end('activate\n');
        if (!await done) throw new Error(`${environment} 切换未确认，请核查实际服务状态。`);
      });
      if (!child.stdin.writableEnded || !await done) throw new Error('未完成服务切换。');
      return;
    }
    throw new Error(`${environment} 镜像未就绪。`);
  } finally {
    child.stdin.end();
    await done;
    lines.close();
  }
}

export async function deployProduction(context) {
  const { host, sha, archive, digest, targets, versions } = context;
  await withPreparedServer(context, 'production', async activate => {
    await checkMain(sha);
    if (!host) return activate();
    if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== digest) throw new Error('Host 包已变更。');
    const { switchHost } = await import('./release-host.mjs');
    await switchHost({ archive, version: versions.host, relay: targets.production.PI_AIR_DEFAULT_RELAY_URL, activate });
  });
}
