// 仓库根目录：node pwa/scripts/update-smoke.mjs <同工作树内的渠道产物目录>
import assert from "node:assert/strict";
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "playwright/test";
import { APP_WORKER_ACTIVATION_MS, APP_WORKER_RESPONSE_MS } from "../src/release/worker-update-protocol.ts";
import { RELEASE_SHELL_MESSAGE } from "../src/release/resource-paths.ts";
import { buildIife } from "./build-push-worker.mjs";
import { startStaticPreview } from "./start-e2e-server.mjs";

const [channel] = process.argv.slice(2);
assert.equal(process.argv.length, 3, "用法：node pwa/scripts/update-smoke.mjs <渠道产物目录>");
const project = await realpath(fileURLToPath(new URL("../../", import.meta.url)));
const holdPath = "/app-update-smoke-hold.html";
const deadline = 20_000;
const settle = APP_WORKER_ACTIVATION_MS + 250;

async function inTree(path) {
  const real = await realpath(path);
  const fromProject = relative(project, real);
  assert(!isAbsolute(fromProject) && fromProject !== ".." && !fromProject.startsWith(`..${sep}`), "仅允许使用本工作树内的产物和临时目录");
  return real;
}

const artifacts = [
  ["standalone", await inTree(join(project, "pwa", "dist"))],
  ["channel", await inTree(join(channel, "shell"))],
];
const tmp = join(project, ".pi", "tmp");
await mkdir(tmp, { recursive: true });
const root = await mkdtemp(join(await inTree(tmp), "update-smoke-"));
const outDir = join(root, "dist");
const swPath = join(outDir, "sw.js");

async function open(context, url) {
  const page = await context.newPage();
  page.on('pageerror', error => console.error('update smoke:', error.message));
  page.on('requestfailed', request => console.error('failed:', request.url(), request.failure()?.errorText));
  page.setDefaultTimeout(deadline);
  page.setDefaultNavigationTimeout(deadline);
  assert.equal((await page.goto(url))?.status(), 200, url);
  await page.waitForFunction(() => !!window.updateSmoke);
  return page;
}

function countNavigations(page) {
  let count = 0;
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) count++; });
  return () => count;
}

async function stage(page, bytes) {
  // 同 URL 的生产 Worker 仅追加惰性注释来触发浏览器字节级更新；真实处理器和预缓存不变。
  await writeFile(swPath, Buffer.concat([bytes, Buffer.from("\n/* update-smoke: next revision */\n")]));
  await page.evaluate(() => window.updateSmoke.stage());
  await expect.poll(() => page.evaluate(() => window.updateSmoke.waitingState()), { timeout: deadline }).toBe("installed");
  const snapshot = await page.evaluate(() => window.updateSmoke.capture());
  assert(snapshot.waiting && !snapshot.active && snapshot.state === "installed", "必须捕获真实且仍在等待的目标");
  return snapshot;
}

async function staysWaiting(page, initial, navigations) {
  assert.deepEqual(await page.evaluate(() => window.updateSmoke.snapshot()), initial);
  assert.equal(await page.evaluate(() => window.updateSmoke.handingOff()), false, "失败后必须释放页内交接");
  assert.equal(navigations(), 0);
}

async function refusalCases(page, context, url, other, initial, navigations) {
  assert.equal(await page.evaluate(() => window.updateSmoke.prepare()), false, "另一个未受控应用页也必须阻挡接管");
  assert.equal(await page.evaluate(() => window.updateSmoke.refresh("waiting")), "retry");
  await staysWaiting(page, initial, navigations);
  await other.close();

  // 即使已经满足单窗，裸消息也不得自行接管；否则不能再对同一 waiting Worker 握手。
  await page.evaluate(() => window.updateSmoke.bareSkip());
  await delay(APP_WORKER_RESPONSE_MS);
  await staysWaiting(page, initial, navigations);
  assert.equal(await page.evaluate(() => window.updateSmoke.refresh("stale")), "retry", "过期提示不得激活当前目标");
  const ticket = await page.evaluate(() => window.updateSmoke.prepare());
  assert(typeof ticket === "string" && ticket.length > 0);
  const newcomer = await open(context, `${url}/settings?after-prepare`);
  try {
    assert.equal(await newcomer.evaluate(() => window.updateSmoke.controlledByActive()), true);
    assert.equal(await page.evaluate(token => window.updateSmoke.activate(token), ticket), false, "激活前须再次核窗");
    await staysWaiting(page, initial, navigations);
  } finally { await newcomer.close(); }
}

async function success(page, controlled, navigations) {
  await Promise.all([
    page.waitForEvent("framenavigated", { predicate: frame => frame === page.mainFrame() }),
    page.evaluate(() => { void window.updateSmoke.refresh("waiting"); }),
  ]);
  await page.waitForFunction(() => !!window.updateSmoke);
  assert.deepEqual(await page.evaluate(() => window.updateSmoke.lastHandoff()), {
    waiting: false, active: true, state: "activated",
    controller: controlled ? "target" : "none", controllerChanges: controlled ? 1 : 0,
  }, "刷新前须辨认真正的目标；未受控页不应被 claim 或等待 controllerchange");
  assert.equal(await page.evaluate(() => performance.getEntriesByType("navigation")[0]?.type), "reload");
  assert.equal(await page.evaluate(() => window.updateSmoke.controlledByActive()), true);
  assert.equal(await page.evaluate(() => window.updateSmoke.media()), true, "刷新后须重验新 controller 的版本化媒体能力");
  await delay(settle);
  assert.equal(navigations(), 1, "一次明确更新只刷新一次");
}

