import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BLOCK_LOG, IPV4, IPV6, LOOPBACK, QUOTA_HOST, certificate, guardedNode, proxyServer, targetServer, tempHome,
} from './quota-network-fixture.mjs';

const TIMEOUT = 20_000;
const TARGET_PORT = 8443;
const AUTH = 'Bearer fake-quota-token';
const DOMAIN_ENDPOINT = `${QUOTA_HOST}:${TARGET_PORT}`;
const V4_ENDPOINT = `${IPV4}:${TARGET_PORT}`;
const V6_ENDPOINT = `[${IPV6}]:${TARGET_PORT}`;
const ORIGIN = `https://${DOMAIN_ENDPOINT}`;
const HTTP_URL = `http://${QUOTA_HOST}:8080/v1/usage`;
const respond = (_, res) => res.end('{"ok":true}');

async function assertNoBlockedSockets(home) {
  await assert.rejects(readFile(join(home, BLOCK_LOG)), { code: 'ENOENT' });
}

test('HTTP 和 HTTPS 代理按原域名或内网 IP 转发 HTTP(S)，保持目标 Host 与认证分离', { timeout: TIMEOUT }, async (t) => {
  const home = await tempHome(t);
  const { ca, tls } = await certificate(home);
  const secure = await targetServer(t, tls, respond);
  const plain = await targetServer(t, undefined, respond);
  const endpoints = [DOMAIN_ENDPOINT, V4_ENDPOINT, V6_ENDPOINT];
  for (const proxyTls of [undefined, tls]) {
    const proxy = await proxyServer(t, { tls: proxyTls, allowed: [...endpoints, HTTP_URL],
      targetPort: secure.port, httpTargetPort: plain.port });
    await guardedNode(home, ca, async ({ proxy, urls, auth }) => {
      const { createQuotaTransport } = await import('../dist/daemon/provider-quota-http.js');
      const transport = createQuotaTransport({ proxy: new URL(proxy) });
      for (const url of urls) {
        const data = await transport(new URL(url), { Authorization: auth, 'Proxy-Authorization': 'not-for-origin' }, AbortSignal.timeout(2500));
        assert.deepEqual(data, { ok: true });
      }
    }, { proxy: proxy.url.replace('://', '://fixture:fake%21@'), urls: [...endpoints.map((host) => `https://${host}/v1/usage`), HTTP_URL], auth: AUTH },
    { NO_PROXY: '*', no_proxy: '*', NODE_USE_ENV_PROXY: '1' });
    const auth = `Basic ${Buffer.from('fixture:fake!').toString('base64')}`;
    assert.deepEqual(proxy.requests, [
      ...endpoints.map((target) => ({ target, host: target, auth, authorization: undefined })),
      { target: HTTP_URL, host: `${QUOTA_HOST}:8080`, auth, authorization: AUTH },
    ]);
  }
  const atOrigin = (host) => ({ url: '/v1/usage', host, authorization: AUTH, proxyAuthorization: undefined, method: 'GET' });
  assert.deepEqual(secure.requests, [...endpoints, ...endpoints].map((host) => ({
    sni: host === DOMAIN_ENDPOINT ? QUOTA_HOST : false, ...atOrigin(host),
  })));
  assert.deepEqual(plain.requests, Array(2).fill({ sni: undefined, ...atOrigin(`${QUOTA_HOST}:8080`) }));
  // .invalid 目标由代理映射到回环，请求过程不能在本机查它或直接连它。
  await assertNoBlockedSockets(home);
});

test('无配置时直连本机 HTTP 和 HTTPS，不读取进程代理环境', { timeout: TIMEOUT }, async (t) => {
  const home = await tempHome(t);
  const { ca, tls } = await certificate(home);
  const plain = await targetServer(t, undefined, respond);
  const secure = await targetServer(t, tls, respond);
  const proxy = await proxyServer(t, { allowed: [], reject: 407 });
  const urls = [`http://${LOOPBACK}:${plain.port}/v1/usage`, `https://${LOOPBACK}:${secure.port}/v1/usage`];
  await guardedNode(home, ca, async ({ urls, auth }) => {
    const { createManagedQuotaTransport } = await import('../dist/daemon/provider-quota-network.js');
    const transport = createManagedQuotaTransport(process.env.HOME);
    for (const url of urls) {
      const data = await transport(new URL(url), { Authorization: auth, 'Proxy-Authorization': 'not-for-origin' }, AbortSignal.timeout(2500));
      assert.deepEqual(data, { ok: true });
    }
  }, { urls, auth: AUTH }, { HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, NODE_USE_ENV_PROXY: '1' });
  assert.deepEqual(proxy.requests, []);
  for (const server of [plain, secure]) {
    assert.deepEqual(server.requests, [{ sni: server === secure ? false : undefined, url: '/v1/usage',
      host: `${LOOPBACK}:${server.port}`, authorization: AUTH, proxyAuthorization: undefined, method: 'GET' }]);
  }
  await assertNoBlockedSockets(home);
});

