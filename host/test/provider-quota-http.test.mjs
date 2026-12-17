import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createQuotaTransport, httpsBase } from '../dist/daemon/provider-quota-http.js';

const ip = (address, family = 4) => ({ address, family });
const url = new URL('https://quota.example.org:8443/prefix/v1/usage');
const secret = 'Bearer fake-transport-secret';
const headers = { Authorization: secret };
const signal = new AbortController().signal;
const generic = { message: '额度查询失败' };

function fakeResponse(chunks, statusCode = 200, headers = {}) {
  return Object.assign(Readable.from(chunks), { statusCode, headers });
}

function sender(response, optionsUsed) {
  return (input, options, callback) => {
    const req = new EventEmitter();
    req.end = () => {
      optionsUsed.push([input.href, options]);
      if (response instanceof Error) req.emit('error', response);
      else callback(response);
    };
    return req;
  };
}

test('HTTPS URL 拒绝凭据、查询参数、本机和非公网字面地址', () => {
  for (const input of [
    'http://quota.example.org', 'https://user:pass@quota.example.org', 'https://quota.example.org/?key=fake',
    'https://quota.example.org/#', 'https://sub.localhost./', 'https://quota.local/', 'https://instance.home.arpa/',
    'https://quota/', 'https://0.0.0.0', 'https://0177.0.0.1', 'https://0xa9fea9fe', 'https://[::1]',
    'https://192.168.2.1/', 'https://100.100.100.200/', 'https://[::ffff:8.8.8.8]/', 'https://[64:ff9b::7f00:1]/',
    'https://[fc00::1]/', 'https://[fe80::1]/', 'https://[2001:db8::1]/', 'https://[2002:a00:1::1]/',
    'https://[3fff::1]/', 'https://192.0.2.1/', 'https://198.18.0.1/', 'https://224.1.1.1/',
  ]) assert.equal(httpsBase(input), undefined, input);
  assert.equal(httpsBase('https://9.9.9.9/v1')?.hostname, '9.9.9.9');
  assert.equal(httpsBase('https://[2606:4700:4700::1111]/v1')?.hostname, '[2606:4700:4700::1111]');
});

test('TLS 连接固定使用已核验公网 IP，证书和 Host 仍验证原站点且无代理', async () => {
  const optionsUsed = [], names = [];
  const resolve = async (host, options) => { names.push([host, options]); return [ip('9.9.9.9'), ip('2606:4700:4700::1111', 6)]; };
  const transport = createQuotaTransport(resolve, sender(fakeResponse([Buffer.from('{"balance":0}')]), optionsUsed));
  assert.deepEqual(await transport(url, headers, signal), { balance: 0 });
  assert.deepEqual(names, [['quota.example.org', { all: true }]]);
  assert.deepEqual(optionsUsed, [[url.href, {
    hostname: '9.9.9.9', servername: 'quota.example.org', agent: false, rejectUnauthorized: true,
    method: 'GET', headers: { Authorization: secret, Host: 'quota.example.org:8443', Accept: 'application/json' }, signal,
  }]]);
});

test('DNS 没有公网结果、混有内网、返回映射地址或取消时，凭据不进入请求', async () => {
  for (const resolved of [[], [ip('127.0.0.1')], [ip('9.9.9.9'), ip('10.0.0.1')], [ip('::ffff:127.0.0.1', 6)],
    [ip('fe80::1%ip', 6)], [ip('168.63.129.16')], [ip('169.254.169.254')]]) {
    const optionsUsed = [];
    const transport = createQuotaTransport(async () => resolved, sender(fakeResponse([]), optionsUsed));
    await assert.rejects(transport(url, headers, signal), generic);
    assert.deepEqual(optionsUsed, []);
  }
  const controller = new AbortController();
  const dns = Promise.withResolvers();
  const optionsUsed = [];
  const transport = createQuotaTransport(() => dns.promise, sender(fakeResponse([]), optionsUsed));
  const task = assert.rejects(transport(url, headers, controller.signal), generic);
  controller.abort();
  dns.resolve([ip('9.9.9.9')]);
  await task;
  assert.deepEqual(optionsUsed, []);
});

test('拒绝重定向、非成功响应及超限或坏 JSON；不转发响应体或系统错误', async () => {
  const overLimit = 256 * 1024 + 1;
  for (const response of [
    fakeResponse([Buffer.from('secret')], 302, { location: 'https://other.example.org/leak' }),
    fakeResponse([Buffer.from('secret')], 401),
    fakeResponse([Buffer.from('secret')], 200, { 'content-length': String(overLimit) }),
    fakeResponse([Buffer.alloc(overLimit - 1), Buffer.from('x')]),
    fakeResponse([Buffer.from('private malformed body')]),
    new Error('system error with token or path'),
  ]) {
    const optionsUsed = [];
    const transport = createQuotaTransport(async () => [ip('9.9.9.9')], sender(response, optionsUsed));
    await assert.rejects(transport(url, headers, signal), generic);
    assert.equal(optionsUsed.length, 1);
    assert.equal(optionsUsed[0][0], url.href);
  }
});
