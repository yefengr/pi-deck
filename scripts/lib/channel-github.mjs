import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { compareProductVersions, downloadName, downloadUrl, parseProductVersion, releaseTag } from '../../packages/protocol/dist/release/index.js';
import { isId, requireThat } from './channel-gate-ci.mjs';
import { checkGitHubRepository, githubApi } from './channel-github-api.mjs';
import { fileSummary, SITE } from './channel-mac-format.mjs';
import { parallel } from './release-pr.mjs';
import { isSha } from './verify-source.mjs';

const ARCHS = ['arm64', 'x64'];
const FILE_ERROR = 'Host 安装包不是匹配的本地文件';
const ASSET_ERROR = 'GitHub 附件不完整或与记录冲突，请人工核对';
const RELEASE_ERROR = 'GitHub 同名 Release 与发布意图冲突，请人工核对';
const TAG_ERROR = 'GitHub Tag 缺失或未直指指定提交，请人工核对';

const hasKeys = (value, keys) => value && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
  Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const validDigest = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/u.test(value) && /[1-9a-f]/u.test(value);
const validSha = value => isSha(value) && value.length === 40;

function describeDownload(repo, download) {
  requireThat(hasKeys(download, ['host', 'channel', 'version', 'sha', ...ARCHS]) && validSha(download.sha), '安装包记录无效');
  return ARCHS.map(arch => {
    const artifact = download[arch];
    requireThat(hasKeys(artifact, ['bytes', 'sha256']) && isId(artifact.bytes) && validDigest(artifact.sha256), '安装包摘要或大小无效');
    return { arch, name: downloadName(download, arch), url: downloadUrl(repo, download, arch), ...artifact };
  });
}

function releaseBody(plan, download, expected) {
  return [
    `Pi Air ${plan.version} · ${plan.channel}`, `来源提交：${plan.sha}`, '',
    `Host 构建 ${download.host} · 安装包承载版本 ${download.version} · 来源提交 ${download.sha}`, '',
    ...expected.map(({ arch, name, url, bytes, sha256 }) => `- ${arch}：[${name}](${url}) · ${bytes} bytes · SHA-256 \`${sha256}\``),
    '', `可用版本与安装包以 [Pi Air 站点目录](${SITE}) 为准。`,
  ].join('\n');
}

function checkLocalFiles(files, expected) {
  requireThat(hasKeys(files, ARCHS), FILE_ERROR);
  for (const { arch, bytes, sha256 } of expected) {
    try {
      const path = files[arch];
      requireThat(typeof path === 'string' && isAbsolute(path), FILE_ERROR);
      const summary = fileSummary(path);
      requireThat(summary.bytes === bytes && summary.sha256 === sha256, FILE_ERROR);
    } catch {
      throw new Error(FILE_ERROR);
    }
  }
}

function checkRelease(row, { tag, sha, prerelease, body }, { id = row?.id, draft = row?.draft } = {}) {
  requireThat(isId(id) && row?.id === id && row.tag_name === tag && row.name === tag &&
    row.target_commitish === sha && row.prerelease === prerelease && typeof row.draft === 'boolean' && row.draft === draft &&
    (body === undefined || row.body === body), RELEASE_ERROR);
  return row;
}

async function snapshot(api, intent, { requireAbsent = false } = {}) {
  const [refs, releases] = await parallel([api.refs(intent.version), api.releases()]);
  requireThat(refs.every(row => typeof row?.ref === 'string'), TAG_ERROR);
  const matches = refs.filter(row => row.ref === `refs/tags/${intent.tag}`);
  if (!requireAbsent) {
    requireThat(matches.length === 0 || (matches.length === 1 && matches[0].object?.type === 'commit' &&
      matches[0].object.sha === intent.sha), TAG_ERROR);
  }
  requireThat(releases.every(row => isId(row?.id) && typeof row.tag_name === 'string' &&
    (typeof row.name === 'string' || row.name === null)) && new Set(releases.map(row => row.id)).size === releases.length, RELEASE_ERROR);
  const named = releases.filter(row => row.tag_name === intent.tag || row.name === intent.tag);
  if (requireAbsent) {
    requireThat(matches.length === 0 && named.length === 0, 'GitHub 已存在同名正式 Tag 或 Release，请先核账');
    return;
  }
  requireThat(named.length <= 1, RELEASE_ERROR);
  if (named.length === 0) return undefined;
  const row = checkRelease(named[0], intent);
  requireThat(row.draft || matches.length === 1, TAG_ERROR);
  return row;
}

function checkAsset(row, expected, draft, repo) {
  const { name, url, bytes, sha256 } = expected;
  const draftBase = `https://github.com/${repo}/releases/download/`;
  const assetUrl = row?.browser_download_url;
  const draftTag = draft && typeof assetUrl === 'string' && assetUrl.startsWith(draftBase) && assetUrl.endsWith(`/${name}`) &&
    assetUrl.slice(draftBase.length, -(name.length + 1));
  // GitHub 草稿可能尚未绑定正式 Tag，其临时直链不能作为公开链接通过校验。
  const draftPath = typeof draftTag === 'string' && /^untagged-[0-9a-f]{20}$/u.exec(draftTag)?.[0] === draftTag;
  requireThat(isId(row?.id) && row.name === name && row.state === 'uploaded' && row.size === bytes &&
    row.digest === `sha256:${sha256}` && (assetUrl === url || draftPath), ASSET_ERROR);
}

