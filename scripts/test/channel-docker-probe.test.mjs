import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChannelProbes } from '../lib/channel-docker-probe.mjs';
import { PUSH_SCOPE, PUSH_SCRIPT, SHELL_FILES } from '../lib/channel-docker-files.mjs';

const plan = { channel: 'preview', version: '1.0.0-rc.3', sha: 'a'.repeat(40) };
const entry = Buffer.from('<!doctype html><script src="/versions/1/assets/a.js"></script>');
const asset = Buffer.from('console.log("ok")');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const proof = bytes => ({ bytes: bytes.length, sha256: hash(bytes) });
const index = Buffer.from(JSON.stringify({ schema: 1, build: 1, files: [
  { path: 'index.html', ...proof(entry) }, { path: 'assets/a.js', ...proof(asset) },
] }));
const core = { id: 1, input: '4'.repeat(64), outer: 4 };
const peer = { ...core, control: 1, session: 2 };
const catalog = { schema: 1, generation: 1, channels: { preview: [{ version: plan.version, sha: plan.sha, pwa: 1, relay: 1, host: 1 }], stable: [] },
  builds: { pwa: [{ ...peer, cache: 1, indexSha256: hash(index) }], relay: [{ ...core, imageSha256: 'e'.repeat(64) }],
    host: [{ ...peer, data: 1, payloads: { arm64: proof('arm64 core'), x64: proof('x64 core') } }] },
  downloads: [{ host: 1, channel: 'preview', version: plan.version, sha: plan.sha,
    arm64: proof('arm64 download'), x64: proof('x64 download') }] };

