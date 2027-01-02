import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { compareProductVersions, downloadName, downloadUrl, parseCatalog } from '../../packages/protocol/dist/release/index.js';
import { SYSTEM_PATH } from './air-mac.mjs';
import { checkDownloadProof, fetchReleaseAsset } from './channel-download-fetch.mjs';
import { wrapMacCore } from './channel-mac-bundle.mjs';
import { CURRENT_DATA, fileSummary, hasReleaseMetadata, isKnownHostData, validateCore, validateIndex,
  validateRelease } from './channel-mac-format.mjs';

const ARCHES = ['arm64', 'x64'];
const COMMIT = /^(?!0+$)[a-f0-9]{40}$/u;
// 与 wrapMacCore 的 CODEC 一致；不要继承 HOME、ZIPOPT 或 UNZIP 环境配置。
const CODEC = { PATH: SYSTEM_PATH, TZ: 'UTC', LC_ALL: 'C' };
const info = path => lstatSync(path, { throwIfNoEntry: false });

function need(ok, message) {
  if (!ok) throw new Error(message);
}

function target(repo, plan) {
  const { channel, version, sha, wrapHost } = plan;
  const host = plan.components?.host;
  need(plan.changed === true && typeof wrapHost === 'boolean' && ['build', 'keep', 'reuse'].includes(host?.action) &&
    (host.action !== 'build' || wrapHost) && typeof sha === 'string' && COMMIT.test(sha), '安装包发布计划无效');
  const entry = { host: host.id, channel, version, sha };
  downloadUrl(repo, entry, ARCHES[0]); // 校验仓库、编号、版本与渠道后再接触本地路径。
  return entry;
}

function privateDirectory(path) {
  need(typeof path === 'string' && isAbsolute(path) && path !== '/', '安装包工作目录不是独立绝对路径');
  const stat = info(path);
  need(stat?.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700 &&
    realpathSync.native(path) === path, '安装包工作目录不是真实私有目录');
}

function stageCores(stage, scratch) {
  privateDirectory(stage);
  privateDirectory(scratch);
  const rel = relative(stage, scratch);
  need(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel), '安装包工作目录不得位于 SSH 候选目录内');
  return join(stage, 'cores');
}

function inspectLocalCores(cores, build, payloads) {
  privateDirectory(cores);
  const coreDir = join(cores, String(build));
  const ids = readdirSync(cores);
  need(ids.length === 1 && ids[0] === String(build), '候选核心必须只包含计划中的 Host 构建');
  privateDirectory(coreDir);
  const files = readdirSync(coreDir);
  need(files.length === ARCHES.length && ARCHES.every(arch => files.includes(`${arch}.zip`)), '候选核心必须正好包含两架构 ZIP');
  for (const arch of ARCHES) {
    checkDownloadProof(payloads?.[arch]);
    const stat = info(join(coreDir, `${arch}.zip`));
    need(stat?.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && [0o400, 0o600].includes(stat.mode & 0o7777) &&
      stat.size === payloads[arch].bytes, '候选核心不是与记录大小相符的私有普通文件');
  }
}

function checkLocalFile(path, proof, message) {
  let summary;
  try { summary = fileSummary(path); } catch { throw new Error(message); }
  need(summary.bytes === proof.bytes && summary.sha256 === proof.sha256, message);
}

// 只读取已核对整包摘要的成员，不解压到磁盘。老核心不认识外层版本文件。
function wrapperFiles(file, entry, arch, data, cwd) {
  const unzip = (args, maxBuffer) => execFileSync('/usr/bin/unzip', args,
    { cwd, env: CODEC, maxBuffer, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 });
  const member = (name, maxBuffer) => {
    const listing = unzip(['-Z', '-l', file, name], 2048).toString().trimEnd().split('\n');
    need(listing.length === 1 && listing[0].startsWith('-'), '渠道 ZIP 清单不是唯一普通文件');
    return unzip(['-p', file, name], maxBuffer);
  };
  const bytes = member('app/files.json', 16 * 1024 * 1024);
  const { channel, ...core } = JSON.parse(member('app/manifest.json', 2047));
  validateCore(core);
  need(channel === entry.channel && core.build === entry.host && core.arch === arch && core.data === data &&
    createHash('sha256').update(bytes).digest('hex') === core.files, '渠道 ZIP 清单与目录构建不符');
  const index = validateIndex(JSON.parse(bytes), core);
  const names = ['app/manifest.json'];
  if (hasReleaseMetadata(index)) {
    validateRelease(JSON.parse(member('host-release.json', 2047)), { ...core, channel }, entry.version);
    names.push('host-release.json');
  }
  return names;
}

function restoreCore(file, entry, arch, build, cwd) {
  checkLocalFile(file, entry[arch], '源渠道 ZIP 的大小或 SHA-256 不符');
  try {
    const names = wrapperFiles(file, entry, arch, build.data, cwd);
    execFileSync('/usr/bin/zip', ['-q', '-d', file, ...names], { cwd, env: CODEC, stdio: 'ignore', timeout: 180_000 });
  } catch { throw new Error('无法移除源渠道清单，请核对 ZIP 或用 --force host 重建'); }
  checkLocalFile(file, build.payloads[arch], '源渠道 ZIP 无法逐字节还原核心，请核对 ZIP 或用 --force host 重建');
  try {
    execFileSync('/usr/bin/unzip', ['-tqq', file], { cwd, env: CODEC, stdio: 'ignore', timeout: 90_000 });
  } catch { throw new Error('还原的核心 ZIP 未通过完整性检查，请用 --force host 重建'); }
}

