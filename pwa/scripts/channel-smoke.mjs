import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { chromium } from "playwright";
import { expect } from "playwright/test";
import {
  SETTINGS, PANEL, PREVIEW, STABLE_LABEL, SWITCH_FAILED, checkNow, clickConfirm, closeEveryPage,
  downloadGroup, expectDownloads, expectPushRoutes, expectSelection, expectSingleVersionCache, openPage, switchButton, withOffline,
} from "./channel-smoke-browser.mjs";
import { legacyMigration, legacyOffline, legacyWithoutWorker } from "./channel-smoke-legacy.mjs";
import { CATALOG, FIRST_PREVIEW, NEXT_PREVIEW, STABLE, startSite } from "./channel-smoke-site.mjs";
import { expectCaches, seedCaches, storageSnapshot } from "./channel-smoke-storage.mjs";
import { AIR_PUSH_SCOPE, AIR_PUSH_SCRIPT } from "../src/release/resource-paths.ts";

const DESKTOP = { viewport: { width: 1280, height: 900 } };
const MOBILE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 };
const OTHER_VERSIONS = /其他版本|Other versions/;

async function failedSwitch(page, original, { cachePreserved } = {}) {
  await clickConfirm(switchButton(page, NEXT_PREVIEW), true);
  await expect(PANEL(page).getByRole("status")).toHaveText(SWITCH_FAILED);
  const state = await storageSnapshot(page);
  assert.deepEqual(state.selection, original, "切换失败不能更改已确认的选择");
  if (cachePreserved !== undefined) expectCaches(state, cachePreserved);
  await expectSingleVersionCache(page, original);
}