async function fixture(t, push = false) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'channel-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gen = join(root, 'web/generations/1');
  await mkdir(join(gen, 'shell'), { recursive: true });
  await chmod(join(gen, 'shell'), 0o755);
  const responses = new Map();
  const entries = [];
  async function set(path, type, cache, bytes, file, extra = {}) {
    responses.set(path, { type, cache, bytes, ...extra });
    if (file) {
      await writeFile(join(gen, file), bytes);
      await chmod(join(gen, file), 0o444);
    }
    if (file?.startsWith('shell/')) entries.push([file.slice(6), { sha256: hash(bytes), bytes: Buffer.byteLength(bytes) }]);
  }
  await set('/releases/catalog.json', 'application/json', 'no-store', JSON.stringify(catalog), 'catalog.json');
  for (const name of SHELL_FILES) {
    const path = name === 'index.html' ? '/app' : `/${name}`;
    const mime = { 'index.html': 'text/html', 'sw.js': 'application/javascript', 'manifest.webmanifest': 'application/manifest+json' };
    await set(path, mime[name] ?? 'image/png', 'no-cache', `fixture ${name}`, `shell/${name}`);
  }
  if (push) {
    await set(`/${PUSH_SCRIPT}`, 'application/javascript', 'no-cache', 'fixture push worker', `shell/${PUSH_SCRIPT}`, { scope: PUSH_SCOPE });
  } else {
    await set(`/${PUSH_SCRIPT}`, 'text/plain', 'no-cache', 'not found', undefined, { status: 404 });
  }
  const ref = { generation: 1, shellSha256: hash(JSON.stringify(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))) };
  responses.set('/app/settings', responses.get('/app'));
  await set('/_air_media/v1/probe', 'text/plain', 'no-store', 'Not Found', undefined, { status: 404 });
  await set('/versions/1/index.json', 'application/json', 'public, immutable', index);
  await set('/versions/1/index.html', 'text/html', 'no-cache', entry);
  await set('/versions/1/assets/a.js', 'application/javascript', 'immutable', asset);
  await set('/relay/1/health', 'text/plain', 'no-store', 'OK');
  await set('/assets/old.js', 'application/javascript', 'immutable', '// old');
  const bad = { redirect: '', hang: '', upgrade: 'ok' };
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === bad.hang) return;
    if (req.url === bad.redirect) { res.writeHead(302, { location: '/must-not-follow' }).end(); return; }
    const found = responses.get(req.url);
    if (!found) { res.writeHead(404).end('Not Found'); return; }
    const { type, cache, bytes, status = 200, scope } = found;
    res.writeHead(status, { 'content-type': type, 'cache-control': cache, 'content-length': Buffer.byteLength(bytes),
      ...(scope ? { 'service-worker-allowed': scope } : {}) });
    res.end(bytes);
  });
  server.on('upgrade', (req, socket) => {
    hits.push(`upgrade:${req.url}`);
    assert.match(req.url, /^\/relay\/[12]\/$/u);
    if (bad.upgrade === 'redirect') {
      socket.end('HTTP/1.1 302 Found\r\nLocation: /must-not-follow\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    if (bad.upgrade === 'hang') return;
    const accept = bad.upgrade === 'bad-key' ? 'not-a-real-accept' : createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.end(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const probes = createChannelProbes({ normal: 250, startup: 300 });
  return { origin, root, bad, hits, responses, ref, probes, ctx: { root, catalog, previous: null, plan, candidateShell: ref },
    confirm: (expected = catalog) => probes.confirm(origin, root, expected, ref) };
}

test('回环验证壳、目录、PWA 与旧版资源、Relay 握手和路由退役，不请求站点安装包', async t => {
  const f = await fixture(t);
  await f.probes.site(f.origin, f.ctx, [{ path: 'assets/old.js', ...proof('// old') }]);
  await f.confirm();
  await f.probes.retired(f.origin, [2]);
  for (const path of ['/app/settings', '/releases/catalog.json', '/versions/1/index.json', '/versions/1/assets/a.js',
    '/assets/old.js', '/relay/1/health', 'upgrade:/relay/1/', '/relay/2/health',
    '/_air_media/v1/probe', '/air-push.js', '/app/_push', '/app/_push/', '/app/_push/probe/settings']) assert.ok(f.hits.includes(path), path);
  assert.ok(!f.hits.some(path => path.startsWith('/downloads/')));
});

test('晋升只对保留 Relay 做回环健康及握手；非目标异常也失败', async t => {
  const f = await fixture(t);
  const builds = [{ id: 1 }, { id: 2 }];
  const probe = () => f.probes.relays(f.origin, builds);
  f.responses.set('/relay/2/health', { ...f.responses.get('/relay/1/health'), bytes: 'NO' });
  await assert.rejects(probe(), /Relay 健康响应不合法/);
  assert.ok(!f.hits.includes('upgrade:/relay/2/'));

  f.responses.set('/relay/2/health', f.responses.get('/relay/1/health'));
  f.bad.upgrade = 'bad-key';
  await assert.rejects(probe(), /WebSocket 握手不匹配/);
  f.bad.upgrade = 'ok';
  f.hits.length = 0;
  await probe();
  assert.deepEqual(f.hits.sort(), ['/relay/1/health', '/relay/2/health', 'upgrade:/relay/1/', 'upgrade:/relay/2/']);
});

test('切换前按仍生效的旧壳验活；旧脚本地址和专用路径不能回落到页面', async t => {
  const f = await fixture(t);
  const newer = { ...f.ctx, catalog: { ...catalog, generation: 2 }, previous: catalog,
    previousShell: f.ref, candidateShell: { generation: 2, shellSha256: 'a'.repeat(64) } };
  await f.probes.site(f.origin, newer);
  const media = f.responses.get('/_air_media/v1/probe');
  media.cache = 'public';
  await assert.rejects(f.confirm(), /验活响应不合法：\/_air_media/);
  media.cache = 'no-store';
  const old = f.responses.get(`/${PUSH_SCRIPT}`);
  f.responses.set(`/${PUSH_SCRIPT}`, f.responses.get('/app'));
  await assert.rejects(f.confirm(), /验活响应不合法：\/air-push.js/);
  f.responses.set(`/${PUSH_SCRIPT}`, old);
  f.responses.set('/app/_push/probe/settings', f.responses.get('/app'));
  await assert.rejects(f.confirm(), /验活响应不合法：\/app\/_push/);
});

test('新壳固定脚本校验摘要、JS 类型、缓存和作用域，并拒绝消失或混入版本资源', async t => {
  const f = await fixture(t, true);
  const path = `/${PUSH_SCRIPT}`;
  await f.probes.site(f.origin, f.ctx);
  await f.confirm();
  const served = f.responses.get(path);
  for (const override of [{ type: 'text/html' }, { cache: 'immutable' }, { scope: '/app' }, { scope: undefined }, { status: 404 }]) {
    f.responses.set(path, { ...served, ...override });
    await assert.rejects(f.confirm(), /验活响应不合法：\/air-push.js/);
  }
  f.responses.set(path, { ...served, bytes: 'y'.repeat(served.bytes.length) });
  await assert.rejects(f.confirm(), /验活内容摘要不匹配：\/air-push.js/);
  f.responses.set(path, served);

  const wrongIndex = Buffer.from(JSON.stringify({ schema: 1, build: 1, files: [
    { path: 'index.html', ...proof(entry) }, { path: PUSH_SCRIPT, ...proof('push') },
  ] }));
  const badCatalog = structuredClone(catalog);
  badCatalog.builds.pwa[0].indexSha256 = hash(wrongIndex);
  f.responses.get('/versions/1/index.json').bytes = wrongIndex;
  await assert.rejects(f.probes.site(f.origin, { ...f.ctx, previous: catalog, previousShell: f.ref, catalog: badCatalog }), /验活资源项不合法/);
  await rm(join(f.root, 'web/generations/1/shell', PUSH_SCRIPT));
  await assert.rejects(f.confirm(), /站点壳验活本地摘要不匹配/);
});

test('验活目录仍严格校验安装包的承载版本和来源，即使本地文件与预期一致', async t => {
  const f = await fixture(t);
  const invalid = structuredClone(catalog);
  invalid.downloads[0].sha = 'b'.repeat(40);
  const path = join(f.root, 'web/generations/1/catalog.json');
  await rm(path);
  await writeFile(path, JSON.stringify(invalid), { mode: 0o444 });
  await assert.rejects(f.confirm(invalid), /Invalid release catalog/);
  assert.deepEqual(f.hits, []);
});

test('静态或 WS 重定向不会被跟随；伪造的 101 也不能通过', async t => {
  const f = await fixture(t);
  f.bad.redirect = '/releases/catalog.json';
  await assert.rejects(f.confirm(), /响应不合法/);
  f.bad.redirect = '';
  f.bad.upgrade = 'redirect';
  await assert.rejects(f.probes.site(f.origin, f.ctx), /未升档/);
  f.bad.upgrade = 'bad-key';
  await assert.rejects(f.probes.site(f.origin, f.ctx), /握手不匹配/);
  assert.ok(!f.hits.includes('/must-not-follow'));
});

test('PWA 资源同字节长度错摘要仍拒绝，停滞响应有时限', async t => {
  const f = await fixture(t);
  const response = f.responses.get('/versions/1/assets/a.js');
  response.bytes = Buffer.alloc(response.bytes.length, 42);
  await assert.rejects(f.probes.site(f.origin, f.ctx), /内容摘要不匹配/);
  f.bad.hang = '/releases/catalog.json';
  await assert.rejects(f.confirm(), /验活连接失败/);
  f.bad.hang = '';
  f.bad.upgrade = 'hang';
  await assert.rejects(f.probes.site(f.origin, f.ctx), /WebSocket 验活连接失败/);
});
