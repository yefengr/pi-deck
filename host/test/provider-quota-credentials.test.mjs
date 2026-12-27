import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { watch } from 'node:fs';
import { access, copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { AUTH_HOST, BLOCK_LOG, USAGE_HOST, certificate, guardedNode, listenLocal, proxyServer, targetServer, tempHome } from './quota-network-fixture.mjs';

const CODEX_ID = '733996d1-1594-49ec-acf7-2cf8fcd6d155';
const API_ID = '75cabdf8-590c-4d4a-9a89-daf4c10e66b8';
const ACCOUNT_ID = 'fake-codex-account';
const REFRESH = 'fake-old-refresh';
const NEW_REFRESH = 'fake-rotated-refresh';
const RAW_ERROR = 'fake upstream detail with a secret';
const SLOT = `pm-${CODEX_ID}`;
const TARGET = `${AUTH_HOST}:443`;
const TIMEOUT = 20_000;
const guard = fileURLToPath(new URL('./quota-network-fixture.mjs', import.meta.url));

async function runAuditedNode(profile, ca, audit, block, env) {
  const source = `import assert from 'node:assert/strict';\nawait (${block.toString()})(${JSON.stringify(profile.data)});`;
  const result = await promisify(execFile)(process.execPath, ['--import', guard, '--import', audit, '-e', source], {
    cwd: new URL('./', import.meta.url), timeout: 15_000,
    env: { PATH: process.env.PATH, HOME: profile.home, NODE_EXTRA_CA_CERTS: ca, W15_QUOTA_TEST_GUARD: '1', ...env },
  });
  assert.equal(result.stderr, '');
}

function jwt(marker) {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: ACCOUNT_ID }, marker })).toString('base64url')}.fake`;
}

const expired = { type: 'oauth', access: jwt('expired'), refresh: REFRESH, accountId: ACCOUNT_ID, expires: 1 };
const newToken = jwt('rotated');

async function profile(t) {
  const home = await tempHome(t);
  const dir = join(home, 'profile', 'agent');
  await mkdir(dir, { recursive: true });
  const config = { version: 4, providers: [{ id: API_ID, name: 'Fixture API', provider: 'deepseek', baseUrl: 'https://api.deepseek.com', quotaTemplate: 'deepseek' }],
    codexAccounts: [{ id: CODEX_ID, name: 'Fixture Codex' }] };
  const configPath = join(dir, 'provider-manager.json');
  const authPath = join(dir, 'auth.json');
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  await writeFile(authPath, JSON.stringify({ [SLOT]: expired, [`pm-${API_ID}`]: { type: 'api_key', key: 'fake-api-key' } }), { mode: 0o600 });
  return { home, dir, config, configPath, authPath, data: { agentDir: dir, id: CODEX_ID, apiId: API_ID, slot: SLOT, newToken, accountId: ACCOUNT_ID } };
}

async function configure(dir, proxy) {
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ httpProxy: proxy }), { mode: 0o600 });
}

async function oauthTarget(t, tls, respond) {
  const bodies = [];
  const server = await targetServer(t, tls, (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      bodies.push(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString())));
      void respond(res, bodies.length);
    });
  });
  return { ...server, bodies };
}

function success(res) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ access_token: newToken, refresh_token: NEW_REFRESH, expires_in: 3600 }));
}

function assertRefresh(target) {
  assert.deepEqual(target.requests[0], { sni: AUTH_HOST, url: '/oauth/token', host: AUTH_HOST,
    authorization: undefined, proxyAuthorization: undefined, method: 'POST' });
  assert.equal(target.bodies[0].grant_type, 'refresh_token');
  assert.equal(target.bodies[0].refresh_token, REFRESH);
  assert.ok(target.bodies[0].client_id);
}

async function stored(path) { return JSON.parse(await readFile(path, 'utf8'))[SLOT]; }

async function clean(profile) {
  await assert.rejects(access(join(profile.home, BLOCK_LOG)), { code: 'ENOENT' });
  await assert.rejects(access(`${profile.authPath}.lock`), { code: 'ENOENT' });
}

test('真实 Pi SDK 经所选全局代理刷新同一 Codex 槽位并写回；不改 Host 的 env/fetch/agent', { timeout: TIMEOUT }, async (t) => {
  const p = await profile(t);
  const { ca, tls } = await certificate(p.home);
  const target = await oauthTarget(t, tls, success);
  const proxy = await proxyServer(t, { allowed: [TARGET], targetPort: target.port });
  const other = await proxyServer(t, { allowed: [], reject: 407 });
  await configure(p.dir, proxy.url);
  const audit = join(p.home, 'audit-thread.mjs');
  const auditLog = join(p.home, 'thread-environment');
  await writeFile(audit, `import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { isMainThread, workerData } from 'node:worker_threads';