async function cacheAndSwitch(context, site) {
  const url = site.origin + SETTINGS;
  let page = await openPage(context, url);
  const original = await expectSelection(page, PREVIEW, FIRST_PREVIEW, 1, true);
  const pushSha = await expectPushRoutes(context, site, true);
  assert.equal((await storageSnapshot(page)).pairing.device, undefined);
  await expectDownloads(downloadGroup(page, FIRST_PREVIEW), site, 1, "preview", FIRST_PREVIEW);
  assert.equal((await context.request.get(`${site.origin}/downloads/1/preview/arm64.zip`, { maxRedirects: 0 })).status(), 404);

  site.state.revision = 2;
  await checkNow(page);
  await expect(switchButton(page, NEXT_PREVIEW)).toBeVisible();
  const [confirmation] = await clickConfirm(switchButton(page, NEXT_PREVIEW), false);
  assert.match(confirmation, /1\.0\.0-rc\.4/);
  assert.deepEqual((await storageSnapshot(page)).selection, original);
  await closeEveryPage(context);
  page = await withOffline(context, site, async () => {
    const reopened = await openPage(context, url);
    assert.deepEqual(await expectSelection(reopened, PREVIEW, FIRST_PREVIEW, 1, true), original);
    return reopened;
  });
  await checkNow(page);
  site.state.catalogUnavailable = true;
  await checkNow(page, /无法获取版本|Couldn't check releases/);
  assert.deepEqual((await storageSnapshot(page)).selection, original);
  assert(site.requests.some(({ path, status }) => path === CATALOG && status === 503), "目录不得用 SW 旧响应伪造成功");
  site.state.catalogUnavailable = false;
  await checkNow(page);

  await seedCaches(page);
  for (const mode of ["404", "digest"]) {
    site.state.fault = { id: 2, mode };
    const before = site.requests.length;
    await failedSwitch(page, original, { cachePreserved: true });
    assert(site.requests.slice(before).some(({ path, status }) => path === site.faultPath(2) && status === (mode === "404" ? 404 : 200)), `未访问故障资源：${mode}`);
  }
  site.state.fault = null;
  const other = await openPage(context, url);
  await expectSelection(other, PREVIEW, FIRST_PREVIEW, 1, true);
  await failedSwitch(page, original, { cachePreserved: true });
  assert.deepEqual((await storageSnapshot(other)).selection, original);
  await other.close();

  const restoreClear = await page.evaluateHandle(() => {
    const clear = IDBObjectStore.prototype.clear;
    IDBObjectStore.prototype.clear = function () {
      // 在前几个清除请求已排队后制造异常，检查事务是否整体回滚。
      if (this.name === "sessions") throw new DOMException("Smoke quota fault", "QuotaExceededError");
      return clear.call(this);
    };
    return () => { IDBObjectStore.prototype.clear = clear; };
  });
  try { await failedSwitch(page, original, { cachePreserved: true }); }
  finally { await restoreClear.evaluate(restore => restore()); await restoreClear.dispose(); }

  await clickConfirm(switchButton(page, NEXT_PREVIEW), true);
  const updated = await expectSelection(page, PREVIEW, NEXT_PREVIEW, 2, true);
  assert.equal(updated.generation, original.generation + 1);
  expectCaches(await storageSnapshot(page), false);
  await expectSingleVersionCache(page, updated);
  await withOffline(context, site, async () => {
    await page.reload({ waitUntil: "commit" });
    await expectSelection(page, PREVIEW, NEXT_PREVIEW, 2, true);
  });
  await checkNow(page, /已是最新版本|You're up to date/);
  await expectDownloads(downloadGroup(page, NEXT_PREVIEW), site, 1, "preview", FIRST_PREVIEW);
  await expect(PANEL(page).getByRole("button", { name: OTHER_VERSIONS })).toBeVisible();
  await PANEL(page).getByRole("button", { name: OTHER_VERSIONS }).click();
  await expectDownloads(downloadGroup(page, FIRST_PREVIEW), site, 1, "preview", FIRST_PREVIEW);
  await seedCaches(page);
  await clickConfirm(switchButton(page, FIRST_PREVIEW), true);
  const rolledBack = await expectSelection(page, PREVIEW, FIRST_PREVIEW, 1, true);
  assert.equal(rolledBack.generation, updated.generation + 1);
  expectCaches(await storageSnapshot(page), false);

  await seedCaches(page);
  await clickConfirm(switchButton(page, STABLE), true);
  const stable = await expectSelection(page, STABLE_LABEL, STABLE, 3, true);
  assert.equal(stable.generation, rolledBack.generation + 1);
  expectCaches(await storageSnapshot(page), true);
  await expectDownloads(downloadGroup(page, STABLE), site, 1, "stable", STABLE);
  assert.equal(await expectPushRoutes(context, site, true), pushSha, "产品切版不能换用另一份站点推送脚本");
}

async function isolatedPushRegistration(context, site) {
  await expectPushRoutes(context, site, true);
  const app = await openPage(context, `${site.origin}${SETTINGS}`);
  await expectSelection(app, PREVIEW, FIRST_PREVIEW, 1, true);
  await app.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.endsWith("/sw.js"));
  const scope = `${AIR_PUSH_SCOPE}smoke/`;
  const script = `/${AIR_PUSH_SCRIPT}`;
  await app.evaluate(async ({ scope, script }) => {
    const container = navigator.serviceWorker;
    await container.register(script, { scope });
  }, { scope, script });
  await expect.poll(() => app.evaluate(async path => (await navigator.serviceWorker.getRegistration(path))?.active?.scriptURL, scope))
    .toBe(site.origin + script);
  assert.equal((await app.evaluate(() => navigator.serviceWorker.controller?.scriptURL)), `${site.origin}/sw.js`);
  assert.equal(await app.evaluate(async script => Boolean(await caches.match(script)), script), false);

  const page = await context.newPage();
  assert.equal((await page.goto(`${site.origin}${AIR_PUSH_SCOPE}probe/settings`)).status(), 404);
  await withOffline(context, site, async () => {
    await assert.rejects(page.goto(`${site.origin}${AIR_PUSH_SCOPE}probe/settings?offline=1`, { waitUntil: "commit" }), /ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_RESET|ERR_FAILED/);
  });
  await page.close();

  site.state.pushUnavailable = true;
  await expectPushRoutes(context, site, false);
  assert.equal(await app.evaluate(async scope => {
    const registration = await navigator.serviceWorker.getRegistration(scope);
    const active = registration?.active;
    if (!active) return false;
    try { await registration.update(); return false; }
    catch { return registration.active === active; }
  }, scope), true, "服务器回退不应撤销已安装的独立注册");
  site.state.pushUnavailable = false;
  site.state.pushRevision = 2;
  assert.equal(await app.evaluate(async scope => {
    const registration = await navigator.serviceWorker.getRegistration(scope);
    const active = registration?.active;
    if (!active) return false;
    await registration.update();
    const next = registration.installing ?? registration.waiting;
    if (next && next !== active && next.state !== "activated") {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("通知脚本未激活")), 8_000);
        next.addEventListener("statechange", () => {
          if (next.state === "activated") { clearTimeout(timeout); resolve(); }
        });
      });
    }
    return registration.active !== null && registration.active !== active;
  }, scope), true, "推送脚本应在原作用域刷新");
}

async function retiredVersion(context, site) {
  const url = site.origin + SETTINGS;
  let page = await openPage(context, url);
  const original = await expectSelection(page, PREVIEW, FIRST_PREVIEW, 1, true);
  site.state.revision = 3;
  await checkNow(page);
  assert(!site.catalog().channels.preview.some(({ version }) => version === FIRST_PREVIEW));
  await expectDownloads(downloadGroup(page, FIRST_PREVIEW), site, 1, "preview", FIRST_PREVIEW);
  site.state.revision = 4;
  for (const path of ["/versions/1/index.json", "/versions/1/missing.js", "/downloads/1/preview/arm64.zip"]) {
    assert.equal((await context.request.get(site.origin + path, { maxRedirects: 0 })).status(), 404);
  }
  await closeEveryPage(context);
  page = await openPage(context, url);
  assert.deepEqual(await expectSelection(page, PREVIEW, FIRST_PREVIEW, 1, true), original);
  await expect(PANEL(page).getByText(/安装包已下架|This download is no longer available/)).toBeVisible();
  await expect(PANEL(page).getByRole("link")).toHaveCount(0);
  await closeEveryPage(context);
  await withOffline(context, site, async () => {
    const reopened = await openPage(context, url);
    assert.deepEqual(await expectSelection(reopened, PREVIEW, FIRST_PREVIEW, 1, true), original);
    assert(await reopened.evaluate(async ({ cacheName, pwa }) => (await caches.open(cacheName)).delete(`/versions/${pwa}/index.html`), original));
    await closeEveryPage(context);
    const damaged = await openPage(context, url);
    await expect(damaged.getByText("无法打开已选版本。请检查网络和浏览器存储后重试。")).toBeVisible();
    assert.deepEqual((await storageSnapshot(damaged)).selection, original, "离线缓存损坏也不能擅自改选");
  });
}