async function bothArchitectures(use) {
  const results = await Promise.allSettled(ARCHES.map(async arch => [arch, await use(arch)]));
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return Object.fromEntries(results.map(result => result.value));
}

async function recoverCores({ repo, source, build, work, deps }) {
  const files = await bothArchitectures(async arch => {
    const output = join(work, `${arch}.zip`);
    await fetchReleaseAsset({ repo, download: source, arch, output }, deps);
    return output;
  });
  // 两路网络都已收口，不让同步 ZIP 工具阻塞另一条请求或它的超时。
  for (const arch of ARCHES) restoreCore(files[arch], source, arch, build, work);
  return files;
}

function wrapCores({ entry, build, cores, work }) {
  const files = {};
  const download = { ...entry };
  for (const arch of ARCHES) {
    const source = cores[arch];
    const expected = build.payloads[arch];
    const output = join(work, downloadName(entry, arch));
    checkLocalFile(source, expected, '候选核心 ZIP 与构建记录不符');
    try {
      download[arch] = wrapMacCore({ source, expected, build: entry.host, data: build.data,
        arch, channel: entry.channel, version: entry.version, output });
      wrapperFiles(output, entry, arch, build.data, work);
    } catch { throw new Error(`无法封装 ${arch} 渠道 ZIP，请核对核心文件、架构、数据格式及封装工具`); }
    checkDownloadProof(download[arch]);
    checkLocalFile(output, download[arch], '已封装 ZIP 的大小或 SHA-256 不符');
    files[arch] = output;
  }
  return { download, files };
}

export async function prepareDownloads({ repo, plan, state, builds, stage, scratch, verifySource }, deps) {
  const entry = target(repo, plan);
  const catalog = state === null ? null : parseCatalog(state?.catalog);
  const existing = catalog?.downloads.find(row => row.host === entry.host && row.channel === entry.channel);
  need(Boolean(existing) === !plan.wrapHost, '渠道安装包记录与发布计划不符');
  const staged = stageCores(stage, scratch);
  const fresh = plan.components.host.action === 'build';
  need(fresh || !info(staged), '非新建 Host 不得在 SSH 候选中携带核心');

  const build = fresh ? builds?.host : catalog?.builds.host.find(row => row.id === entry.host);
  need(build?.id === entry.host, '缺少计划中的 Host 核心构建记录');
  need(fresh ? build.data === CURRENT_DATA : isKnownHostData(build.data), 'Host 目录构建的数据格式不受支持');
  if (existing) return { download: existing };
  const payloads = build.payloads;
  let source;
  if (fresh) inspectLocalCores(staged, entry.host, payloads);
  else {
    source = catalog?.downloads.find(row => row.host === entry.host && row.channel !== entry.channel);
    need(source && typeof verifySource === 'function', '缺少可核验的源渠道安装包，须重新构建 Host');
    for (const arch of ARCHES) {
      checkDownloadProof(source[arch]);
      checkDownloadProof(payloads?.[arch]);
    }
    await verifySource({ repo, download: source });
  }

  const work = mkdtempSync(join(scratch, 'host-downloads-'));
  try {
    let cores;
    if (fresh) {
      const moved = join(work, 'cores');
      renameSync(staged, moved);
      cores = Object.fromEntries(ARCHES.map(arch => [arch, join(moved, String(entry.host), `${arch}.zip`)]));
    } else cores = await recoverCores({ repo, source, build, work, deps });
    const result = wrapCores({ entry, build, cores, work });
    for (const path of Object.values(cores)) rmSync(path);
    if (fresh) rmSync(join(work, 'cores'), { recursive: true });
    return result;
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }
}

async function verifyDownloadLinks({ repo, download, range, legacyLink, step = (_, task) => task() }, deps) {
  for (const arch of ARCHES) {
    downloadUrl(repo, download, arch);
    checkDownloadProof(download[arch]);
  }
  const label = legacyLink ? 'download-legacy' : 'download';
  await bothArchitectures(arch => step(`${label}-${arch}`, () => fetchReleaseAsset({ repo, download, arch, range, legacyLink }, deps)));
}

export async function verifyDownloads({ repo, plan, download, range, legacyLink = false, step }, deps) {
  const entry = target(repo, plan);
  need(download?.host === entry.host && download.channel === entry.channel && typeof download.sha === 'string' && COMMIT.test(download.sha),
    '待核验安装包与计划渠道或构建不符');
  const order = compareProductVersions(download.version, entry.version);
  need(plan.wrapHost ? order === 0 && download.sha === entry.sha : order < 0, '待核验安装包的承载版本或来源不符');
  const useRange = range === undefined ? !plan.wrapHost && entry.channel === 'preview' : range;
  need(typeof useRange === 'boolean' && (!useRange || !plan.wrapHost), '新封装安装包必须核验完整文件');
  await verifyDownloadLinks({ repo, download, range: useRange, legacyLink, step }, deps);
}

export async function verifyLegacyLinks({ repo, download, step }, deps) {
  await verifyDownloadLinks({ repo, download, step, range: true, legacyLink: true }, deps);
}
