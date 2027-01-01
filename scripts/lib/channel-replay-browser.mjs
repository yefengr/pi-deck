import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { downloadName, downloadUrl } from '../../packages/protocol/dist/release/index.js';
import { expectPairing, seedLegacy, storageSnapshot } from '../../pwa/scripts/channel-smoke-storage.mjs';
import { LEGACY_FIXTURE, LEGACY_RELAY, startReplaySite } from './channel-replay-site.mjs';

const requirePwa = createRequire(new URL('../../pwa/package.json', import.meta.url));
const OLD_REPO = 'yefengr/pi-deck';
const SETTINGS = '/app/settings';
const TIMEOUT = 15_000;
const panel = page => page.getByTestId('air-release');

async function selection(page, channel, entry, build) {
  await page.waitForFunction(({ channel, version }) => {
    const selected = window.__PI_AIR_RELEASE__?.selection;
    return selected?.channel === channel && selected.version === version;
  }, { channel, version: entry.version });
  const actual = await page.evaluate(() => ({
    row: window.__PI_AIR_RELEASE__.selection,
    script: document.querySelector('script[type="module"][src]')?.getAttribute('src'),
  }));
  assert.equal(actual.row.pwa, entry.pwa, '回放启动的 PWA 构建号不符');
  assert.equal(actual.row.host, entry.host, '回放选择的 Host 构建号不符');
  assert.equal(actual.row.indexSha256, build.indexSha256, '回放选择的 PWA 索引摘要不符');
  assert(actual.script?.startsWith(`/versions/${entry.pwa}/`), '未从相应构建入口启动');
  return actual.row;
}

async function acceptSwitch(button, version) {
  const page = button.page();
  const confirmation = page.waitForEvent('dialog').then(async dialog => {
    const correct = dialog.type() === 'confirm' && dialog.message().includes(version);
    if (correct) await dialog.accept();
    else await dialog.dismiss();
    assert(correct, '切换提示未确认目标版本');
  });
  await Promise.all([confirmation, button.click()]);
}

async function clickDownload(link, url, name) {
  const page = link.page();
  const match = value => value.href === url;
  let requested = false;
  let safe = false;
  const mock = async route => {
    const req = route.request();
    const headers = await req.allHeaders();
    requested = true;
    safe = req.method() === 'GET' && req.isNavigationRequest() && !headers.cookie && !headers.authorization && !headers.referer;
    await route.fulfill({ body: 'Pi Air download replay fixture', headers: {
      'content-type': 'application/zip', 'content-disposition': `attachment; filename="${name}"`,
    } });
  };
  // 只响应已经从 DOM 核验过的精确外链，实际附件由发布控制端另行取证。
  await page.route(match, mock, { times: 1 });
  try {
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
    assert(requested && safe, '下载必须是不带凭据或来源的普通外链');
    assert.equal(download.url(), url, '浏览器下载地址不符');
    assert.equal(download.suggestedFilename(), name, '浏览器建议文件名不符');
    await download.delete();
  } finally { await page.unroute(match, mock); }
}

function checks({ catalog, repo, expect }) {
  let legacyLinks = false;
  const version = channel => catalog.channels[channel][0].version;
  const selected = (page, channel) => {
    const entry = catalog.channels[channel][0];
    return selection(page, channel, entry, catalog.builds.pwa.find(({ id }) => id === entry.pwa));
  };
  async function downloads(frame, channel) {
    const entry = catalog.channels[channel][0];
    const carrier = catalog.downloads.find(row => row.channel === channel && row.host === entry.host);
    const group = frame.locator(`[data-release-download-version="${entry.version}"]`);
    const links = group.getByRole('link');
    await expect(links).toHaveCount(2);
    for (const [index, arch] of ['arm64', 'x64'].entries()) {
      const name = downloadName(carrier, arch);
      const canonical = downloadUrl(repo, carrier, arch);
      const legacy = downloadUrl(OLD_REPO, carrier, arch);
      const link = links.nth(index);
      const label = arch === 'arm64' ? /^(?:Apple 芯片|Apple Silicon) · / : /^Intel 芯片 · /;
      await expect(link).toBeVisible();
      const text = await link.innerText();
      assert(label.test(text) && text.replace(label, '') === name, `${channel} ${arch} 下载显示的文件名不符`);
      const actual = await link.getAttribute('href');
      assert(actual === canonical || (repo !== OLD_REPO && actual === legacy), `${channel} ${arch} 下载链接与承载版本不符`);
      await clickDownload(link, actual, name);
      legacyLinks ||= actual !== canonical;
    }
  }
  async function settings(page, channel) {
    const row = await selected(page, channel);
    assert.equal(new URL(page.url()).pathname, SETTINGS, '换版不得离开设置深链');
    await expect(panel(page).getByText(`${channel === 'stable' ? 'Stable' : 'Preview'} ${version(channel)}`, { exact: true })).toBeVisible();
    await downloads(panel(page), channel);
    return row;
  }
  return { version, selected, settings, downloads, legacyLinks: () => legacyLinks };
}

