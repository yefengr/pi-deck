import assert from "node:assert/strict";
import { expect } from "playwright/test";
import { RELEASE_SHELL_MESSAGE } from "../src/release/resource-paths.ts";
import { SETTINGS, PREVIEW, clickConfirm, closeEveryPage, downloadGroup, expectDownloads, expectSelection, openPage, withOffline } from "./channel-smoke-browser.mjs";
import { FIRST_PREVIEW, LEGACY_ASSET, LEGACY_ASSET_TEXT } from "./channel-smoke-site.mjs";
import { expectCaches, expectPairing, seedLegacy, storageSnapshot } from "./channel-smoke-storage.mjs";

const migrateButton = page => page.getByRole("button", { name: "切换新版" });
const continueButton = page => page.getByRole("button", { name: "继续使用旧版" });

async function legacyUntouched(page, pair, relayUrl) {
  const storage = await storageSnapshot(page);
  assert.equal(storage.selection, null, "确认之前不能创建选择或迁移标记");
  expectPairing(storage, pair, relayUrl);
  expectCaches(storage, true);
}

async function seedOldPage(context, site) {
  site.state.legacy = true;
  const oldTab = await openPage(context, `${site.origin}/app`);
  await expect(oldTab.locator("#rc2-marker")).toBeVisible();
  const relayUrl = site.origin.replace(/^http:/, "ws:") + "/custom/relay?target=loopback";
  const pair = await seedLegacy(oldTab, relayUrl);
  return { oldTab, pair, relayUrl };
}

async function oldAndWaiting(context, site) {
  const { oldTab, pair, relayUrl } = await seedOldPage(context, site);
  // 注册前打开真正的应用窗口；/fixture 不属于应用，不应参与核窗。
  const uncontrolled = await openPage(context, site.origin + SETTINGS);
  await expect(uncontrolled.locator("#rc2-marker")).toBeVisible();
  await oldTab.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js", { scope: "/app" });
    await navigator.serviceWorker.ready;
  });
  await oldTab.reload({ waitUntil: "commit" });
  await oldTab.waitForFunction(() => navigator.serviceWorker.controller);
  await expect(oldTab.locator("#rc2-marker")).toBeVisible();
  const precached = () => oldTab.evaluate(async path => (await (await caches.open("pi-air-runtime-precache")).keys()).some(key =>
    new URL(key.url).pathname === path), LEGACY_ASSET);
  assert(await precached(), "旧 Worker 必须实际预缓存迁移资产");

  site.state.legacy = false;
  const url = site.origin + SETTINGS;
  const page = await openPage(context, url);
  await expect(continueButton(page)).toBeVisible();
  await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration("/app"))?.waiting?.state)).toBe("installed");
  await legacyUntouched(page, pair, relayUrl);
  return { oldTab, uncontrolled, page, pair, relayUrl };
}

export async function legacyOffline(context, site) {
  const { page, pair, relayUrl } = await oldAndWaiting(context, site);
  // 旧 NetworkFirst 已收到新壳；断网时仍能明确选择继续 RC.2，且不写新版选择。
  await withOffline(context, site, async () => {
    await page.reload({ waitUntil: "commit" });
    await expect(continueButton(page)).toBeVisible();
    await continueButton(page).click();
    await expect(page.locator("#rc2-marker")).toBeVisible();
    const asset = await page.evaluate(async path => (await fetch(path)).text(), LEGACY_ASSET);
    assert.equal(asset, LEGACY_ASSET_TEXT);
    await legacyUntouched(page, pair, relayUrl);
  });
  // 关闭所有旧窗口后浏览器可自然交接壳，但不代表用户已同意迁移。
  await closeEveryPage(context);
  const reopened = await openPage(context, `${site.origin}/fixture`);
  await reopened.waitForFunction(async () => {
    const registration = await navigator.serviceWorker.getRegistration("/app");
    return !registration?.waiting && registration?.active?.state === "activated";
  });
  await reopened.goto(site.origin + SETTINGS, { waitUntil: "commit" });
  await expect.poll(() => reopened.evaluate(type => new Promise(resolve => {
    if (!navigator.serviceWorker.controller) return resolve(false);
    const channel = new MessageChannel();
    const finish = value => { clearTimeout(timeout); channel.port1.close(); resolve(value); };
    const timeout = setTimeout(() => finish(false), 750);
    channel.port1.onmessage = ({ data }) => finish(data === true);
    navigator.serviceWorker.controller.postMessage({ type }, [channel.port2]);
  }), RELEASE_SHELL_MESSAGE), { timeout: 12_000 }).toBe(true);
  await expect(migrateButton(reopened)).toBeVisible();
  site.state.legacyAssetMissing = true;
  const frozen = await reopened.evaluate(async path => (await fetch(path)).text(), LEGACY_ASSET);
  assert.equal(frozen, LEGACY_ASSET_TEXT, "新 Worker 接管后应继续支持 RC.2 旧资产");
  await legacyUntouched(reopened, pair, relayUrl);
}

export async function legacyMigration(context, site) {
  const { oldTab, uncontrolled, page, pair, relayUrl } = await oldAndWaiting(context, site);
  await expectDownloads(downloadGroup(page, FIRST_PREVIEW), site, 1, "preview", FIRST_PREVIEW);
  // 旧按钮的裸消息不得交接壳；多窗时连用户明确确认也不能激活或迁移。
  await oldTab.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration("/app");
    registration.waiting.postMessage({ type: "SKIP_WAITING" });
  });
  const migrateBlocked = async () => {
    await clickConfirm(migrateButton(page), true);
    await expect(page.getByText("无法安全切换。请关闭其他 Pi Air 页面后重试，或等任务结束后重新打开应用。", { exact: true })).toBeVisible();
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration("/app"))?.waiting?.state), "installed");
    await legacyUntouched(page, pair, relayUrl);
  };
  await migrateBlocked();
  await oldTab.close();
  assert.equal(await uncontrolled.evaluate(() => navigator.serviceWorker.controller), null);
  await migrateBlocked();
  await uncontrolled.close();

  await clickConfirm(migrateButton(page), true);
  await expectSelection(page, PREVIEW, FIRST_PREVIEW, 1, true);
  await expect(page.getByRole("textbox", { name: "Relay 地址" })).toHaveValue(relayUrl);
  const after = await storageSnapshot(page);
  expectPairing(after, pair, relayUrl);
  expectCaches(after, false);
  await expect(continueButton(page)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => caches.has("pi-air-runtime-precache"))).toBe(false);
}

export async function legacyWithoutWorker(context, site) {
  const { oldTab, pair, relayUrl } = await seedOldPage(context, site);
  await oldTab.close();
  site.state.legacy = false;
  const page = await openPage(context, site.origin + SETTINGS);
  await expectDownloads(downloadGroup(page, FIRST_PREVIEW), site, 1, "preview", FIRST_PREVIEW);
  const declined = await clickConfirm(migrateButton(page), true, false);
  assert.match(declined[1], /未启用离线服务.*关闭其他 Pi Air 页面/);
  await expect(migrateButton(page)).toBeEnabled();
  await expect(page.getByText("已取消切换。", { exact: true })).toBeVisible();
  await legacyUntouched(page, pair, relayUrl);
  await clickConfirm(migrateButton(page), true, true);
  await expectSelection(page, PREVIEW, FIRST_PREVIEW, 1, false);
  const after = await storageSnapshot(page);
  expectPairing(after, pair, relayUrl);
  expectCaches(after, false);
}