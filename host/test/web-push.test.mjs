import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { newVapidKeys, sendWebPush, validPushSubscription } from '../dist/daemon/web-push.js';

const { decrypt } = createRequire(import.meta.resolve('web-push'))('http_ece');
const FCM_HOST = 'fcm.googleapis.com';
const APPLE_HOST = 'web.push.apple.com';
const FCM_PATH = '/fcm/send/fixture:ABC-def_12';
const APPLE_PATH = '/Qfixture_def-12';
const FCM = `https://${FCM_HOST}${FCM_PATH}`;
const APPLE = `https://${APPLE_HOST}${APPLE_PATH}`;
const SUBJECT = 'https://example.com/push-contact';
const TTL = 247;
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const data = {
  v: 1, device_id: Buffer.alloc(32).toString('base64'), project_id: uuid(1), slot_id: uuid(2),
  session_id: uuid(3), pairing_id: uuid(4), binding_id: uuid(5), result_id: 'fixture-result',
  title: '仅测试', body: '本地加密载荷',
};
const PAYLOAD = JSON.stringify(data);
// 仅供替身返回；不发生真实 DNS 或拨号。
const PUBLIC4 = { address: '8.8.8.8', family: 4 };
const PUBLIC6 = { address: '2606:4700:4700::1111', family: 6 };
const PRIVATE_ERROR = '不应返回的模拟错误细节';
const failed = (error) => ({ error });

function fixture(endpoint = FCM) {
  const privateKey = createECDH('prime256v1');
  const p256dh = privateKey.generateKeys().toString('base64url');
  const sub = { endpoint, p256dh, auth: randomBytes(16).toString('base64url') };
  const keys = newVapidKeys();
  function send({ subscription = sub, vapid = keys, subject = SUBJECT, payload = PAYLOAD,
    ttl = TTL, signal = new AbortController().signal } = {}) {
    return sendWebPush(subscription, vapid, subject, payload, ttl, signal);
  }
  return { sub, keys, privateKey, send };
}

function offline(t, resolveDns = async () => [PUBLIC4], handleRequest = () => {}) {
  const calls = [];
  const lookup = t.mock.method(dns, 'lookup', resolveDns);
  const request = t.mock.method(https, 'request', (options, cb) => {
    const req = new EventEmitter();
    options.signal.addEventListener('abort', () => {
      req.emit('error', Object.assign(new Error(PRIVATE_ERROR), { code: 'ABORT_ERR' }));
    }, { once: true });
    req.end = (body) => {
      calls.push({ options, body });
      queueMicrotask(() => handleRequest(cb, req));
    };
    return req;
  });
  return { calls, lookup, request };
}

function setHeaders(response, statusCode, headers) {
  return Object.assign(response, {
    statusCode, headers,
    headersDistinct: Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, [value].flat()])),
  });
}

function reply(cb, statusCode, chunks = [], headers = {}) {
  const response = setHeaders(Readable.from(chunks, { objectMode: false }), statusCode, headers);
  cb(response);
  return response;
}

test('仅接受核准的 FCM/Apple 路径和规范扁平订阅', () => {
  const { sub } = fixture();
  for (const endpoint of [FCM, 'HTTPS://FCM.GOOGLEAPIS.COM:443/wp/fixture:ABC-def_12', APPLE]) {
    assert.equal(validPushSubscription({ ...sub, endpoint }), true);
  }
  for (const endpoint of [
    'http://fcm.googleapis.com/wp/fixture', 'https://fcm.googleapis.com:444/wp/fixture',
    'https://fcm.googleapis.com:0443/wp/fixture', 'https://@fcm.googleapis.com/wp/fixture',
    'https://example.com@fcm.googleapis.com/wp/fixture', 'https://fcm.googleapis.com./wp/fixture',
    'https://fcm.googleapis.com.example.com/wp/fixture', 'https://web2.push.apple.com/Qfixture',
    'https://127.0.0.1/wp/fixture', 'https://[::1]/wp/fixture', 'https://fcm.googleapis.com/wp/',
    'https://fcm.googleapis.com/fcm/send/', 'https://fcm.googleapis.com/wp/..',
    'https://fcm.googleapis.com/a/../wp/fixture', 'https://fcm.googleapis.com/wp/fixture/extra',
    'https://fcm.googleapis.com/wp/fixture%2Fextra', 'https://fcm.googleapis.com/wp/fixture\\extra',
    'https://fcm.googleapis.com/WP/fixture', 'https://web.push.apple.com/Qfixture/extra',
    'https://web.push.apple.com/Q', `${FCM}?`, `${FCM}#`, `${FCM}\n`, ` ${FCM}`, `${FCM}${'x'.repeat(2048)}`,
  ]) assert.equal(validPushSubscription({ ...sub, endpoint }), false, endpoint.slice(0, 100));
  const pointOffCurve = Buffer.alloc(65);
  pointOffCurve[0] = 4;
  for (const input of [
    null, [], 0, {}, { ...sub, extra: true }, { ...sub, expirationTime: null },
    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
    { ...sub, auth: 'short' }, { ...sub, auth: `${sub.auth}==` },
    { ...sub, p256dh: pointOffCurve.toString('base64url') },
  ]) assert.equal(validPushSubscription(input), false);
});