async function checkAssets(api, row, expected, repo, allowMissing = false) {
  const remaining = new Map(expected.map(entry => [entry.name, entry]));
  const seen = new Set();
  const assets = {};
  for (const asset of await api.assets(row.id)) {
    const entry = remaining.get(asset?.name);
    requireThat(entry && !seen.has(asset.id), ASSET_ERROR);
    checkAsset(asset, entry, row.draft, repo);
    seen.add(asset.id);
    assets[entry.arch] = asset.id;
    remaining.delete(asset.name);
  }
  requireThat(allowMissing || remaining.size === 0, ASSET_ERROR);
  return { missing: [...remaining.values()], assets };
}

async function readSource(api, repo, download, expected) {
  const tag = releaseTag(download.version);
  // 改名前的公开正文可能仍指向旧仓；核对当前仓库、实际 Tag 和附件，不用新仓名重算旧正文。
  const intent = { tag, version: download.version, sha: download.sha, prerelease: download.channel === 'preview' };
  const row = checkRelease(await snapshot(api, intent), intent, { draft: false });
  const { assets } = await checkAssets(api, row, expected, repo);
  return { releaseId: row.id, assets };
}

export async function verifyAttachmentSource({ repo, download }, deps) {
  checkGitHubRepository(repo);
  const expected = describeDownload(repo, download);
  const api = githubApi(repo, deps);
  await api.checkRepository();
  return readSource(api, repo, download, expected);
}

// 新晋升在预约前查重；显式续办须按原意图对账，不调用此预查。
export async function checkPromotionTag({ repo, plan }, deps) {
  const { channel, mode, changed, sha, version } = plan ?? {};
  requireThat(channel === 'stable' && mode === 'promote' && changed === true && validSha(sha) &&
    parseProductVersion(version).rc === undefined, '只能预查新晋升的 Stable Tag 和 Release');
  checkGitHubRepository(repo, channel);
  const api = githubApi(repo, deps);
  await api.checkRepository();
  await snapshot(api, { version, tag: releaseTag(version) }, { requireAbsent: true });
}

async function verifyStep(callback, message) {
  try { await callback(); } catch { throw new Error(message); }
}

export async function publishGitHub({ repo, plan, download, files, verifiedSource, beforePublish, verifyLinks,
  step = (_, task) => task() }, deps) {
  const { version, sha, channel, wrapHost } = plan ?? {};
  checkGitHubRepository(repo, channel);
  const expected = describeDownload(repo, download);
  const order = compareProductVersions(download.version, version);
  requireThat(plan?.changed === true && validSha(sha) && download.channel === channel && download.host === plan.components?.host?.id &&
    typeof beforePublish === 'function' && typeof verifyLinks === 'function' &&
    (wrapHost === true ? order === 0 && download.sha === sha : wrapHost === false && files === undefined && order < 0),
  'GitHub 发布意图与安装包记录不一致');
  const rangeRecheck = verifiedSource !== undefined;
  requireThat(!rangeRecheck || (channel === 'stable' && wrapHost === false), '本轮附件核验仅用于复用 Stable 安装包');
  if (wrapHost) checkLocalFiles(files, expected);

  const tag = releaseTag(version);
  const intent = { tag, version, sha, prerelease: channel === 'preview', body: releaseBody(plan, download, expected) };
  const api = githubApi(repo, deps);
  const links = (check = verifyLinks) => step('github-links', () => verifyStep(check, 'GitHub 安装包匿名访问复核失败'));
  await step('github-reconcile-repository', () => api.checkRepository());
  if (!wrapHost) {
    await step('github-reconcile-source', async () => {
      const source = await readSource(api, repo, download, expected);
      // 调用方本轮已做整包核验，也必须核对重读的 Release、附件 ID 和元数据。
      requireThat(!rangeRecheck || isDeepStrictEqual(source, verifiedSource), 'GitHub 承载 Release 或附件身份已变化，请人工核对');
    });
    await links(rangeRecheck ? () => verifyLinks({ range: true }) : undefined);
  }

  const attachments = wrapHost ? expected : [];
  let row = await step('github-reconcile-existing', () => snapshot(api, intent));
  if (!row) {
    const created = checkRelease(await api.create(intent), intent, { draft: true });
    row = await step('github-reconcile-created', async () =>
      checkRelease(await snapshot(api, intent), intent, { id: created.id, draft: true }));
  }
  const { id, draft } = row;
  const { missing } = await step('github-reconcile-assets', () => checkAssets(api, row, attachments, repo, draft));
  for (const entry of missing) {
    await step(`github-upload-${entry.arch}`, async () => {
      const uploaded = await api.upload(id, download, entry.arch, files[entry.arch], entry.bytes);
      checkAsset(uploaded, entry, true, repo);
    });
  }

  // 草稿可在中断后续传；公开和已公开的续办都必须重新经过控制端门禁与预约。
  await step('github-reconcile-before-publish', () => verifyStep(beforePublish, 'GitHub 公开前门禁或预约复核失败'));
  if (draft) {
    await step('github-reconcile-draft', async () => {
      row = checkRelease(await snapshot(api, intent), intent, { id, draft: true });
      await checkAssets(api, row, attachments, repo);
    });
    checkRelease(await api.publish(id), intent, { id, draft: false });
  }
  await step('github-reconcile-public', async () => {
    row = checkRelease(await snapshot(api, intent), intent, { id, draft: false });
    await checkAssets(api, row, attachments, repo);
  });
  if (wrapHost) await links();
  return { repo, tag, sha, id, prerelease: intent.prerelease, download };
}
