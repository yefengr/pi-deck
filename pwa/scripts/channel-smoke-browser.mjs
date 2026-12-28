import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { expect } from "playwright/test";
import { downloadPath } from "@pi-air/protocol/release";
import { sha256 } from "./channel-smoke-site.mjs";

export const SETTINGS = "/app/settings";
export const PREVIEW = "Preview";
export const STABLE_LABEL = "Stable";
export const SWITCH_FAILED = /切换失败|Couldn't switch/;
export const PANEL = page => page.getByTestId("air-release");

export async function openPage(context, url) {
  const page = await context.newPage();
  await page.goto(url, { waitUntil: "commit" });
  return page;
}

export async function expectSelection(page, channel, version, id, offline) {
  await expect(PANEL(page).getByText(`${channel} ${version}`, { exact: true })).toBeVisible({ timeout: 15_000 });
  assert.equal(new URL(page.url()).pathname, SETTINGS, "换版不能导航到构建目录");
  const runtime = await page.evaluate(() => ({
    selection: window.__PI_AIR_RELEASE__?.selection,
    offline: window.__PI_AIR_RELEASE__?.offline,
    entry: document.querySelector('script[type="module"][src]')?.getAttribute("src"),
  }));
  assert.equal(runtime.selection.channel, channel.toLowerCase());
  assert.equal(runtime.selection.version, version);
  assert.equal(runtime.selection.pwa, id);
  assert(runtime.entry?.startsWith(`/versions/${id}/`));
  if (offline !== undefined) assert.equal(runtime.offline, offline);
  return runtime.selection;
}

export function switchButton(page, version) {
  return PANEL(page).locator(`[data-switch-version="${version}"]`);
}

export async function clickConfirm(button, ...decisions) {
  const messages = [];
  const page = button.page();
  const action = async dialog => {
    messages.push(dialog.message());
    if (decisions[messages.length - 1] === true) await dialog.accept();
    else await dialog.dismiss();
  };
  const done = Promise.withResolvers();
  const handle = dialog => {
    void action(dialog).then(() => {
      if (messages.length === decisions.length) done.resolve();
    }, done.reject);
  };
  page.on("dialog", handle);
  const timeout = setTimeout(() => done.reject(new Error(`等待 ${decisions.length} 次确认，只出现 ${messages.length} 次`)), 20_000);
  try {
    await Promise.all([button.click(), done.promise]);
    return messages;
  } finally {
    clearTimeout(timeout);
    page.off("dialog", handle);
  }
}

export async function checkNow(page, message = /检查完成|Check complete/) {
  await PANEL(page).locator("[data-check-release]").click();
  await expect(PANEL(page).getByRole("status")).toHaveText(message);
}

export async function expectDownloads(page, site, id, channel, version) {
  for (const arch of ["arm64", "x64"]) {
    const entry = site.catalog().downloads.find(row => row.host === id && row.channel === channel)[arch];
    const link = PANEL(page).locator(`a[href="${downloadPath(id, channel, arch)}"]`);
    await expect(link).toBeVisible();
    await expect(PANEL(page).getByText(`SHA-256: ${entry.sha256}`, { exact: true })).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
    assert.equal(download.url(), site.origin + downloadPath(id, channel, arch));
    assert.match(download.suggestedFilename(), new RegExp(`${arch}\\.zip$`));
    const bytes = await readFile(await download.path());
    assert.equal(bytes.length, entry.bytes, `下载 ${version} ${arch} 长度错误`);
    assert.equal(sha256(bytes), entry.sha256, `下载 ${version} ${arch} 摘要错误`);
  }
}

export async function expectSingleVersionCache(page, selection) {
  await expect.poll(() => page.evaluate(async () => (await caches.keys()).filter(name => name.startsWith("pi-air-release-build-"))), {
    timeout: 10_000,
  }).toEqual([selection.cacheName]);
}

export async function closeEveryPage(context) {
  for (const page of context.pages()) await page.close();
  assert.equal(context.pages().length, 0);
}

export async function withOffline(context, site, operation) {
  // 浏览器置离线，同时拒绝 Worker 网络穿透，确保断网结果不依赖 CDP 是否覆盖 Worker。
  site.state.networkDown = true;
  await context.setOffline(true);
  try { return await operation(); }
  finally {
    site.state.networkDown = false;
    await context.setOffline(false);
  }
}