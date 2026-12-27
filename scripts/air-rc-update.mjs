// 仅处理改名前原仓的配套内部 RC。命令不合并 PR、不发布 npm、不管理本机 Host。
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { checkRcTarget, matchedVersion } from './air-rc.mjs';
import { digest, packMac } from './lib/air-rc-bundle.mjs';
import { verifyRcHead, verifyRcMerge } from './lib/air-rc-verify.mjs';
import { buildImage, configFor, withPreparedServer } from './lib/release-deploy.mjs';
import { hasManagedEnvironment } from './lib/release-host.mjs';
import { parallel, run } from './lib/release-pr.mjs';
import { checkPublic, readAssets } from './lib/release-standard.mjs';

const cwd = resolve(fileURLToPath(new URL('../', import.meta.url)));
const firstTag = '1.0.0-rc.1-394dac73404e47278034b5cb5b0db46a8f0932e4';
const commit = /^[0-9a-f]{40}$/;
const checksum = /^[0-9a-f]{64}$/;
const image = /^sha256:[0-9a-f]{64}$/;
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const save = (path, record) => writeFileSync(path, JSON.stringify(record, null, 2), { flag: 'wx', mode: 0o600 });

function check(value, message) {
  if (!value) throw new Error(message);
}

export function updateVersion(load, previous) {
  const version = matchedVersion(load);
  const n = Number(/^1\.0\.0-rc\.([1-9]\d*)$/.exec(version)?.[1]);
  check(Number.isSafeInteger(n) && n >= 2, '更新只接受配套的 1.0.0-rc.2 及后续内部 RC。');
  const prefix = `1.0.0-rc.${n - 1}-`;
  check(typeof previous === 'string' && previous.startsWith(prefix) && commit.test(previous.slice(prefix.length)) &&
    (n !== 2 || previous === firstTag), '需要上次已验收的完整部署标签，不能跳版或使用开发基线替代。');
  return version;
}

async function versions(base, previous) {
  const version = updateVersion(dir => json(join(cwd, dir, 'package.json')), previous);
  const old = {};
  for (const dir of ['host', 'relay', 'pwa', 'packages/protocol']) {
    old[dir] = JSON.parse(await run('git', ['--no-replace-objects', 'show', `${base}:${dir}/package.json`], { cwd }));
  }
  check(matchedVersion(dir => old[dir]) === previous.slice(0, -41), 'PR 基线不是已核对的上一配套版本。');
  return version;
}

export function parseUpdate([action, pr, sha, ref, value, flag, ...extra]) {
  check(!extra.length && /^[1-9]\d*$/.test(pr) && Number.isSafeInteger(Number(pr)) && commit.test(sha) && (
    (action === 'approve' && /^1\.0\.0-rc\.[1-9]\d*-[a-f0-9]{40}$/.test(ref) && value === '--macos-passed' && flag === undefined) ||
    (action === 'build' && commit.test(ref) && value === undefined) ||
    (action === 'activate' && commit.test(ref) && checksum.test(value) && flag === '--hosts-offline')
  ), '请按 docs/DEPLOYMENT.md 的 RC 更新步骤执行 approve、build 或 activate。');
  return { action, number: Number(pr), sha, ref, value };
}

function owned(path, directory) {
  const st = lstatSync(path);
  check((directory ? st.isDirectory() : st.isFile() && st.nlink === 1) && st.uid === process.getuid() &&
    (st.mode & 0o7777) === (directory ? 0o700 : 0o600) && realpathSync(path) === path, 'RC 记录或目录的归属、路径或权限不符。');
}

export function readApproval(scratch, { number, sha }) {
  owned(scratch, true);
  const path = join(scratch, 'approval.json');
  owned(path, false);
  const approval = json(path);
  check(approval.number === number && approval.sha === sha && commit.test(approval.base) &&
    /^1\.0\.0-rc\.[1-9]\d*$/.test(approval.version) &&
    approval.macos === sha && approval.branch && Number.isSafeInteger(approval.runId) && Number.isSafeInteger(approval.attempt),
  '批准记录与原 PR 或本机验收不符。');
  return approval;
}

async function approve(scratch, { number, sha, ref: previous }) {
  const checked = await verifyRcHead({ number, sha, cwd });
  const version = await versions(checked.base, previous);
  mkdirSync(scratch, { mode: 0o700 });
  owned(scratch, true);
  save(join(scratch, 'approval.json'), { number, sha, previous, version, macos: sha, ...checked });
  console.log(`已记录 #${number} ${sha} · ${version} · Verify ${checked.runId}/${checked.attempt}。请按该 head 单独 squash 合入。`);
}

function target() {
  const production = configFor('production');
  checkRcTarget(production);
  check(production.REMOTE_DIR === '/home/deploy/pi-air', '试用站目录不符。');
  return production;
}

async function verifySource({ approval, scratch, merge, production }) {
  check(isDeepStrictEqual(readApproval(scratch, approval), approval), '批准记录变化。');
  await verifyRcMerge({ ...approval, merge, cwd });
  check(await versions(approval.base, approval.previous) === approval.version && isDeepStrictEqual(target(), production),
    '批准版本或部署目标已变动。');
}

async function verifyImages({ pwaId, relayId, merge }) {
  for (const id of [pwaId, relayId]) {
    check(image.test(id) && await run('docker', ['image', 'inspect', '--format',
      '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}', id]) === `${id} ${merge}`, '本地镜像 ID 或 revision 不符。');
  }
}

