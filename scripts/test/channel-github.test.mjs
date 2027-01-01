import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { downloadName, downloadUrl, releaseTag } from '../../packages/protocol/dist/release/index.js';
import { checkPromotionTag, publishGitHub, verifyAttachmentSource } from '../lib/channel-github.mjs';
import { fileSummary } from '../lib/channel-mac-format.mjs';

const archs = ['arm64', 'x64'];
const commit = 'a'.repeat(40);
const sourceCommit = 'b'.repeat(40);
const renamed = 'yefengr/pi-air';
const original = 'yefengr/pi-deck';
const version = '1.0.0-rc.10';
const commitRef = (tag, sha) => ({ ref: `refs/tags/${tag}`, object: { type: 'commit', sha } });
const artifact = { bytes: 42, sha256: 'd'.repeat(64) };

async function fixture(t, { repo = original, channel = 'preview', wrapHost = true } = {}) {
  const plan = { changed: true, version: channel === 'preview' ? version : '1.0.0', channel, sha: commit,
    mode: channel === 'preview' ? 'fast' : 'promote', wrapHost, components: { host: { id: 7 } } };
  const sourceVersion = wrapHost ? plan.version : channel === 'preview' ? '1.0.0-rc.3' : '0.9.9';
  const download = { host: 7, version: sourceVersion, sha: wrapHost ? commit : sourceCommit, channel,
    arm64: artifact, x64: artifact };
  let files;
  if (wrapHost) {
    const dir = await mkdtemp(join(tmpdir(), 'channel-github-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    files = {};
    for (const arch of archs) {
      files[arch] = join(dir, `${arch}.zip`);
      await writeFile(files[arch], `fake zip fixture for ${arch}`);
      download[arch] = fileSummary(files[arch]);
    }
  }
  const events = [];
  const tag = releaseTag(plan.version);
  const input = { repo, plan, download, files, beforePublish: () => events.push('gate'), verifyLinks: () => events.push('links') };
  const rows = [];
  const refs = [];
  const assets = new Map();
  let nextRelease = 50;
  let nextAsset = 100;
  const assetFor = (download, arch, draft = false) => ({
    id: nextAsset++, name: downloadName(download, arch), state: 'uploaded', size: download[arch].bytes,
    digest: `sha256:${download[arch].sha256}`,
    browser_download_url: draft ? downloadUrl(repo, download, arch).replace(releaseTag(download.version), 'untagged-1234567890abcdef1234') :
      downloadUrl(repo, download, arch),
  });
  function addSource(source = download) {
    const sourceTag = releaseTag(source.version);
    const row = { id: nextRelease++, tag_name: sourceTag, name: sourceTag, target_commitish: source.sha, draft: false,
      prerelease: source.channel === 'preview', body: '历史正文保留 https://github.com/yefengr/pi-deck/releases/download/旧地址' };
    rows.push(row);
    refs.push(commitRef(sourceTag, source.sha));
    assets.set(row.id, archs.map(arch => assetFor(source, arch)));
    return row;
  }
  const state = { failUpload: false, losePatch: false, breakLinksOnPatch: false, readOnlyRepo: false };
  const deps = { run: async (_command, args) => {
    const [method, raw] = args.slice(4, 6);
    const path = new URL(raw, 'https://api.github.com');
    const endpoint = path.pathname;
    const root = `/repos/${repo}`;
    const id = Number(endpoint.split('/')[5]);
    const field = key => args.find(arg => arg.startsWith(`${key}=`))?.slice(key.length + 1);
    const page = data => `HTTP/2.0 200 OK\nContent-Type: application/json\n\n${JSON.stringify(data)}`;
    if (method === 'GET' && endpoint === root) return JSON.stringify({ full_name: repo, id: 1, private: false,
      visibility: 'public', fork: false, archived: false, disabled: false, permissions: { push: !state.readOnlyRepo } });
    if (method === 'GET' && endpoint.startsWith(`${root}/git/matching-refs/tags/`)) {
      return page(refs.filter(row => row.ref.startsWith(`refs/tags/${endpoint.split('/').at(-1)}`)));
    }
    if (method === 'GET' && endpoint === `${root}/releases`) return page(rows);
    if (method === 'GET' && endpoint === `${root}/releases/${id}/assets`) return page(assets.get(id));
    if (method === 'POST' && endpoint === `${root}/releases`) {
      events.push('create');
      const row = { id: nextRelease++, tag_name: field('tag_name'), name: field('name'), body: field('body'),
        target_commitish: field('target_commitish'), draft: field('draft') === 'true', prerelease: field('prerelease') === 'true' };
      rows.push(row);
      assets.set(row.id, []);
      return JSON.stringify(row);
    }
    if (method === 'POST' && path.hostname === 'uploads.github.com' && endpoint === `${root}/releases/${id}/assets`) {
      const arch = archs.find(arch => path.searchParams.get('name') === downloadName(download, arch));
      events.push(`upload:${arch}`);
      if (state.failUpload && arch === 'x64') throw new Error('raw failure, fake-token');
      const row = assetFor(download, arch, true);
      assets.get(id).push(row);
      return JSON.stringify(row);
    }
    if (method === 'PATCH' && endpoint === `${root}/releases/${id}`) {
      events.push('patch');
      const row = rows.find(row => row.id === id);
      row.draft = false;
      if (!refs.some(ref => ref.ref === `refs/tags/${row.tag_name}`)) refs.push(commitRef(row.tag_name, row.target_commitish));
      for (const asset of assets.get(id)) asset.browser_download_url = state.breakLinksOnPatch ?
        'https://assets.invalid/link?sig=fake-token' : downloadUrl(repo, download, archs.find(arch => asset.name === downloadName(download, arch)));
      if (state.losePatch) throw new Error('raw failure, fake-token');
      return JSON.stringify(row);
    }
    throw new Error('unexpected fake API request');
  } };
  return { input, deps, tag, rows, refs, assets, events, state, addSource, assetFor,
    publish: (override = {}) => publishGitHub({ ...input, ...override }, deps) };
}

test('初次 Preview 发布忽略同前缀非精确 Tag，公开后复核且同意图续办不重复写', async t => {
  const f = await fixture(t);
  f.refs.push(commitRef(`${f.tag}0`, sourceCommit));
  const result = await f.publish();
  assert.deepEqual(result, { repo: original, tag: f.tag, sha: commit, prerelease: true, id: f.rows[0].id, download: f.input.download });
  assert.deepEqual(f.events, ['create', 'upload:arm64', 'upload:x64', 'gate', 'patch', 'links']);
  assert.match(f.rows[0].body, /Pi Air 1\.0\.0-rc\.10 · preview/u);
  assert.ok(f.rows[0].body.includes(downloadUrl(original, f.input.download, 'arm64')));
  assert.doesNotMatch(f.rows[0].body, /fixture|Docker|generation/u);
  f.events.length = 0;
  assert.deepEqual(await f.publish(), result);
  assert.deepEqual(f.events, ['gate', 'links']);
  f.events.length = 0;
  await assert.rejects(f.publish({ beforePublish: () => Promise.reject(new Error('预约已失效')) }), /门禁或预约/u);
  assert.deepEqual(f.events, []);
});

test('草稿部分上传及公开应答丢失均停止，显式续办不重传、不重复公开', async t => {
  const f = await fixture(t);
  f.state.failUpload = true;
  await assert.rejects(f.publish(), error => /附件上传未确认.*可能已写入/u.test(error.message) && !/fake-token/u.test(String(error)));
  assert.deepEqual(f.events, ['create', 'upload:arm64', 'upload:x64']);
  f.events.length = 0;
  f.state.failUpload = false;
  f.state.losePatch = true;
  await assert.rejects(f.publish(), /公开未确认.*可能已写入/u);
  assert.deepEqual(f.events, ['upload:x64', 'gate', 'patch']);
  f.events.length = 0;
  await f.publish();
  assert.deepEqual(f.events, ['gate', 'links']);
});

test('纯 PWA 发布先核对改名前的承载 Release 与直链，只给新产品加 Release', async t => {
  const f = await fixture(t, { repo: renamed, wrapHost: false });
  const source = f.addSource();
  const result = await f.publish();
  assert.equal(result.repo, renamed);
  assert.equal(result.download.version, '1.0.0-rc.3');
  assert.deepEqual(f.events, ['links', 'create', 'gate', 'patch']);
  assert.deepEqual(f.assets.get(result.id), []);
  assert.match(source.body, /yefengr\/pi-deck/u);
  assert.ok(f.rows.find(row => row.id === result.id).body.includes(downloadUrl(renamed, f.input.download, 'x64')));
  f.events.length = 0;
  await f.publish();
  assert.deepEqual(f.events, ['links', 'gate']);
});

test('现仓 Stable 被拒，改名后 Stable 可从 Preview 承载记录核对核心来源', async t => {
  const f = await fixture(t, { repo: renamed, channel: 'stable' });
  const preview = { ...f.input.download, channel: 'preview', version: '1.0.0-rc.3', sha: sourceCommit };
  f.addSource(preview);
  const source = { ...f.input.download, version: '0.9.9', sha: sourceCommit };
  const stable = f.addSource(source);
  await verifyAttachmentSource({ repo: renamed, download: preview }, f.deps);
  const [arm64, x64] = f.assets.get(stable.id).map(asset => asset.id);
  f.assets.get(stable.id).reverse();
  assert.deepEqual(await verifyAttachmentSource({ repo: renamed, download: source }, f.deps), {
    releaseId: stable.id, assets: { arm64, x64 },
  });
  stable.prerelease = true;
  await assert.rejects(verifyAttachmentSource({ repo: renamed, download: source }, f.deps), /Release/u);
  await assert.rejects(f.publish({ repo: original }), /不允许/u);
  assert.deepEqual(f.events, []);
  assert.equal((await f.publish({ verifyLinks: options => {
    assert.equal(options, undefined);
    assert.ok(f.events.includes('patch'));
  } })).prerelease, false);
});

test('本轮 Stable 复用身份一致才走 Range；未传身份仍走原匿名核验', async t => {
  const f = await fixture(t, { repo: renamed, channel: 'stable', wrapHost: false });
  const source = f.addSource();
  const verifiedSource = await verifyAttachmentSource({ repo: renamed, download: f.input.download }, f.deps);
  const options = [];
  const verifyLinks = value => { options.push(value); f.events.push('links'); };
  const steps = [];
  const step = async (name, task) => { steps.push(name); return task(); };
  const result = await f.publish({ verifiedSource, verifyLinks, step });
  assert.deepEqual(options, [{ range: true }]);
  assert.deepEqual(f.events, ['links', 'create', 'gate', 'patch']);
  assert.ok(steps.indexOf('github-reconcile-source') < steps.indexOf('github-links'));
  assert.notEqual(result.id, source.id);
  assert.deepEqual(f.assets.get(result.id), []);
  f.events.length = 0;
  await f.publish({ verifyLinks });
  assert.deepEqual(options, [{ range: true }, undefined]);
  assert.deepEqual(f.events, ['links', 'gate']);
});

test('Stable 承载 Release 或任何一架构附件换 ID，或同 ID 摘要变化，均拒绝 Range 和写入', async t => {
  const f = await fixture(t, { repo: renamed, channel: 'stable', wrapHost: false });
  const source = f.addSource();
  const verifiedSource = await verifyAttachmentSource({ repo: renamed, download: f.input.download }, f.deps);
  const assets = f.assets.get(source.id);
  source.id += 100;
  f.assets.set(source.id, assets);
  await assert.rejects(f.publish({ verifiedSource }), /身份已变化/u);
  source.id = verifiedSource.releaseId;
  for (const asset of assets) {
    const { id, digest } = asset;
    asset.id += 100;
    await assert.rejects(f.publish({ verifiedSource }), /身份已变化/u);
    asset.id = id;
    asset.digest = `sha256:${'e'.repeat(64)}`;
    await assert.rejects(f.publish({ verifiedSource }), /附件不完整或与记录冲突/u);
    asset.digest = digest;
  }
  assert.deepEqual(f.events, []);
});

test('不接受对 Preview 或首次封装的同轮 Range 核验凭据', async t => {
  for (const options of [{ wrapHost: false }, { repo: renamed, channel: 'stable' }]) {
    const f = await fixture(t, options);
    const verifiedSource = { releaseId: 50, assets: { arm64: 100, x64: 101 } };
    await assert.rejects(f.publish({ verifiedSource }), /仅用于复用 Stable/u);
    assert.deepEqual(f.events, []);
  }
});

test('复用来源或匿名直链未通过时不创建产品草稿', async t => {
  const f = await fixture(t, { wrapHost: false });
  const source = f.addSource();
  const arm = f.assets.get(source.id)[0];
  const digest = arm.digest;
  arm.digest = null;
  await assert.rejects(f.publish(), /附件/u);
  assert.deepEqual(f.events, []);
  arm.digest = digest;
  await assert.rejects(f.publish({ verifyLinks: () => { throw new Error('fake-token'); } }), /匿名访问复核失败/u);
  assert.deepEqual(f.events, []);
});

test('新晋升预约前只读预查仓库和精确正式 Tag，忽略同前缀的 Tag', async t => {
  const f = await fixture(t, { repo: renamed, channel: 'stable', wrapHost: false });
  const { repo, plan } = f.input;
  f.refs.push(commitRef(`${f.tag}0`, sourceCommit));
  f.addSource(); // 复用的旧承载版本不是本轮正式号。
  await checkPromotionTag({ repo, plan }, f.deps);
  await assert.rejects(checkPromotionTag({ repo: original, plan }, f.deps), /不允许/u);
  await assert.rejects(checkPromotionTag({ repo, plan: { ...plan, channel: 'preview' } }, f.deps), /只能预查/u);
  await assert.rejects(checkPromotionTag({ repo, plan: { ...plan, version } }, f.deps), /只能预查/u);
  f.state.readOnlyRepo = true;
  await assert.rejects(checkPromotionTag({ repo, plan }, f.deps), /不是可写的指定公开原仓/u);
  f.state.readOnlyRepo = false;
  f.refs.push(commitRef(f.tag, commit));
  await assert.rejects(checkPromotionTag({ repo, plan }, f.deps), /请先核账/u);
  assert.deepEqual(f.events, []);
});

test('新晋升撞到正式 Release 或草稿，按 Tag 和标题检查且不写入', async t => {
  const f = await fixture(t, { repo: renamed, channel: 'stable', wrapHost: false });
  const { repo, plan } = f.input;
  const row = f.addSource({ ...f.input.download, version: plan.version, sha: plan.sha });
  f.refs.pop(); // 没有 Tag 也不能放过同名 Release。
  await assert.rejects(checkPromotionTag({ repo, plan }, f.deps), /请先核账/u);
  row.draft = true;
  row.name = '其他标题';
  await assert.rejects(checkPromotionTag({ repo, plan }, f.deps), /请先核账/u);
  row.tag_name = '其他 Tag';
  row.name = f.tag;
  await assert.rejects(checkPromotionTag({ repo, plan }, f.deps), /请先核账/u);
  assert.deepEqual(f.events, []);
});

test('错误 SHA、注解 Tag、重复 Release 和已公开缺件均拒绝且不写入', async t => {
  const f = await fixture(t);
  const ref = commitRef(f.tag, sourceCommit);
  f.refs.push(ref);
  await assert.rejects(f.publish(), /Tag/u);
  ref.object = { type: 'tag', sha: commit };
  await assert.rejects(f.publish(), /Tag/u);
  f.refs.length = 0;
  f.addSource();
  f.addSource();
  f.refs.pop();
  await assert.rejects(f.publish(), /Release/u);
  assert.deepEqual(f.events, []);

  const g = await fixture(t);
  const { id } = await g.publish();
  g.events.length = 0;
  g.assets.get(id).pop();
  await assert.rejects(g.publish(), /附件/u);
  assert.deepEqual(g.events, []);
});

test('Publish 门禁未通过或在门禁期间草稿变化均不 PATCH', async t => {
  const f = await fixture(t);
  await assert.rejects(f.publish({ beforePublish: () => Promise.reject(new Error('fake-key')) }),
    error => /门禁或预约/u.test(error.message) && !/fake-key/u.test(String(error)));
  assert.deepEqual(f.events, ['create', 'upload:arm64', 'upload:x64']);
  await assert.rejects(f.publish({ beforePublish: () => { f.rows[0].body = '变更正文'; } }), /Release/u);
  assert.ok(!f.events.includes('patch'));
});

test('不自动处理冲突或异常附件，并拒绝公开读回中的错误直链', async t => {
  const f = await fixture(t);
  f.state.failUpload = true;
  await assert.rejects(f.publish(), /附件上传/u);
  const files = f.assets.get(f.rows[0].id);
  const first = files[0];
  for (const bad of [{ ...first, name: 'extra.zip' }, first]) {
    files.push(bad);
    await assert.rejects(f.publish(), /附件/u);
    files.pop();
  }
  const backup = { ...first };
  for (const mutate of [{ state: 'starter' }, { size: 1 }, { digest: null }]) {
    Object.assign(first, backup, mutate);
    await assert.rejects(f.publish(), /附件/u);
  }
  Object.assign(first, backup);
  f.events.length = 0;
  f.state.failUpload = false;
  f.state.breakLinksOnPatch = true;
  await assert.rejects(f.publish(), error => /附件/u.test(error.message) && !/fake-token/u.test(String(error)));
  assert.deepEqual(f.events, ['upload:x64', 'gate', 'patch']);
});

test('本地 ZIP 与记录不符时不允许创建草稿，也不回显路径', async t => {
  const f = await fixture(t);
  await writeFile(f.input.files.x64, 'different');
  await assert.rejects(f.publish(), error => /本地文件/u.test(error.message) && !String(error).includes(f.input.files.x64));
  assert.deepEqual(f.events, []);
});
