import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { httpBase } from '../dist/daemon/provider-quota-http.js';
import { BLOCK_LOG, LOOPBACK, guardedNode, targetServer, tempHome } from './quota-network-fixture.mjs';

const TIMEOUT = 20_000;

test('额度 URL 接受普通 HTTP(S) 地址，拒绝其他协议、凭据、查询参数及片段', () => {
  for (const input of [
    'http://quota.example.org/v1', 'http://127.0.0.1:8000/v1', 'https://192.168.2.1', 'https://[fd00::1]/',
    'http://localhost', 'https://[::1]', 'https://api.example.internal', 'https://quota',
  ]) assert.equal(httpBase(input)?.href, new URL(input).href);
  for (const input of [
    'https://user:pass@quota.example.org', 'https://quota.example.org/?key=fake', 'https://quota.example.org/?',
    'http://quota.example.org/#section', 'https://quota.example.org/#', 'ftp://quota.example.org', 'file:///etc/hosts', 'not a URL',
  ]) assert.equal(httpBase(input), undefined, input);
});

test('无效 URL 及已取消请求不向网络投递凭据', { timeout: TIMEOUT }, async (t) => {
  const home = await tempHome(t);
  await guardedNode(home, undefined, async () => {
    const { createQuotaTransport } = await import('../dist/daemon/provider-quota-http.js');
    const transport = createQuotaTransport();
    const headers = { Authorization: 'Bearer fake-token' };
    await assert.rejects(transport(new URL('http://quota.example.invalid/?key=fake'), headers, AbortSignal.timeout(2500)),
      { message: '额度查询失败', reason: 'invalid_data' });
    await assert.rejects(transport(new URL('https://quota.example.invalid/'), headers, AbortSignal.abort()),
      { message: '额度查询失败', reason: 'query_failed', viaProxy: false });
  });
  await assert.rejects(readFile(join(home, BLOCK_LOG)), { code: 'ENOENT' });
});

test('非成功、超限或坏 JSON 返回固定错误，不泄露响应体或请求凭据', { timeout: TIMEOUT }, async (t) => {
  const home = await tempHome(t);
  const overLimit = 256 * 1024 + 1;
  const target = await targetServer(t, undefined, (req, res) => {
    const status = Number(req.url.slice(1));
    if (status) return res.writeHead(status).end('fake-private-body');
    if (req.url === '/size-header') return res.writeHead(200, { 'content-length': overLimit }).end(Buffer.alloc(overLimit));
    res.end('fake-private-body');
  });
  await guardedNode(home, undefined, async ({ origin }) => {
    const { createQuotaTransport } = await import('../dist/daemon/provider-quota-http.js');
    const transport = createQuotaTransport();
    for (const [path, reason, status, codex] of [
      ['/401', 'invalid_key', 401], ['/401', 'reauthorize', 401, true], ['/403', 'forbidden', 403],
      ['/429', 'rate_limited', 429], ['/503', 'unavailable', 503], ['/size-header', 'invalid_data', 200], ['/bad-json', 'invalid_data', 200],
    ]) {
      const headers = { Authorization: 'Bearer fake-private-token', ...(codex ? { 'ChatGPT-Account-Id': 'fake-account' } : {}) };
      await assert.rejects(transport(new URL(path, origin), headers, AbortSignal.timeout(2500)), (error) => {
        assert.equal(error.message, '额度查询失败');
        assert.equal(error.phase, 'response');
        assert.equal(error.status, status);
        assert.equal(error.reason, reason);
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(JSON.stringify(error), /fake-private|fake-account/);
        return true;
      });
    }
  }, { origin: `http://${LOOPBACK}:${target.port}` });
  assert.equal(target.requests.length, 7);
  await assert.rejects(readFile(join(home, BLOCK_LOG)), { code: 'ENOENT' });
});
