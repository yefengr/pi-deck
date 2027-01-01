import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { collectReplay, replayReader } from '../lib/channel-replay-assets.mjs';
import { startReplaySite } from '../lib/channel-replay-site.mjs';
import { describeBytes, exampleFiles } from './channel-replay-fixture.mjs';

async function loopbackReader(t, respond) {
  const server = createServer(respond);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const seen = [];
  const reader = replayReader((url, options) => {
    assert.equal(url.origin, 'https://air.yefengr.cn');
    assert.equal(options.rejectUnauthorized, true);
    assert.deepEqual(options.headers, { 'accept-encoding': 'identity' });
    seen.push(url.pathname);
    return request(`http://127.0.0.1:${server.address().port}${url.pathname}`, { ...options, agent: false });
  });
  t.after(() => { reader.close(); server.close(); server.closeAllConnections(); });
  return { reader, seen };
}

function reply(files, req, res) {
  const body = files.get(req.url);
  if (body === undefined) res.writeHead(404).end();
  else res.writeHead(200, { 'content-length': body.length }).end(body);
}

test('先验证索引，再取现役壳和白名单内的原始字节；相同构建不重复取', async t => {
  const fixture = exampleFiles();
  const { reader, seen } = await loopbackReader(t, (req, res) => reply(fixture.files, req, res));
  const material = await collectReplay(fixture, reader);
  assert.deepEqual(material.files, fixture.files);
  assert.deepEqual(material.catalog, fixture.catalog);
  assert.equal(seen[0], '/versions/1/index.json');
  assert.deepEqual([...seen].sort(), [...fixture.files.keys()].sort());
  assert(!seen.includes('/air-push.js'));
});

test('清单拒绝缺件、重复、路径越界和缺少当前 Preview 的伪晋升', async t => {
  const fixture = exampleFiles();
  const { reader, seen } = await loopbackReader(t, (req, res) => reply(fixture.files, req, res));
  for (const shell of [fixture.shell.slice(1), [...fixture.shell, fixture.shell[0]],
    [...fixture.shell, ['../index.html', fixture.shell[0][1]]]]) {
    await assert.rejects(collectReplay({ ...fixture, shell }, reader), /现役站点壳清单/);
  }
  const catalog = structuredClone(fixture.catalog);
  catalog.channels.stable[0].sha = catalog.downloads[0].sha = '1'.repeat(40);
  await assert.rejects(collectReplay({ ...fixture, catalog }, reader), /当前 Preview 来源/);
  assert.deepEqual(seen, []);
});

test('即使索引摘要正确，也拒绝超出 Nginx 路径白名单或重复的索引项', async t => {
  const fixture = exampleFiles();
  const { reader, seen } = await loopbackReader(t, (req, res) => reply(fixture.files, req, res));
  const indexPath = '/versions/1/index.json';
  const original = fixture.files.get(indexPath);
  for (const path of ['../sw.js', 'assets/bad.map/entry.js', 'assets/%2e%2e/entry.js', 'index.json', 'index.html']) {
    const index = JSON.parse(original);
    index.files.push({ ...index.files[1], path });
    const bytes = Buffer.from(JSON.stringify(index));
    fixture.files.set(indexPath, bytes);
    fixture.catalog.builds.pwa[0].indexSha256 = describeBytes(bytes).sha256;
    await assert.rejects(collectReplay(fixture, reader), /索引项无效/);
  }
  assert.deepEqual(seen, Array(5).fill(indexPath));
});

test('实物响应拒绝重定向、压缩、超预算和摘要不匹配', async t => {
  const fixture = exampleFiles();
  let mode = 'redirect';
  const index = '/versions/1/index.json';
  const { reader, seen } = await loopbackReader(t, (req, res) => {
    if (req.url === index) {
      if (mode === 'redirect') return res.writeHead(302, { location: '/other' }).end();
      if (mode === 'compress') return res.writeHead(200, { 'content-encoding': 'gzip' }).end(fixture.files.get(index));
      if (mode === 'oversized') return res.writeHead(200, { 'transfer-encoding': 'chunked' }).end(Buffer.alloc(1024 * 1024 + 1));
      if (mode === 'index') return res.writeHead(200).end('{}');
    }
    if (req.url === '/versions/1/assets/entry.js') return res.writeHead(200).end(Buffer.alloc(fixture.files.get(req.url).length));
    reply(fixture.files, req, res);
  });
  for (mode of ['redirect', 'compress', 'oversized', 'index', 'resource']) {
    const path = mode === 'resource' ? '/versions/1/assets/entry.js' : index;
    await assert.rejects(collectReplay(fixture, reader), error => error.message.endsWith(path));
  }
  assert(!seen.includes('/other'));
});

test('回环服务器作为代理时拒绝其他来源、CONNECT 和 WebSocket 升档', async t => {
  const site = await startReplaySite(exampleFiles());
  t.after(() => site.close());
  const send = (options) => new Promise((resolve, reject) => {
    const req = request(site.origin, options, res => { res.resume(); resolve(res.statusCode); });
    req.once('error', reject);
    req.end();
  });
  assert.equal(await send({ path: `${site.origin}/app/settings` }), 200);
  assert.equal(await send({ path: 'http://127.0.0.1:1/app' }), 403);
  await assert.rejects(send({ method: 'CONNECT', path: '127.0.0.1:1' }), { code: 'ECONNRESET' });
  await assert.rejects(send({ path: '/unsupported', headers: { Connection: 'Upgrade', Upgrade: 'websocket' } }), { code: 'ECONNRESET' });
  assert(site.attemptedOutside());
});
