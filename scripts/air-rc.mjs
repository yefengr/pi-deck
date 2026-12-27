// 仅在原仓首次试用时使用。没有合并、npm 上传、安装 Host 或恢复旧服务的权限。
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRcHead } from './lib/air-rc-verify.mjs';
import { buildImage, configFor, withPreparedServer } from './lib/release-deploy.mjs';
import { parallel, run } from './lib/release-pr.mjs';
import { checkPublic, readAssets } from './lib/release-standard.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const manifests = { host: '@yefengr/pi-air', pwa: 'pwa', relay: '@pi-air/relay', 'packages/protocol': '@pi-air/protocol' };
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');

export function matchedVersion(load) {
  const versions = Object.entries(manifests).map(([dir, name]) => {
    const pkg = load(dir);
    if (pkg.name !== name) throw new Error('候选包名不匹配。');
    return pkg.version;
  });
  if (new Set(versions).size !== 1) throw new Error('四个候选包的版本必须配套。');
  return versions[0];
}

export function rcVersion(load) {
  const version = matchedVersion(load);
  if (version !== '1.0.0-rc.1') throw new Error('首次试用只接受配套的 1.0.0-rc.1。');
  return version;
}

// SSH 前绑定已确认的两条入口；不接受 staging、旧产品或路径别名。
export function checkRcTarget(config) {
  if (config.PWA_URL !== 'https://air.yefengr.cn/app' || config.RELAY_URL !== 'https://air-relay.yefengr.cn' ||
      config.PI_AIR_DEFAULT_RELAY_URL !== 'wss://air-relay.yefengr.cn' || config.REMOTE_DIR !== `/home/${config.DEPLOY_USER}/pi-air`) {
    throw new Error('不是确认的 Air 试用入口。');
  }
}

async function requireNewSite(config) {
  // 目录已被配置语法限制为无点段的绝对路径。只允许全新目录，不把初装当作在线升级器。
  const probe = `test ! -e '${config.REMOTE_DIR}' && test ! -L '${config.REMOTE_DIR}' && ` +
    `test "$(realpath -m '${config.REMOTE_DIR}')" = '${config.REMOTE_DIR}' && ` +
    `containers=$(docker container ls -aq --filter label=com.docker.compose.project=pi-air) && test -z "$containers" && ` +
    `ports=$(ss -H -ltn '( sport = :13200 or sport = :13201 )') && test -z "$ports" && echo clean`;
  const state = await run('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    `${config.DEPLOY_USER}@${config.DEPLOY_SSH}`, probe]);
  if (state !== 'clean') throw new Error('无法确认全新部署目录与容器。');
}

export async function activateCandidate(candidate, verify, activate) {
  const { context, approval, archive, digest, original } = candidate;
  const checked = await verify(approval);
  if (checked.runId !== original.runId || checked.attempt !== original.attempt || checked.base !== original.base || checked.branch !== original.branch ||
      context.sha !== approval.sha || hash(archive) !== digest) throw new Error('RC 候选、基线或验收记录发生变化。');
  await activate();
}

async function main([pr, sha, confirmation, ...extra]) {
  if (extra.length || !/^[1-9]\d*$/.test(pr) || !/^[a-f0-9]{40}$/.test(sha) || confirmation !== '--first-install' ||
      resolve(cwd) !== process.cwd()) throw new Error('请在全新干净检出根目录执行 node scripts/air-rc.mjs <PR> <SHA> --first-install');
  const approval = { number: Number(pr), sha, cwd };
  const original = await verifyRcHead(approval);
  const version = rcVersion(dir => JSON.parse(readFileSync(join(cwd, dir, 'package.json'), 'utf8')));
  const production = configFor('production');
  checkRcTarget(production);
  await requireNewSite(production);
  process.umask(0o077);
  const output = join(cwd, '.pi', 'tmp', 'rc');
  mkdirSync(output, { recursive: true });
  const scratch = mkdtempSync(join(output, `${version}-${sha}-`));
  const archive = join(scratch, `pi-air-${version}.tgz`);
  const build = { cwd, scratch, sha };
  console.log(`RC PR #${pr} · ${sha} · Verify ${original.runId}，开始构建。`);
  const [pwaId, relayId] = await parallel(['pwa', 'relay'].map(service => buildImage(service, production, build)));
  await run('pnpm', ['--filter', manifests.host, 'pack', '--out', archive], { cwd });
  const digest = hash(archive);
  const context = { ...build, pwaId, relayId, targets: { production }, pwa: true, relay: true, versions: { pwa: version, relay: version } };
  const files = await readAssets(context);
  if (!files?.has('/sw.js') || files.size < 3) throw new Error('缺少待核对的 PWA 入口、样式或 Service Worker。');
  console.log('验证安装包与双容器（隔离 Host 和浏览器）');
  await run(process.execPath, ['host/test/manual/packed-host-smoke.mjs', '--prefetch', '--launch-agent', archive], { cwd });
  await run(process.execPath, ['pwa/scripts/smoke-containers.mjs', relayId, pwaId], { cwd });
  if (hash(archive) !== digest) throw new Error('本地安装包变化。');
  writeFileSync(join(scratch, 'candidate.json'), JSON.stringify({ version, sha, pr, ...original, digest, pwaId, relayId,
    files: Object.fromEntries(files) }, null, 2), { flag: 'wx' });
  console.log(`包 SHA-256 ${digest}，开始预装载。`);
  await requireNewSite(production);
  const candidate = { context, approval, archive, digest, original };
  await withPreparedServer(context, 'production', activate => activateCandidate(candidate, verifyRcHead, activate));
  await checkPublic(production, files);
  console.log('新站 HTTPS、WSS、页面和静态资源核对完成，仍需浏览器与用户真机验收。');
}

if (import.meta.main) main(process.argv.slice(2)).catch(error => {
  console.error(error.code ? `RC 失败：${error.code}` : error.message);
  console.error('若已开始预装载，请先核对目标状态，不要重复执行初装。');
  process.exitCode = 1;
});