test('单次固定 IPv4/IPv6，TLS 和 VAPID 都使用原域，临时订阅密钥可解密', async (t) => {
  const mock = offline(t, async (host) => [host === FCM_HOST ? PUBLIC4 : PUBLIC6], (cb) => reply(cb, 201));
  for (const [endpoint, host, path, target] of [[FCM, FCM_HOST, FCM_PATH, PUBLIC4], [APPLE, APPLE_HOST, APPLE_PATH, PUBLIC6]]) {
    const { sub, keys, privateKey, send } = fixture(endpoint);
    assert.deepEqual(await send(), { status: 201 });
    const { options, body } = mock.calls.at(-1);
    assert.deepEqual(mock.lookup.mock.calls.at(-1).arguments, [host, { all: true, order: 'verbatim' }]);
    assert.deepEqual({
      host: options.hostname, family: options.family, port: options.port, path: options.path,
      servername: options.servername, authorized: options.rejectUnauthorized,
      autoSelectFamily: options.autoSelectFamily, method: options.method,
    }, {
      host: target.address, family: target.family, port: 443, path,
      servername: host, authorized: true, autoSelectFamily: false, method: 'POST',
    });
    assert.ok(options.agent instanceof https.Agent);
    assert.notEqual(options.agent, https.globalAgent);
    assert.equal(options.agent.options.proxyEnv, undefined);
    assert.equal(options.agent.keepAlive, false);
    assert.equal(options.headers.Host, host);
    assert.equal(options.headers.TTL, TTL);
    assert.equal(options.headers['Content-Encoding'], 'aes128gcm');
    assert.equal(options.headers['Content-Type'], 'application/octet-stream');
    assert.equal(options.headers['Content-Length'], body.length);
    assert.ok(body.length > Buffer.byteLength(PAYLOAD) && body.length <= 4096);
    assert.equal(body.includes(Buffer.from(PAYLOAD)), false);
    const auth = /^vapid t=([^,]+), k=(.+)$/.exec(options.headers.Authorization);
    assert.ok(auth && auth[2] === keys.publicKey);
    const claims = JSON.parse(Buffer.from(auth[1].split('.')[1], 'base64url').toString());
    assert.equal(claims.aud, `https://${host}`);
    assert.equal(claims.sub, SUBJECT);
    assert.equal(decrypt(body, { version: 'aes128gcm', privateKey, authSecret: sub.auth }).toString(), PAYLOAD);
  }
  assert.equal(mock.lookup.mock.callCount(), 2);
  assert.equal(mock.request.mock.callCount(), 2);
});