async function late(page, navigations) {
  await page.evaluate(() => window.updateSmoke.delayNextPrepareReply());
  assert.equal(await page.evaluate(() => window.updateSmoke.refresh("waiting")), "retry", "无回应应超时而非强刷");
  assert.equal(await page.evaluate(() => window.updateSmoke.handingOff()), false);
  assert.equal(navigations(), 0);
  await page.waitForFunction(() => window.updateSmoke.hasPrepareReply());
  await page.evaluate(async () => {
    const ticket = window.updateSmoke.releasePrepareReply();
    // 过期激活请求不会生效。随后以仍有效的真实票据接管，制造尝试结束后的真实浏览器事件。
    if (typeof ticket !== "string" || await window.updateSmoke.activate(ticket, true) !== false ||
        await window.updateSmoke.activate(ticket) !== true) throw new Error("无法建立迟到的真实 SW 接管");
  });
  await page.waitForFunction(() => {
    const state = window.updateSmoke.snapshot();
    return state.active && state.state === "activated" && state.controller === "target" && state.controllerChanges === 1;
  });
  await delay(settle);
  assert.equal(navigations(), 0, "迟到回执和真实 controllerchange 均不得补刷");
  assert.equal(await page.evaluate(() => window.updateSmoke.media()), true);
}

async function scenario(browser, origin, bytes, mode) {
  const controlled = mode !== "uncontrolled";
  const url = `${origin}/app`;
  await writeFile(swPath, bytes);
  const context = await browser.newContext({ serviceWorkers: "allow" });
  const offOrigin = [];
  try {
    await context.route("**/*", route => {
      const href = route.request().url();
      if (new URL(href).origin === origin) return route.continue();
      offOrigin.push(href);
      return route.abort();
    });
    const page = await open(context, url);
    const other = mode === "controlled" ? await open(context, `${url}/settings?uncontrolled`) : null;
    await page.evaluate(() => window.updateSmoke.install());
    await expect.poll(() => page.evaluate(() => window.updateSmoke.activeState()), { timeout: deadline }).toBe("activated");
    assert.equal(await page.evaluate(() => !!navigator.serviceWorker.controller), false, "首次安装不应抢占没有安全证明的应用页");
    assert.equal(await page.evaluate(() => window.updateSmoke.media()), false);
    if (controlled) {
      await page.reload();
      await page.waitForFunction(() => !!window.updateSmoke);
      assert.equal(await page.evaluate(() => window.updateSmoke.controlledByActive()), true);
      assert.equal(await page.evaluate(() => window.updateSmoke.media()), true);
    } else {
      // 保持旧 active 不被浏览器自动回收。这个同源测试文档在注册前缀内、但不是应用页。
      const holder = await open(context, origin + holdPath);
      assert.equal(await holder.evaluate(() => window.updateSmoke.controlledByActive()), true);
      assert.equal(await holder.evaluate(() => window.updateSmoke.media()), false, "非应用页无权查询能力");
    }
    const navigations = countNavigations(page);
    await page.evaluate(() => window.updateSmoke.setBusy(true));
    assert.equal(await page.evaluate(() => window.updateSmoke.refresh()), "blocked", "普通手动刷新也不得中断 busy");
    const initial = await stage(page, bytes);
    assert.equal(initial.controller, controlled ? "other" : "none");
    assert.equal(await page.evaluate(() => window.updateSmoke.refresh("waiting")), "blocked");
    await staysWaiting(page, initial, navigations);
    await page.evaluate(() => window.updateSmoke.setBusy(false));
    if (other) {
      assert.equal(await other.evaluate(() => !!navigator.serviceWorker.controller), false);
      await refusalCases(page, context, url, other, initial, navigations);
    }
    if (mode === "late") await late(page, navigations);
    else await success(page, controlled, navigations);
    assert.deepEqual(offOrigin, [], "禁止浏览器请求非测试 origin");
  } finally { await context.close(); }
}

async function run(browser, kind, folder, html) {
  await cp(folder, outDir, { recursive: true, filter: async source => {
    assert(!(await lstat(source)).isSymbolicLink(), `产物内不允许符号链接：${source}`);
    return true;
  } });
  await writeFile(join(outDir, "index.html"), html);
  await writeFile(join(outDir, holdPath.slice(1)), html);
  const bytes = await readFile(swPath);
  const preview = await startStaticPreview({ root, host: "127.0.0.1", port: 0 });
  const origin = `http://127.0.0.1:${preview.httpServer.address().port}`;
  try {
    for (const mode of ["controlled", "uncontrolled", "late"]) {
      await scenario(browser, origin, bytes, mode);
      console.log(`${kind} / ${mode}: 通过（Chromium ${browser.version()}）`);
    }
  } finally { await preview.close(); }
  await rm(outDir, { recursive: true, force: true });
}

try {
  // 不运行真实产品/Relay；仅加载引用产品更新模块的隔离页面和原样生产 SW。
  const html = `<!doctype html><!-- ${RELEASE_SHELL_MESSAGE} -->
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; connect-src 'self'; worker-src 'self'; base-uri 'none'">
<title>Pi Air update smoke</title><script defer src="/update-smoke-page.js"></script>`;
  // 此页引用含 React Context 的产品入口，库模式不会自行内联环境分支。
  const sample = await buildIife(fileURLToPath(new URL("./update-smoke-page.ts", import.meta.url)), { 'process.env.NODE_ENV': '"production"' });
  const browser = await chromium.launch({ args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  try {
    for (const [kind, folder] of artifacts) {
      await mkdir(outDir);
      await writeFile(join(outDir, "update-smoke-page.js"), sample);
      await run(browser, kind, folder, html);
    }
  } finally { await browser.close(); }
} finally { await rm(root, { recursive: true, force: true }); }