async function firstAndExisting(context, origin, check) {
  let page = await context.newPage();
  await page.goto(`${origin}/app`, { waitUntil: 'commit' });
  await check.selected(page, 'stable');
  await page.goto(origin + SETTINGS, { waitUntil: 'commit' });
  await check.settings(page, 'stable');
  const switchTo = channel => acceptSwitch(panel(page).locator(`[data-switch-version="${check.version(channel)}"]`), check.version(channel));
  await switchTo('preview');
  const preview = await check.settings(page, 'preview');
  await page.close();
  page = await context.newPage();
  await page.goto(origin + SETTINGS, { waitUntil: 'commit' });
  assert.deepEqual(await check.settings(page, 'preview'), preview, 'Stable 默认版不得覆盖已有 Preview 选择');
  await switchTo('stable');
  await check.settings(page, 'stable');
}

async function legacySelector(context, origin, check, expect) {
  const page = await context.newPage();
  await page.goto(origin + LEGACY_FIXTURE);
  const relay = origin.replace(/^http:/, 'ws:') + LEGACY_RELAY;
  const pair = await seedLegacy(page, relay);
  await page.goto(origin + SETTINGS, { waitUntil: 'commit' });
  await expect(page.getByRole('button', { name: '继续使用旧版' })).toBeVisible();
  await check.downloads(page, 'stable');
  assert.equal((await storageSnapshot(page)).selection, null, '迁移未确认时不得选择新版');
  await acceptSwitch(page.getByRole('button', { name: '切换新版' }), check.version('stable'));
  await check.settings(page, 'stable');
  expectPairing(await storageSnapshot(page), pair, relay);
}

async function withIsolatedContext(browser, site, operation) {
  const context = await browser.newContext({ locale: 'zh-CN', acceptDownloads: true });
  context.setDefaultTimeout(TIMEOUT);
  let outside = false;
  try {
    await context.route(url => url.origin !== site.origin, route => {
      outside = true;
      return route.abort('blockedbyclient');
    });
    await context.routeWebSocket('**/*', socket => {
      if (socket.url() !== site.origin.replace(/^http:/, 'ws:') + LEGACY_RELAY) outside = true;
      return socket.close();
    });
    await operation(context);
    assert(!outside && !site.attemptedOutside(), '晋升浏览器尝试了未授权的网络请求');
  } finally { await context.close(); }
}

export async function runReplay({ catalog, files, repo, scratch }) {
  const { chromium, expect: browserExpect } = requirePwa('playwright/test');
  const check = checks({ catalog, repo, expect: browserExpect.configure({ timeout: TIMEOUT }) });
  const dir = await mkdtemp(join(scratch, 'replay-'));
  try {
    const site = await startReplaySite({ catalog, files });
    try {
      const env = { HOME: dir, TMPDIR: dir, XDG_CACHE_HOME: dir, XDG_CONFIG_HOME: dir, LANG: 'C' };
      const browser = await chromium.launch({ env, downloadsPath: dir, timeout: TIMEOUT, args: [
        `--proxy-server=${site.origin}`, '--proxy-bypass-list=<-loopback>', '--disable-background-networking', '--disable-quic',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      ] });
      try {
        await withIsolatedContext(browser, site, context => firstAndExisting(context, site.origin, check));
        await withIsolatedContext(browser, site, context => legacySelector(context, site.origin, check, browserExpect));
      } finally { await browser.close(); }
      return { legacyLinks: check.legacyLinks() };
    } finally { await site.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}