test('无效订阅、密钥、联系地址、TTL 或协议载荷不会解析或拨号', async (t) => {
  const mock = offline(t);
  const warning = t.mock.method(console, 'warn', () => {});
  const { sub, keys, send } = fixture();
  const cases = [
    { subscription: { ...sub, endpoint: `${FCM}#` } },
    { vapid: { ...keys, privateKey: PRIVATE_ERROR } }, { vapid: { ...keys, privateKey: newVapidKeys().privateKey } },
    ...['https://localhost', 'https://127.0.0.1', 'https://[::1]', 'https://:@example.com', 'http://example.com',
      'https://example.com/#secret', 'mailto:fixture@example.com'].map((subject) => ({ subject })),
    ...[-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1].map((ttl) => ({ ttl })),
    ...['{', '{}', JSON.stringify({ ...data, v: 2 }), JSON.stringify({ ...data, extra: true }),
      JSON.stringify({ ...data, body: '多'.repeat(1024) }), PAYLOAD + ' '.repeat(3072)].map((payload) => ({ payload })),
  ];
  for (const input of cases) assert.deepEqual(await send(input), failed('invalid'));
  assert.equal(mock.lookup.mock.callCount(), 0);
  assert.equal(mock.request.mock.callCount(), 0);
  assert.equal(warning.mock.callCount(), 0);
});

test('DNS 失败脱敏，非公网或混合结果一律不拨号', async (t) => {
  let records;
  const mock = offline(t, async () => {
    if (records instanceof Error) throw records;
    return records;
  });
  const { send } = fixture();
  records = new Error(PRIVATE_ERROR);
  assert.deepEqual(await send(), failed('network'));
  records = [];
  assert.deepEqual(await send(), failed('network'));
  for (const [address, family] of [
    ['127.0.0.1', 4], ['10.0.0.1', 4], ['169.254.169.254', 4], ['100.100.100.200', 4],
    ['192.0.2.1', 4], ['224.0.0.1', 4], ['8.8.8.8', 6], ['0177.0.0.1', 4],
    ['::1', 6], ['::ffff:127.0.0.1', 6], ['::ffff:8.8.8.8', 6], ['::192.168.1.1', 6],
    ['fc00::1', 6], ['fe80::1%en0', 6], ['2002:a00:1::1', 6], ['64:ff9b::a00:1', 6],
    ['2001:db8::1', 6], ['3fff::1', 6],
  ]) {
    records = [PUBLIC4, { address, family }];
    assert.deepEqual(await send(), failed('rejected'), address);
  }
  assert.equal(mock.request.mock.callCount(), 0);
});