async function build(input) {
  const { scratch, approval, merge, production, archive } = input;
  const { version } = approval;
  const buildDir = mkdtempSync(join(scratch, 'build-'));
  const options = { cwd, scratch: buildDir, sha: merge };
  const [pwaId, relayId] = await parallel(['pwa', 'relay'].map(service => buildImage(service, production, options)));
  await verifyImages({ pwaId, relayId, merge });
  const files = await readAssets({ ...options, pwaId });
  await run('pnpm', ['--filter', '@yefengr/pi-air', 'pack', '--out', archive], { cwd });
  const tarHash = digest(archive);
  console.log('验证 ZIP 解压安装准备、独立 Host 与 LaunchAgent、双容器。');
  const [zipHash] = await parallel([
    packMac({ scratch, archive, version, sha: merge }),
    run(process.execPath, ['host/test/manual/packed-host-smoke.mjs', '--prefetch', '--launch-agent', archive], { cwd }),
  ]);
  await run(process.execPath, ['pwa/scripts/smoke-containers.mjs', relayId, pwaId], { cwd });
  await verifySource(input);
  const candidate = { approval, merge, tarHash, zipHash, pwaId, relayId, files: Object.fromEntries(files),
    configHash: digest(join(cwd, 'deploy.air.production.env')) };
  await verifyImages(candidate);
  check(tarHash === digest(archive) && zipHash === digest(input.zip), '构建期间安装产物变化。');
  save(input.record, candidate);
  console.log(`已验收 ${version}-${merge}\nHost SHA-256 ${tarHash}\nMac ZIP SHA-256 ${zipHash}\n候选记录 SHA-256 ${digest(input.record)}`);
}

export function readCandidate({ approval, merge, record, archive, zip, config }, expected) {
  owned(record, false);
  check(digest(record) === expected, '候选记录摘要不符。');
  const candidate = json(record);
  check(isDeepStrictEqual(candidate.approval, approval) && candidate.merge === merge && candidate.configHash === digest(config) &&
    candidate.tarHash === digest(archive) && candidate.zipHash === digest(zip) && image.test(candidate.relayId) && image.test(candidate.pwaId),
  '候选来源、配置、镜像或安装包变化。');
  const paths = Object.keys(candidate.files);
  check(paths.includes('/sw.js') && ['.js', '.css'].every(ext => paths.some(p => p.startsWith('/assets/') && p.endsWith(ext))) &&
    paths.every(p => (p === '/sw.js' || /^\/assets\/[\w.-]+\.(js|css)$/.test(p)) && checksum.test(candidate.files[p])), '静态资源记录不完整。');
  return candidate;
}

async function activate(input, expected) {
  const { scratch, approval, production, merge } = input;
  const { version, previous: rcPrevious } = approval;
  const { relayId, pwaId, files } = readCandidate(input, expected);
  const recheck = async () => {
    await verifySource(input);
    await verifyImages(readCandidate(input, expected));
  };
  await verifyImages({ pwaId, relayId, merge });
  const context = { cwd, scratch: mkdtempSync(join(scratch, 'activate-')), sha: merge, pwaId, relayId, rcPrevious,
    pwa: true, relay: true, targets: { production }, versions: { pwa: version, relay: version } };
  await withPreparedServer(context, 'production', async apply => {
    await recheck();
    await apply();
  });
  await checkPublic(production, new Map(Object.entries(files)));
  await recheck();
  console.log(`站点已切换至 ${version}-${merge}，公网资源与连接已核对。请完成浏览器、各机 Host 和真机验收。`);
}

async function main(args) {
  const request = parseUpdate(args);
  const { action, number, sha, ref: merge, value } = request;
  check(process.cwd() === cwd && process.platform === 'darwin', '请从 Mac 干净检出根目录运行。');
  if (action === 'activate') check(process.stdin.isTTY && process.stdout.isTTY && !hasManagedEnvironment(process.env),
    '激活前须在独立终端确认所有旧 Host 已停稳。');
  process.umask(0o077);
  const root = join(cwd, '.pi', 'tmp');
  for (const dir of [join(cwd, '.pi'), root]) {
    if (action === 'approve' && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir);
    check(realpathSync(dir) === dir, 'RC 暂存目录不能是链接。');
  }
  const scratch = join(root, `rc-${number}-${sha}`);
  if (action === 'approve') return approve(scratch, request);
  const approval = readApproval(scratch, request);
  const input = { scratch, approval, merge, production: target(), config: join(cwd, 'deploy.air.production.env'),
    record: join(scratch, 'candidate.json'), archive: join(scratch, `pi-air-${approval.version}.tgz`),
    zip: join(scratch, `pi-air-${approval.version}-mac.zip`) };
  await verifySource(input);
  if (action === 'build') {
    for (const file of [input.record, input.zip, input.archive]) {
      check(!lstatSync(file, { throwIfNoEntry: false }), '已有候选或构建残留，先核实来源，不覆盖。');
    }
    return build(input);
  }
  return activate(input, value);
}

if (import.meta.main) main(process.argv.slice(2)).catch(error => {
  console.error(error.code || error instanceof SyntaxError ? '无法读取或生成 RC 验收资料。' : error.message);
  console.error('RC 流程未完成。若已进入切换，请核对站点、备份和各机状态后再操作。');
  process.exitCode = 1;
});