test('代理路径校验证书域名和信任链，不跟随重定向也不接收超限流', { timeout: TIMEOUT }, async (t) => {
  const home = await tempHome(t);
  const { ca, tls } = await certificate(home);
  const target = await targetServer(t, tls, (req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { Location: `${ORIGIN}/never` }).end(); return; }
    res.write(Buffer.alloc(256 * 1024));
    res.end('x');
  });
  const wrongDomain = `wrong.example.invalid:${TARGET_PORT}`;
  const proxy = await proxyServer(t, { allowed: [DOMAIN_ENDPOINT, wrongDomain], targetPort: target.port });
  await guardedNode(home, ca, async ({ origin, proxyUrl, wrongDomain }) => {
    const { createQuotaTransport } = await import('../dist/daemon/provider-quota-http.js');
    const transport = createQuotaTransport({ proxy: new URL(proxyUrl) });
    for (const [url, phase, reason] of [
      [`https://${wrongDomain}/v1`, 'tls', 'connection_failed'],
      [`${origin}/redirect`, 'response', 'query_failed'],
      [`${origin}/big`, 'response', 'invalid_data'],
    ]) {
      await assert.rejects(transport(new URL(url), {}, AbortSignal.timeout(2500)), { message: '额度查询失败', phase, reason, viaProxy: true });
    }
  }, { origin: ORIGIN, proxyUrl: proxy.url, wrongDomain });
  const tlsProxy = await proxyServer(t, { tls, allowed: [HTTP_URL] });
  await guardedNode(home, undefined, async ({ origins, proxies }) => {
    const { createQuotaTransport } = await import('../dist/daemon/provider-quota-http.js');
    for (const [index, proxy] of proxies.entries()) {
      const transport = createQuotaTransport({ proxy: new URL(proxy) });
      await assert.rejects(transport(new URL(origins[index]), {}, AbortSignal.timeout(2500)),
        { message: '额度查询失败', phase: 'tls', reason: 'connection_failed', viaProxy: true });
    }
  }, { origins: [ORIGIN, HTTP_URL], proxies: [proxy.url, tlsProxy.url] });
  assert.deepEqual(proxy.requests.map(({ target }) => target), [wrongDomain, DOMAIN_ENDPOINT, DOMAIN_ENDPOINT, DOMAIN_ENDPOINT]);
  assert.deepEqual(tlsProxy.requests, []);
  assert.deepEqual(target.requests.map(({ url }) => url), ['/redirect', '/big']);
  await assertNoBlockedSockets(home);
});

test('受管 transport 每次读取代理，407、代理不可达和坏设置不回退直连', { timeout: TIMEOUT }, async (t) => {
  const home = await tempHome(t);
  const { ca, tls } = await certificate(home);
  const target = await targetServer(t, tls, respond);
  const endpoint = `${LOOPBACK}:${target.port}`;
  const proxy = await proxyServer(t, { allowed: [endpoint], reject: 407 });
  await guardedNode(home, ca, async ({ origin, proxyUrl }) => {
    const { writeFile, unlink } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { createManagedQuotaTransport } = await import('../dist/daemon/provider-quota-network.js');
    const settings = join(process.env.HOME, 'settings.json');
    const attempt = () => transport(new URL(origin), {}, AbortSignal.timeout(2500));
    const transport = createManagedQuotaTransport(process.env.HOME);
    await writeFile(settings, JSON.stringify({ httpProxy: proxyUrl }));
    await assert.rejects(attempt(), { message: '额度查询失败', reason: 'connection_failed', phase: 'proxy', status: 407, viaProxy: true });
    // 端口 0 不可能有正在监听的代理；目标仍在监听，可发现不应有的回退。
    await writeFile(settings, '{"httpProxy":"http://127.0.0.1:0"}');
    await assert.rejects(attempt(), (error) => {
      assert.equal(error.message, '额度查询失败');
      assert.equal(error.reason, 'connection_failed');
      assert.equal(error.phase, 'connect');
      assert.equal(error.viaProxy, true);
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(JSON.stringify(error), /127\.0\.0\.1|ECONNREFUSED/);
      return true;
    });
    for (const content of ['{', '[]', '{"httpProxy":false}', '{"httpProxy":"socks5://127.0.0.1:7"}']) {
      await writeFile(settings, content);
      await assert.rejects(attempt(), { message: '额度查询失败', reason: 'connection_failed', phase: 'proxy' });
    }
    await unlink(settings);
    assert.deepEqual(await attempt(), { ok: true });
    await writeFile(settings, '{"httpProxy":"  "}');
    assert.deepEqual(await attempt(), { ok: true });
  }, { origin: `https://${endpoint}`, proxyUrl: proxy.url }, { HTTPS_PROXY: proxy.url, NODE_USE_ENV_PROXY: '1' });
  assert.equal(proxy.requests.length, 1);
  assert.equal(target.requests.length, 2);
  await assertNoBlockedSockets(home);
});

test('CONNECT 发出后代理不回复，超时返回固定错误并在进程退出前关闭套接字', { timeout: TIMEOUT }, async (t) => {
  const home = await tempHome(t);
  const closedFile = join(home, 'proxy-closed');
  const proxy = await proxyServer(t, { allowed: [DOMAIN_ENDPOINT], onConnect(socket) {
    socket.once('close', () => { void writeFile(closedFile, 'closed'); });
  } });
  await guardedNode(home, undefined, async ({ origin, proxyUrl, closedFile }) => {
    const { access } = await import('node:fs/promises');
    const { setTimeout: delay } = await import('node:timers/promises');
    const { createQuotaTransport } = await import('../dist/daemon/provider-quota-http.js');
    const transport = createQuotaTransport({ proxy: new URL(proxyUrl) });
    await assert.rejects(transport(new URL(origin), {}, AbortSignal.timeout(1500)), { message: '额度查询失败', reason: 'timeout', viaProxy: true });
    const deadline = Date.now() + 2000;
    while (!await access(closedFile).then(() => true, () => false)) {
      assert.ok(Date.now() < deadline, '未释放等待 CONNECT 回复的代理套接字');
      await delay(20);
    }
  }, { origin: ORIGIN, proxyUrl: proxy.url, closedFile });
  assert.equal(proxy.requests.length, 1);
  await assertNoBlockedSockets(home);
});
