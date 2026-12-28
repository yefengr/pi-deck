import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChannelProbes } from '../lib/channel-docker-probe.mjs';
import { SHELL_FILES } from '../lib/channel-docker-files.mjs';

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

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'channel-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gen = join(root, 'web/generations/1');
  await mkdir(join(gen, 'shell'), { recursive: true });
  const responses = new Map();
  async function set(path, type, cache, bytes, file) {
    responses.set(path, { type, cache, bytes });
    if (file) await writeFile(join(gen, file), bytes);
  }
  await set('/releases/catalog.json', 'application/json', 'no-store', JSON.stringify(catalog), 'catalog.json');
  for (const name of SHELL_FILES) {
    const path = name === 'index.html' ? '/app' : `/${name}`;
    const mime = { 'index.html': 'text/html', 'sw.js': 'application/javascript', 'manifest.webmanifest': 'application/manifest+json' };
    await set(path, mime[name] ?? 'image/png', 'no-cache', `fixture ${name}`, `shell/${name}`);
  }
  responses.set('/app/settings', responses.get('/app'));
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
    const { type, cache, bytes } = found;
    res.writeHead(200, { 'content-type': type, 'cache-control': cache, 'content-length': Buffer.byteLength(bytes) });
    res.end(bytes);
  });
  server.on('upgrade', (req, socket) => {
    hits.push(`upgrade:${req.url}`);
    assert.equal(req.url, '/relay/1/');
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
  return { origin, root, bad, hits, responses,
    probes: createChannelProbes({ normal: 250, startup: 300 }), ctx: { root, catalog, previous: null, plan } };
}

test('回环验证壳、目录、PWA 与旧版资源、Relay 握手和路由退役，不请求站点安装包', async t => {
  const f = await fixture(t);
  await f.probes.site(f.origin, f.ctx, [{ path: 'assets/old.js', ...proof('// old') }]);
  await f.probes.confirm(f.origin, f.root, catalog);
  await f.probes.retired(f.origin, [2]);
  for (const path of ['/app/settings', '/releases/catalog.json', '/versions/1/index.json', '/versions/1/assets/a.js',
    '/assets/old.js', '/relay/1/health', 'upgrade:/relay/1/', '/relay/2/health']) assert.ok(f.hits.includes(path), path);
  assert.ok(!f.hits.some(path => path.startsWith('/downloads/')));
});

test('验活目录仍严格校验安装包的承载版本和来源，即使本地文件与预期一致', async t => {
  const f = await fixture(t);
  const invalid = structuredClone(catalog);
  invalid.downloads[0].sha = 'b'.repeat(40);
  await writeFile(join(f.root, 'web/generations/1/catalog.json'), JSON.stringify(invalid));
  await assert.rejects(f.probes.confirm(f.origin, f.root, invalid), /Invalid release catalog/);
  assert.deepEqual(f.hits, []);
});

test('静态或 WS 重定向不会被跟随；伪造的 101 也不能通过', async t => {
  const f = await fixture(t);
  f.bad.redirect = '/releases/catalog.json';
  await assert.rejects(f.probes.confirm(f.origin, f.root, catalog), /响应不合法/);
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
  await assert.rejects(f.probes.confirm(f.origin, f.root, catalog), /验活连接失败/);
  f.bad.hang = '';
  f.bad.upgrade = 'hang';
  await assert.rejects(f.probes.site(f.origin, f.ctx), /WebSocket 验活连接失败/);
});
