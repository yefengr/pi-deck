import { constants } from 'node:fs';
import { access, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const requirePwa = createRequire(new URL('../../pwa/package.json', import.meta.url));
const UI_TIMEOUT = 20_000;
const PHONE_TIMEOUT = 5 * 60_000;
const CODE_TTL = 180;
const FIXTURE_HOSTNAME = 'deck-staging-browser';
const MAC_PROMPT = 'Pi Deck staging browser test';
const PHONE_PROMPT = 'test';
const reply = (round) => `Pi Deck 预发验证回复 ${round}`;

class StagingFailure extends Error {}

function requireCheck(condition, message) {
  if (!condition) throw new StagingFailure(message);
}

function stageUrl(value, protocol, paths, label) {
  // 只接受明确的端点，不把凭据、查询参数、反斜杠或多余路径折叠进受信任地址。
  const syntax = /^(https|wss):\/\/(?:[a-z\d.-]+|\[[a-f\d:.]+\])(?::\d+)?(\/[^\s?#\\]*)?$/i.exec(value);
  const parsed = syntax?.[0] === value && URL.parse(value);
  requireCheck(parsed && parsed.protocol === protocol && parsed.port !== '0' && paths.includes(syntax[2] ?? '/'),
    `${label} 地址无效。`);
  return parsed;
}

export function parseStagingArgs(args) {
  requireCheck(args.length === 3 && isAbsolute(args[2]),
    '用法：node scripts/lib/release-staging.mjs <httpsPwaUrl> <wssRelayUrl> <absolutePackedCliPath>');
  const pwa = stageUrl(args[0], 'https:', ['/', '/app', '/app/'], 'PWA HTTPS');
  const relay = stageUrl(args[1], 'wss:', ['/'], 'Relay WSS');
  return { pwaOrigin: pwa.origin, appUrl: `${pwa.origin}/app`, relayOrigin: relay.origin, bin: args[2] };
}

async function poll(check, signal) {
  const deadline = Date.now() + UI_TIMEOUT;
  do {
    signal?.throwIfAborted();
    const result = await check();
    if (result) return result;
    await delay(100, undefined, { signal });
  } while (Date.now() < deadline);
}

async function zeroWorker(world, ownerCount) {
  const owners = await world.cli('owners');
  const slots = await world.cli('ps');
  const status = await world.cli('status');
  requireCheck(owners.length === ownerCount && owners.every(({ short_id }) => short_id) && slots.length === 0 &&
    status.active_workers === 0 && world.inputs.length === 0, '配对前后未保持预期的授权数和零 Worker、零请求。');
  return owners[0]?.short_id;
}

function matchesPrompt(input, expected) {
  if (!input?.outputClosed) return false;
  const content = JSON.parse(input.text);
  return content === expected || (Array.isArray(content) && content.length === 1 &&
    content[0]?.type === 'text' && content[0].text === expected);
}

async function completedRounds(world, prompts, macOwner, previousSession) {
  const owners = await world.cli('owners');
  const ids = new Set(owners.map(({ short_id }) => short_id));
  requireCheck(macOwner && owners.length === prompts.length && owners.every(({ short_id }) => short_id) &&
    ids.size === prompts.length && ids.has(macOwner),
    '未核实所有预期的独立设备授权。');
  const slots = await world.cli('ps');
  requireCheck(world.inputs.length === prompts.length && prompts.every((text, index) => matchesPrompt(world.inputs[index], text)),
    '回环模型请求数、内容或响应结束状态不符。');
  const idsBySlot = new Set(slots.map(({ session_id }) => session_id));
  requireCheck(slots.length === prompts.length && idsBySlot.size === prompts.length &&
    (!previousSession || idsBySlot.has(previousSession)), '未核实各轮回复来自独立的新会话。');
  const current = slots.find(({ session_id }) => session_id !== previousSession);
  requireCheck(current?.state === 'ready' && current.session_id && current.runtime_instance_id, '未核实新会话已完成回复。');
  return current.session_id;
}

export async function restrictBrowser(context, { pwaOrigin, relayOrigin }) {
  let blocked = false;
  await context.route('**/*', async (route) => {
    if (new URL(route.request().url()).origin !== pwaOrigin) {
      blocked = true;
      await route.abort('blockedbyclient');
      return;
    }
    // Playwright 普通路由只拦截重定向链的第一跳；禁止自动跟随，以免请求其他来源。
    let response;
    try {
      response = await route.fetch({ maxRedirects: 0, timeout: UI_TIMEOUT });
      if (response.status() >= 300 && response.status() < 400 && response.status() !== 304) {
        blocked = true;
        await route.abort('blockedbyclient');
        return;
      }
      await route.fulfill({ response });
    } catch {
      blocked = true;
      await route.abort('failed').catch(() => {});
    } finally { await response?.dispose(); }
  });
  await context.routeWebSocket((url) => url.origin !== relayOrigin || url.pathname !== '/' || url.search !== '', async (socket) => {
    blocked = true;
    await socket.close();
  });
  return () => requireCheck(!blocked, '浏览器请求偏离预发端点，或预发资源加载失败。');
}

async function browserRoundTrip(world, config, project, signal) {
  const { chromium, expect } = requirePwa('playwright/test');
  const browser = await chromium.launch({ headless: true, env: world.world, timeout: UI_TIMEOUT });
  const cancel = () => { void browser.close().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    const checkNetwork = await restrictBrowser(context, config);
    await context.addInitScript(() => window.localStorage.setItem('pi-deck-language', 'zh'));
    const page = await context.newPage();
    page.setDefaultTimeout(UI_TIMEOUT);
    const check = expect.configure({ timeout: UI_TIMEOUT });
    await page.goto(config.appUrl);
    const meta = page.locator('meta[name="pi-deck-default-relay-url"]');
    await check(meta).toHaveCount(1);
    const relay = stageUrl(await meta.getAttribute('content'), 'wss:', ['/'], 'PWA 默认 Relay');
    requireCheck(relay.origin === config.relayOrigin, 'PWA 默认 Relay 与指定的预发 Relay 不一致。');
    await page.getByRole('button', { name: '开始配对', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const { code } = await world.cli('pair', '--ttl', String(CODE_TTL));
    await dialog.getByPlaceholder('K7MP4Q2D').fill(code);
    await check(dialog).not.toBeVisible();
    await check(page.getByTestId('chat-target-project')).toContainText(project.name);
    const owner = await zeroWorker(world, 1);
    const input = page.getByTestId('chat-first-input');
    await check(input).toBeEditable();
    await input.fill(MAC_PROMPT);
    const send = page.getByTestId('chat-first-send');
    await check(send).toBeEnabled();
    await send.click();
    await check(page.locator('.pwa-message-list').getByText(reply(1), { exact: true })).toBeVisible();
    await check(page.locator('[data-testid="chat-session-row"][data-liveness="online"]')).toHaveCount(1);
    await check(page.getByPlaceholder('向 Pi 发送消息…', { exact: true })).toBeEnabled();
    requireCheck(await poll(async () => (await world.cli('ps'))[0]?.state === 'ready', signal), '桌面会话未完成。');
    checkNetwork();
    return owner;
  } finally {
    signal?.removeEventListener('abort', cancel);
    await browser.close();
  }
}

function waitForApproval(input, signal, timeout, announce) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const lines = createInterface({ input, terminal: false });
    const started = performance.now();
    const timer = setTimeout(() => finish('timeout'), timeout);
    const cancel = () => finish('cancelled');
    const finish = (result, error) => {
      const elapsed = Math.round(performance.now() - started);
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      lines.removeListener('close', cancel);
      lines.close();
      if (error) reject(error);
      else resolve({ result, elapsed });
    };
    lines.once('line', (line) => finish(line.trim() === 'PASS' ? 'approved' : 'cancelled'));
    lines.once('close', cancel);
    lines.once('error', (error) => finish('cancelled', error));
    signal?.addEventListener('abort', cancel, { once: true });
    try { announce(); } catch (error) { finish('cancelled', error); }
  });
}

async function cleanupIsolation(world, cleanup) {
  let failed = false;
  if (world) {
    try {
      for (const { short_id } of await world.cli('owners')) {
        try { await world.cli('revoke', short_id); } catch { failed = true; }
      }
      if ((await world.cli('owners')).length !== 0) failed = true;
    } catch { failed = true; }
  }
  for (const close of cleanup.reverse()) {
    try { await close(); } catch { failed = true; }
  }
  return !failed;
}

async function createDefaultFixture(hooks, options) {
  const { fixture } = await import('../../host/test/fixture.mjs');
  return fixture(hooks, options);
}

export async function runStaging(args, {
  input = process.stdin, output = process.stdout, agentSession = process.env.PI_SESSION_ID,
  signal, phoneTimeout = PHONE_TIMEOUT, timingPath, createFixture = createDefaultFixture, verifyBrowser = browserRoundTrip,
} = {}) {
  const config = parseStagingArgs(args);
  requireCheck(input.isTTY && output.isTTY && !agentSession, '请在独立交互终端运行预发验收。');
  requireCheck(timingPath === undefined || isAbsolute(timingPath), 'PI_DECK_RELEASE_TIMING 必须是绝对路径。');
  const cleanup = [];
  let world;
  let failed;
  let phoneElapsed;
  let step = '启动隔离 Host';
  try {
    signal?.throwIfAborted();
    requireCheck((await stat(config.bin)).isFile(), '正式 Host CLI 必须是可执行文件。');
    await access(config.bin, constants.X_OK);
    world = await createFixture({ after: (close) => cleanup.push(close) }, {
      relay: false, bin: config.bin, hostname: FIXTURE_HOSTNAME, modelReply: () => reply(world.inputs.length),
    });
    // fixture 对正式 bin 走独立启动路径，需要在隔离环境显式加载主机名替身。
    world.world.NODE_OPTIONS = `--import=${join(world.scratch, 'hostname.mjs')}`;
    const project = await world.cli('project', 'add', world.project);
    await world.host(config.relayOrigin);
    requireCheck(await poll(async () => (await world.cli('status')).relay_online, signal), '隔离 Host 未连接预发 Relay。');
    await zeroWorker(world, 0);

    step = '桌面隔离配对和会话';
    const macOwner = await verifyBrowser(world, config, project, signal);
    const macSession = await completedRounds(world, [MAC_PROMPT], macOwner);
    signal?.throwIfAborted();

    step = 'iPhone 人工验收';
    const { code } = await world.cli('pair', '--ttl', String(CODE_TTL));
    const { result: approval, elapsed } = await waitForApproval(input, signal, phoneTimeout, () => {
      output.write(`桌面配对、零 Worker 和回环回复已通过。\n请在 iPhone 的 Safari 无痕窗口打开 ${config.appUrl}，用配对码 ${code}（${CODE_TTL} 秒有效）配对。\n` +
        `新建会话发送 ${PHONE_PROMPT}，看到完整的「${reply(2)}」后回到本终端输入 PASS；其他输入或关闭终端均取消。\n`);
    });
    requireCheck(approval === 'approved', approval === 'timeout' ? 'iPhone 人工确认超时。' : 'iPhone 人工确认已取消。');
    await completedRounds(world, [MAC_PROMPT, PHONE_PROMPT], macOwner, macSession);
    phoneElapsed = elapsed;
  } catch (error) {
    // 不输出 Playwright/CLI 原始异常：调用记录可能含有配对码、URL 或路径。
    failed = error instanceof StagingFailure ? error.message : `${step}失败。`;
  }
  const cleaned = await cleanupIsolation(world, cleanup);
  requireCheck(cleaned, `${failed ? `${failed} ` : ''}隔离配对或临时环境清理失败。`);
  requireCheck(!failed, failed);
  requireCheck(!signal?.aborted, '预发浏览器验收已取消。');
  if (timingPath !== undefined) {
    try { await writeFile(timingPath, String(phoneElapsed), { flag: 'wx', mode: 0o600 }); }
    catch { throw new StagingFailure('写入 iPhone 人工等待计时失败。'); }
  }
  output.write('预发浏览器验收通过，隔离授权已撤销，临时环境已清理。\n');
}

if (import.meta.main) {
  const controller = new AbortController();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const cancel = () => controller.abort();
  for (const signal of signals) process.on(signal, cancel);
  try {
    await runStaging(process.argv.slice(2), {
      signal: controller.signal, timingPath: process.env.PI_DECK_RELEASE_TIMING,
    });
  } catch (error) {
    process.stderr.write(`${error instanceof StagingFailure ? error.message : '预发浏览器验收失败。'}\n`);
    process.exitCode = 1;
  } finally {
    for (const signal of signals) process.off(signal, cancel);
  }
}