test('仅返回 HTTP 状态和规范 Retry-After，响应受限且不重试或跟重定向', async (t) => {
  let handle;
  const mock = offline(t, async () => [PUBLIC4, PUBLIC6], (...args) => handle(...args));
  const logs = ['warn', 'error', 'log'].map((key) => t.mock.method(console, key, () => {}));
  const now = new Date('2030-01-01T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const { send } = fixture();
  const scenarios = [
    [{ status: 410 }, (cb) => reply(cb, 410, [PRIVATE_ERROR])],
    [{ status: 429, retryAfterMs: 0 }, (cb) => reply(cb, 429, [], { 'retry-after': '0' })],
    [{ status: 429, retryAfterMs: 24_000 }, (cb) => reply(cb, 429, [], { 'retry-after': '24' })],
    [{ status: 503, retryAfterMs: 40_000 }, (cb) => reply(cb, 503, [], { 'retry-after': new Date(+now + 40_000).toUTCString() })],
    [{ status: 503, retryAfterMs: 0 }, (cb) => reply(cb, 503, [], { 'retry-after': new Date(+now - 1000).toUTCString() })],
    ...['-5', '0.5', PRIVATE_ERROR, '9999999999999999999', ['4', '8']].map((value) =>
      [{ status: 429 }, (cb) => reply(cb, 429, [], { 'retry-after': value })]),
    [failed('rejected'), (cb) => reply(cb, 307, [], { location: 'https://127.0.0.1/' })],
    [failed('rejected'), (cb) => reply(cb, 201, [], { 'content-length': '4097' })],
    [{ status: 201 }, (cb) => reply(cb, 201, [Buffer.alloc(4096)])],
    [failed('rejected'), (cb) => reply(cb, 201, [Buffer.alloc(4096), Buffer.alloc(1)])],
    [failed('network'), (cb) => reply(cb, 201).destroy(new Error(PRIVATE_ERROR))],
    [failed('network'), (_cb, req) => req.emit('error', new Error(PRIVATE_ERROR))],
    [failed('timeout'), (_cb, req) => req.emit('error', Object.assign(new Error(PRIVATE_ERROR), { code: 'ETIMEDOUT' }))],
    [failed('rejected'), (_cb, req) => req.emit('error', Object.assign(new Error(PRIVATE_ERROR), { code: 'HPE_HEADER_OVERFLOW' }))],
  ];
  for (const [expected, run] of scenarios) {
    handle = run;
    assert.deepEqual(await send(), expected);
  }
  assert.equal(mock.lookup.mock.callCount(), scenarios.length);
  assert.equal(mock.request.mock.callCount(), scenarios.length);
  assert.ok(mock.calls.every(({ options }) => options.hostname === PUBLIC4.address));
  assert.equal(logs.reduce((n, log) => n + log.mock.callCount(), 0), 0);
});

test('检测到 http_ece 密钥日志开关时阻断，不调用加密或网络', async (t) => {
  const mock = offline(t);
  const original = process.env.ECE_KEYLOG;
  process.env.ECE_KEYLOG = '1';
  try {
    assert.deepEqual(await fixture().send(), failed('rejected'));
    assert.equal(mock.lookup.mock.callCount(), 0);
    assert.equal(mock.request.mock.callCount(), 0);
  } finally {
    if (original === undefined) delete process.env.ECE_KEYLOG;
    else process.env.ECE_KEYLOG = original;
  }
});

test('外部取消在 DNS 前、DNS 期间、拨号前及请求期间都生效', async (t) => {
  let resolveDns;
  let connected;
  const mock = offline(t, () => new Promise((resolve) => { resolveDns = resolve; }), () => connected());
  const { send } = fixture();
  const before = AbortSignal.abort(PRIVATE_ERROR);
  assert.deepEqual(await send({ signal: before }), failed('rejected'));
  assert.equal(mock.lookup.mock.callCount(), 0);

  const during = new AbortController();
  const waiting = send({ signal: during.signal });
  assert.equal(mock.lookup.mock.callCount(), 1);
  during.abort(PRIVATE_ERROR);
  assert.deepEqual(await waiting, failed('rejected'));
  resolveDns([PUBLIC4]);
  await Promise.resolve();

  const beforeDial = new AbortController();
  const justResolved = send({ signal: beforeDial.signal });
  resolveDns([{ get address() { beforeDial.abort(PRIVATE_ERROR); return PUBLIC4.address; }, family: 4 }]);
  assert.deepEqual(await justResolved, failed('rejected'));
  assert.equal(mock.request.mock.callCount(), 0);

  const inflight = new AbortController();
  const connectedRequest = new Promise((resolve) => { connected = resolve; });
  const submitting = send({ signal: inflight.signal });
  resolveDns([PUBLIC4]);
  await connectedRequest;
  inflight.abort(PRIVATE_ERROR);
  assert.deepEqual(await submitting, failed('rejected'));
  assert.equal(mock.request.mock.callCount(), 1);
  assert.equal(mock.calls[0].options.signal.aborted, true);
});

test('DNS 卡住也按整体超时返回，迟到的结果不拨号', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finishDns;
  const mock = offline(t, () => new Promise((resolve) => { finishDns = resolve; }));
  const result = fixture().send();
  assert.equal(mock.lookup.mock.callCount(), 1);
  t.mock.timers.tick(10_000);
  assert.deepEqual(await result, failed('timeout'));
  finishDns([PUBLIC4]);
  await Promise.resolve();
  assert.equal(mock.request.mock.callCount(), 0);
});

test('拨号和收到响应头不重置超时预算', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finishDns;
  let beginResponse;
  const started = new Promise((resolve) => { beginResponse = resolve; });
  const mock = offline(t, () => new Promise((resolve) => { finishDns = resolve; }), (cb) => {
    cb(setHeaders(new Readable({ read() {} }), 201, {}));
    beginResponse();
  });
  const result = fixture().send();
  t.mock.timers.tick(7000);
  finishDns([PUBLIC4]);
  await started;
  t.mock.timers.tick(2999);
  assert.equal(mock.calls[0].options.signal.aborted, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await result, failed('timeout'));
  assert.equal(mock.calls[0].options.signal.aborted, true);
  assert.equal(mock.request.mock.callCount(), 1);
});