if (!isMainThread) {
  assert.equal(workerData.kind, 'provider-quota-auth');
  assert.equal(process.env.PI_CODING_AGENT_DIR, workerData.agentDir);
  for (const key of ['PI_PACKAGE_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'PI_DECK_HOME', 'NODE_OPTIONS', 'NODE_PATH']) {
    assert.equal(process.env[key], undefined, key);
  }
  appendFileSync(${JSON.stringify(auditLog)}, 'profile verified\\n');
}
`);
  // 命令行预加载由 Worker 继承；在 SDK 求值前记录线程收到的环境。
  await runAuditedNode(p, ca, audit, async ({ agentDir, id, apiId, newToken, accountId }) => {
    const http = await import('node:http');
    const https = await import('node:https');
    const { join } = await import('node:path');
    const fetch = globalThis.fetch;
    const agents = [http.default.globalAgent, https.default.globalAgent];
    const { readProviders } = await import('@yefengr/pi-provider-manager/managed');
    const { loadManagedQuotaCredentials } = await import('../dist/daemon/provider-quota-credentials.js');
    const { revision } = await readProviders(agentDir);
    const oldDir = join(process.env.HOME, '.pi', 'agent');
    Object.assign(process.env, { PI_CODING_AGENT_DIR: oldDir, PI_PACKAGE_DIR: oldDir,
      PI_CODING_AGENT_SESSION_DIR: join(oldDir, 'sessions'), PI_DECK_HOME: join(process.env.HOME, '.pi-deck'),
      NODE_OPTIONS: '--use-env-proxy', NODE_PATH: oldDir });
    const env = { ...process.env };
    assert.deepEqual(await loadManagedQuotaCredentials(agentDir, apiId, 'deepseek', revision, AbortSignal.timeout(3500)), { token: 'fake-api-key' });
    assert.deepEqual(await loadManagedQuotaCredentials(agentDir, id, 'codex', revision, AbortSignal.timeout(5000)), { token: newToken, accountId });
    assert.deepEqual(await loadManagedQuotaCredentials(agentDir, id, 'codex', revision, AbortSignal.timeout(5000)), { token: newToken, accountId });
    assert.deepEqual({ ...process.env }, env);
    assert.equal(globalThis.fetch, fetch);
    assert.equal(http.default.globalAgent, agents[0]);
    assert.equal(https.default.globalAgent, agents[1]);
  }, { HTTPS_PROXY: other.url, https_proxy: other.url, NO_PROXY: '*', no_proxy: '*', NODE_USE_ENV_PROXY: '1' });
  assert.equal(await readFile(auditLog, 'utf8'), 'profile verified\n'.repeat(2));
  assertRefresh(target);
  assert.equal(target.requests.length, 1);
  assert.deepEqual(proxy.requests.map(({ target }) => target), [TARGET]);
  assert.deepEqual(other.requests, []);
  const auth = await stored(p.authPath);
  assert.deepEqual({ ...auth, expires: 1 }, { ...expired, access: newToken, refresh: NEW_REFRESH });
  assert.ok(auth.expires > Date.now());
  await clean(p);
});

test('真实 Pi SDK 正在轮换时取消，先写回新令牌并释放锁，再拒绝已取消的调用', { timeout: TIMEOUT }, async (t) => {
  const p = await profile(t);
  const { ca, tls } = await certificate(p.home);
  const abortFile = 'cancel';
  const received = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const watcher = watch(p.home, (_, name) => { if (name === 'abort-sent') aborted.resolve(); });
  t.after(() => watcher.close());
  const target = await oauthTarget(t, tls, (res) => received.resolve(res));
  const proxy = await proxyServer(t, { allowed: [TARGET], targetPort: target.port });
  await configure(p.dir, proxy.url);
  const child = guardedNode(p.home, ca, async ({ agentDir, id, slot, abortFile, newToken }) => {
    const { watch } = await import('node:fs');
    const { access, readFile, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { readProviders } = await import('@yefengr/pi-provider-manager/managed');
    const { loadManagedQuotaCredentials } = await import('../dist/daemon/provider-quota-credentials.js');
    const controller = new AbortController();
    const watcher = watch(process.env.HOME, (_, name) => {
      if (name !== abortFile || controller.signal.aborted) return;
      controller.abort();
      void writeFile(join(process.env.HOME, 'abort-sent'), 'abort sent');
    });
    try {
      const { revision } = await readProviders(agentDir);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      await assert.rejects(loadManagedQuotaCredentials(agentDir, id, 'codex', revision, signal), { reason: 'query_failed', phase: 'auth' });
      assert.equal(controller.signal.aborted, true);
      await assert.rejects(access(join(agentDir, 'auth.json.lock')), { code: 'ENOENT' });
      assert.equal(JSON.parse(await readFile(join(agentDir, 'auth.json'), 'utf8'))[slot].access, newToken);
    } finally { watcher.close(); }
  }, { ...p.data, abortFile });
  const res = await Promise.race([received.promise, child]);
  await access(`${p.authPath}.lock`);
  await writeFile(join(p.home, abortFile), 'cancel');
  await Promise.race([aborted.promise, child]);
  // 等取消跨线程送达。即使调用取消，原生 SDK 仍需等已发出的轮换得到响应。
  await Promise.race([delay(100), child.then(() => assert.fail('取消不应提前结束轮换'))]);
  assert.deepEqual(await stored(p.authPath), expired);
  success(res);
  await child;
  assertRefresh(target);
  assert.equal((await stored(p.authPath)).refresh, NEW_REFRESH);
  await clean(p);
});

test('真实续期完成后再次核对 revision；期间修改配置时只写入令牌，不返回旧配置的凭据', { timeout: TIMEOUT }, async (t) => {
  const p = await profile(t);
  const { ca, tls } = await certificate(p.home);
  const target = await oauthTarget(t, tls, async (res) => {
    p.config.codexAccounts[0].name = 'Changed fixture';
    await writeFile(p.configPath, JSON.stringify(p.config));
    success(res);
  });
  const proxy = await proxyServer(t, { allowed: [TARGET], targetPort: target.port });
  await configure(p.dir, proxy.url);
  await guardedNode(p.home, ca, async ({ agentDir, id, newToken, accountId }) => {
    const { readProviders } = await import('@yefengr/pi-provider-manager/managed');
    const { loadManagedQuotaCredentials } = await import('../dist/daemon/provider-quota-credentials.js');
    const { revision } = await readProviders(agentDir);
    await assert.rejects(loadManagedQuotaCredentials(agentDir, id, 'codex', revision, AbortSignal.timeout(5000)), { reason: 'query_failed', phase: 'auth' });
    const current = await readProviders(agentDir);
    assert.notEqual(current.revision, revision);
    assert.deepEqual(await loadManagedQuotaCredentials(agentDir, id, 'codex', current.revision, AbortSignal.timeout(5000)), { token: newToken, accountId });
  }, p.data);
  assertRefresh(target);
  assert.equal(target.requests.length, 1);
  assert.equal((await stored(p.authPath)).access, newToken);
  await clean(p);
});

test('真实 SDK 续期区分上游 401/403/429/5xx 和代理 407；不泄露响应或直连回退', { timeout: TIMEOUT }, async (t) => {
  const p = await profile(t);
  const { ca, tls } = await certificate(p.home);
  const statuses = [401, 403, 429, 503];
  const target = await oauthTarget(t, tls, (res, count) => res.writeHead(statuses[count - 1]).end(RAW_ERROR));
  const proxy = await proxyServer(t, { allowed: [TARGET], targetPort: target.port });
  const denied = await proxyServer(t, { allowed: [TARGET], reject: 407 });
  await configure(p.dir, proxy.url);
  await guardedNode(p.home, ca, async ({ agentDir, id, deniedUrl, statuses, raw }) => {
    const { writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { readProviders } = await import('@yefengr/pi-provider-manager/managed');
    const { loadManagedQuotaCredentials } = await import('../dist/daemon/provider-quota-credentials.js');
    const { revision } = await readProviders(agentDir);
    const load = () => loadManagedQuotaCredentials(agentDir, id, 'codex', revision, AbortSignal.timeout(3500));
    for (const [i, reason] of ['reauthorize', 'forbidden', 'rate_limited', 'unavailable'].entries()) {
      await assert.rejects(load(), (error) => {
        assert.equal(error.message, '额度查询失败');
        assert.equal(error.reason, reason);
        assert.equal(error.phase, 'auth');
        assert.equal(error.status, statuses[i]);
        assert.equal(error.viaProxy, true);
        assert.equal(error.cause, undefined);
        assert.ok(!JSON.stringify(error).includes(raw));
        return true;
      });
    }
    const settings = join(agentDir, 'settings.json');
    await writeFile(settings, JSON.stringify({ httpProxy: deniedUrl }));
    await assert.rejects(load(), { reason: 'connection_failed', viaProxy: true });
    await writeFile(settings, '{');
    await assert.rejects(load(), { reason: 'connection_failed', phase: 'proxy' });
  }, { ...p.data, deniedUrl: denied.url, statuses, raw: RAW_ERROR });
  assert.deepEqual(proxy.requests.map(({ target }) => target), statuses.map(() => TARGET));
  assert.deepEqual(denied.requests.map(({ target }) => target), [TARGET]);
  assertRefresh(target);
  assert.deepEqual(await stored(p.authPath), expired);
  await clean(p);
});

test('未配置代理的续期线程不继承 Host 的代理；固定目标的直连尝试被回环 guard 拦截', { timeout: TIMEOUT }, async (t) => {
  const p = await profile(t);
  const proxy = await proxyServer(t, { allowed: [TARGET], reject: 407 });
  await guardedNode(p.home, undefined, async ({ agentDir, id }) => {
    const { readProviders } = await import('@yefengr/pi-provider-manager/managed');
    const { loadManagedQuotaCredentials } = await import('../dist/daemon/provider-quota-credentials.js');
    const { revision } = await readProviders(agentDir);
    await assert.rejects(loadManagedQuotaCredentials(agentDir, id, 'codex', revision, AbortSignal.timeout(3500)), { reason: 'connection_failed', viaProxy: false });
  }, p.data, { HTTPS_PROXY: proxy.url, https_proxy: proxy.url, ALL_PROXY: proxy.url, NODE_USE_ENV_PROXY: '1' });
  assert.deepEqual(proxy.requests, []);
  assert.match(await readFile(join(p.home, BLOCK_LOG), 'utf8'), /^auth\.openai\.com\n$/);
  assert.deepEqual(await stored(p.authPath), expired);
  await assert.rejects(access(`${p.authPath}.lock`), { code: 'ENOENT' });
});

// 只在本地打包产物明确可用时运行：W15_TEST_PACKED=1 node --test host/test/provider-quota-credentials.test.mjs。
if (process.env.W15_TEST_PACKED === '1') test('packed CLI 从归档布局启动凭据线程，经回环代理完成 OAuth 刷新和额度请求', { timeout: TIMEOUT }, async (t) => {
  const p = await profile(t);
  const { ca, tls } = await certificate(p.home);
  const installed = join(p.home, 'installed');
  const cli = join(installed, 'dist', 'packed', 'cli', 'main.js');
  const worker = join(installed, 'dist', 'packed', 'worker', 'main.js');
  await writeFile(p.configPath, JSON.stringify({ ...p.config, groups: [{ id: '3268566b-e7f5-4465-82a0-b72e08db2747',
    name: 'Fixture group', routes: [], imageAccountId: CODEX_ID }] }));
  for (const [entry, dest] of [['cli', cli], ['worker', worker]]) {
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(new URL(`../dist/packed/${entry}/main.js`, import.meta.url), dest);
  }
  await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), join(installed, 'node_modules'), 'dir');
  await writeFile(join(installed, 'package.json'), '{"type":"module"}');
  const auth = await oauthTarget(t, tls, success);
  const completed = join(p.home, 'usage-completed');
  let accountHeader;
  const usage = await targetServer(t, tls, (req, res) => {
    accountHeader = req.headers['chatgpt-account-id'];
    res.once('finish', () => { void writeFile(completed, 'responded'); });
    res.end(JSON.stringify({ account_id: ACCOUNT_ID, rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 10 } } }));
  });
  const usageEndpoint = `${USAGE_HOST}:443`;
  const proxy = await proxyServer(t, { allowed: [TARGET, usageEndpoint],
    route: (target) => target === TARGET ? auth.port : usage.port });
  await configure(p.dir, proxy.url);
  const relayPort = await listenLocal(t, createServer((_, res) => res.writeHead(503).end()));
  await guardedNode(p.home, ca, async ({ agentDir, cli, completed, relayPort, guard }) => {
    const { execFile, spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const { access } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { setTimeout: delay } = await import('node:timers/promises');
    const { promisify } = await import('node:util');
    const args = ['--import', guard, cli, '--agent-dir', agentDir, '--data-dir', join(process.env.HOME, 'air')];
    await promisify(execFile)(process.execPath, [...args, 'init']);
    const host = spawn(process.execPath, [...args, 'run', '--relay', `ws://127.0.0.1:${relayPort}`], { stdio: ['ignore', 'ignore', 'pipe'] });
    const closed = once(host, 'close');
    let stderr = '';
    host.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    try {
      const deadline = Date.now() + 8000;
      for (;;) {
        if (await access(completed).then(() => true, () => false)) break;
        assert.ok(host.exitCode === null && Date.now() < deadline, stderr);
        await delay(25);
      }
    } finally {
      host.kill('SIGTERM');
      const [code, signal] = await closed;
      assert.deepEqual([code, signal], [0, null], stderr);
    }
  }, { ...p.data, cli, completed, relayPort, guard });
  assertRefresh(auth);
  assert.deepEqual(proxy.requests.map(({ target }) => target), [TARGET, usageEndpoint]);
  assert.deepEqual(usage.requests, [{ sni: USAGE_HOST, url: '/backend-api/wham/usage', host: USAGE_HOST,
    authorization: `Bearer ${newToken}`, proxyAuthorization: undefined, method: 'GET' }]);
  assert.equal(accountHeader, ACCOUNT_ID);
  assert.equal((await stored(p.authPath)).refresh, NEW_REFRESH);
  await clean(p);
});