async function noWorkerColdStart(context, site) {
  site.state.revision = 2;
  const page = await openPage(context, site.origin + SETTINGS);
  await expectSelection(page, STABLE_LABEL, STABLE, 3, false);
  await expect(PANEL(page).getByText(/无法离线启动|internet connection is required/)).toBeVisible();
  await expectDownloads(downloadGroup(page, STABLE), site, 1, "stable", STABLE);
  await closeEveryPage(context);
  await withOffline(context, site, async () => {
    const offline = await context.newPage();
    await assert.rejects(offline.goto(site.origin + SETTINGS, { waitUntil: "commit" }), /ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_RESET/);
  });
}

async function screenshot(context, site, output, name) {
  site.state.revision = 2;
  const page = await openPage(context, site.origin + SETTINGS);
  await expectSelection(page, STABLE_LABEL, STABLE, 3, true);
  await expect(downloadGroup(page, STABLE).getByRole("link", { name: /^Intel/ })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await PANEL(page).evaluate(panel => {
    const view = panel.closest(".pwa-settings-view");
    const header = view.querySelector(".pwa-settings-header");
    view.scrollBy({ top: panel.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 12, behavior: "instant" });
  });
  await expect(page.getByRole("heading", { name: "版本与下载" })).toBeInViewport();
  await page.screenshot({ path: join(output, `settings-release-${name}.png`) });
}

async function withContext(browser, site, options, operation) {
  site.reset();
  const { noWorker, ...view } = options;
  const context = await browser.newContext({
    locale: "zh-CN", colorScheme: "light", acceptDownloads: true,
    serviceWorkers: noWorker ? "block" : "allow", ...view,
  });
  context.setDefaultTimeout(12_000);
  const outside = [];
  try {
    await context.route(url => url.origin !== site.origin, async route => {
      outside.push(new URL(route.request().url()).origin);
      await route.abort("blockedbyclient");
    });
    await context.routeWebSocket(url => url.origin !== site.origin.replace(/^http:/, "ws:"), async socket => {
      outside.push(new URL(socket.url()).origin);
      await socket.close();
    });
    if (noWorker) await context.addInitScript(() => Object.defineProperty(navigator, "serviceWorker", { value: undefined }));
    await operation(context, site);
    assert.deepEqual(outside, [], "冒烟不应尝试访问外站");
  } finally { await context.close(); }
}

async function run(output, screenshots) {
  const site = await startSite(output);
  try {
    const browser = await chromium.launch({ args: ["--no-proxy-server", "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
    try {
      const scenarios = [
        ["真实 SW 冷启、故障、切版和下载", DESKTOP, cacheAndSwitch],
        ["固定通知脚本更新、回退和离线路由隔离", DESKTOP, isolatedPushRegistration],
        ["五版本保留期下架后从缓存重启", DESKTOP, retiredVersion],
        ["RC.2 旧缓存离线继续使用", DESKTOP, legacyOffline],
        ["RC.2 同源迁移、窗口核对、配对保留", DESKTOP, legacyMigration],
        ["禁用 SW 后 Stable 优先和下载", { ...DESKTOP, noWorker: true }, noWorkerColdStart],
        ["禁用 SW 后迁移的二次人工确认", { ...DESKTOP, noWorker: true }, legacyWithoutWorker],
      ];
      for (const [label, options, scenario] of scenarios) {
        try {
          await withContext(browser, site, options, scenario);
          console.log(`通过：${label}`);
        } catch (error) { throw new Error(`场景失败：${label}`, { cause: error }); }
      }
      if (screenshots) {
        await mkdir(screenshots, { recursive: true });
        for (const [name, view] of [["desktop", DESKTOP], ["mobile", MOBILE]]) {
          await withContext(browser, site, view, (context, active) => screenshot(context, active, screenshots, name));
        }
      }
    } finally { await browser.close(); }
  } finally { await site.close(); }
}

const args = process.argv.slice(2);
if (args.length < 1 || args.length > 2 || !isAbsolute(args[0])) {
  console.error("用法：node pwa/scripts/channel-smoke.mjs <channel-build.mjs 构建 1 的绝对输出目录> [截图目录]");
  process.exitCode = 1;
} else {
  try { await run(...args); }
  catch (error) { console.error(error); process.exitCode = 1; }
}