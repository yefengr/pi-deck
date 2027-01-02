import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { expect } from "playwright/test";
import { downloadName, downloadUrl } from "@pi-air/protocol/release";
import { RELEASE_REPO } from "../src/release/repository.ts";
import { AIR_PUSH_SCOPE, AIR_PUSH_SCRIPT } from "../src/release/resource-paths.ts";
import { fixtureZip, sha256 } from "./channel-smoke-site.mjs";

export const SETTINGS = "/app/settings";
export const PREVIEW = "Preview";
export const STABLE_LABEL = "Stable";
export const SWITCH_FAILED = /切换失败|Couldn't switch/;
export const PANEL = page => page.getByTestId("air-release");
export const downloadGroup = (page, version) => page.locator(`[data-release-download-version="${version}"]`);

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

export async function expectDownloads(group, site, host, channel, version) {
  const entry = site.catalog().downloads.find(row => row.host === host && row.channel === channel);
  assert.equal(entry?.version, version, "夹具必须指向预期的承载版本");
  const labels = [`Apple 芯片 · ${downloadName(entry, "arm64")}`, `Intel 芯片 · ${downloadName(entry, "x64")}`];
  const links = group.getByRole("link");
  await expect(links).toHaveText(labels);
  await expect(group).toHaveText(labels.join(""));
  await expect(group.locator("button, .mantine-Button-root")).toHaveCount(0);
  const note = "解压后双击 install.command。升级会重启 Host，可能中断任务、队列和传输，请选好时机。数据升级到格式 2 后，不能再换回格式 1 的 Host。";
  await expect(group.page().getByText(note, { exact: true })).toBeVisible();
  await links.last().press("Shift+Tab");
  await expect(links.first()).toBeFocused();
  await links.first().press("Tab");
  await expect(links.last()).toBeFocused();
  assert.ok(await links.last().evaluate(a => a.matches(":focus-visible") && getComputedStyle(a).outlineStyle !== "none"), "键盘焦点必须可见");
  for (const [index, arch] of ["arm64", "x64"].entries()) {
    const link = links.nth(index);
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", downloadUrl(RELEASE_REPO, entry, arch));
    await expect(link).toHaveAttribute("referrerpolicy", "no-referrer");
    assert.ok(await link.evaluate(a => a.getBoundingClientRect().height >= 44 && a.scrollWidth <= a.clientWidth), "安装包下载链接应保留 44px 点击区域并完整折行");
    await expect(link).not.toHaveAttribute("download");
    const bytes = await clickDownload(link, entry, arch);
    assert.equal(bytes.length, entry[arch].bytes, `下载 ${version} ${arch} 长度错误`);
    assert.equal(sha256(bytes), entry[arch].sha256, `下载 ${version} ${arch} 摘要错误`);
  }
}

async function clickDownload(link, entry, arch) {
  const page = link.page();
  const url = downloadUrl(RELEASE_REPO, entry, arch);
  const name = downloadName(entry, arch);
  const requests = [];
  const fulfill = async route => {
    const request = route.request();
    requests.push({ headers: await request.allHeaders(), method: request.method(), navigation: request.isNavigationRequest() });
    await route.fulfill({ body: fixtureZip(entry.host, entry.channel, arch), headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${name}"`,
    } });
  };
  // 仅当前实际点击的外链可由夹具响应，其余外站请求都由 context 拒绝。
  await page.route(url, fulfill);
  try {
    const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
    assert.equal(download.url(), url);
    assert.equal(download.suggestedFilename(), name);
    assert.equal(requests.length, 1);
    const [{ headers, method, navigation }] = requests;
    assert.equal(method, "GET");
    assert(navigation, "下载必须是普通外链导航");
    assert(!headers.referer && !headers.authorization && !headers.cookie, "外链请求不得携带来源或凭据");
    return await readFile(await download.path());
  } finally { await page.unroute(url, fulfill); }
}

export async function expectPushRoutes(context, site, present) {
  const script = await context.request.get(`${site.origin}/${AIR_PUSH_SCRIPT}`, { maxRedirects: 0 });
  assert.equal(script.status(), present ? 200 : 404);
  const headers = script.headers();
  assert.equal(headers["content-type"], present ? "application/javascript" : "text/plain");
  assert.equal(headers["cache-control"], "no-cache");
  assert.equal(headers["service-worker-allowed"], present ? AIR_PUSH_SCOPE : undefined);
  const body = await script.body();
  if (!present) assert.doesNotMatch(body.toString(), /<html>/i);
  for (const path of [AIR_PUSH_SCOPE.slice(0, -1), AIR_PUSH_SCOPE, `${AIR_PUSH_SCOPE}probe/settings`]) {
    const response = await context.request.get(site.origin + path, { maxRedirects: 0 });
    assert.equal(response.status(), 404, path);
    assert.doesNotMatch(await response.text(), /PI_AIR_RELEASE_SHELL|rc2-marker/, path);
  }
  return sha256(body);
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