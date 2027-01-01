import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildChannel } from '../../pwa/scripts/channel-build.mjs';
import { RELEASE_REPO } from '../../pwa/src/release/repository.ts';
import { collectReplay, replayReader } from '../lib/channel-replay-assets.mjs';
import { runReplay } from '../lib/channel-replay-browser.mjs';
import { PUSH_SCRIPT, SHELL_FILES } from '../lib/channel-docker-files.mjs';
import { catalogFor, describeBytes, shellSummary } from './channel-replay-fixture.mjs';

async function buildFixture(scratch) {
  const legacy = join(scratch, 'rc2.html');
  await writeFile(legacy, '<!doctype html><title>RC.2 fixture</title>');
  const files = new Map();
  const indices = new Map();
  for (const id of [1, 2]) {
    const out = join(scratch, `fixture-${id}`);
    const { indexSha256 } = await buildChannel([String(id), out, legacy]);
    const version = join(out, 'versions', String(id));
    const index = await readFile(join(version, 'index.json'));
    indices.set(id, indexSha256);
    files.set(`/versions/${id}/index.json`, index);
    for (const { path } of JSON.parse(index).files) files.set(`/versions/${id}/${path}`, await readFile(join(version, path)));
    if (id === 1) for (const name of [...SHELL_FILES, PUSH_SCRIPT]) {
      files.set(name === 'index.html' ? '/app' : `/${name}`, await readFile(join(out, 'shell', name)));
    }
  }
  const catalog = catalogFor(indices);
  const original = { ...catalog.channels.stable[0], pwa: 2, sha: '2'.repeat(40) };
  catalog.channels.stable[0].version = '1.0.1';
  catalog.channels.stable.push(original);
  catalog.downloads[0].sha = original.sha;
  return { files, shell: shellSummary(files, true), catalog };
}

async function collectFromLoopback(fixture) {
  const server = createServer((req, res) => {
    const body = fixture.files.get(req.url);
    if (!body) res.writeHead(404).end();
    else res.writeHead(200, { 'content-length': body.length }).end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = replayReader((url, options) => request(`http://127.0.0.1:${server.address().port}${url.pathname}`, { ...options, agent: false }));
  try { return await collectReplay(fixture, client); }
  finally {
    client.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
}

function oldWrongLinks(fixture) {
  const files = new Map(fixture.files);
  const catalog = structuredClone(fixture.catalog);
  const base = '/versions/1/';
  const index = JSON.parse(files.get(`${base}index.json`));
  let changed = false;
  for (const row of index.files) {
    if (!row.path.endsWith('.js')) continue;
    const url = base + row.path;
    const bytes = files.get(url);
    const bad = Buffer.from(bytes.toString().replaceAll('pi-air-host-${', 'pi-air-invalid-host-${'));
    if (bad.equals(bytes)) continue;
    changed = true;
    files.set(url, bad);
    Object.assign(row, describeBytes(bad));
  }
  assert(changed, '缺少用于模拟历史链接错误的真实下载逻辑');
  const indexBytes = Buffer.from(JSON.stringify(index));
  files.set(`${base}index.json`, indexBytes);
  catalog.builds.pwa[0].indexSha256 = describeBytes(indexBytes).sha256;
  return { ...fixture, catalog, files };
}

test('真实 PWA 回放默认 Stable、保留选择、设置切版与 RC.2 迁移；拒绝摘要正确但链接错误的构建',
  { timeout: 180_000 }, async t => {
    const scratch = await mkdtemp(join(await realpath(tmpdir()), 'pi-air-replay-test-'));
    t.after(() => rm(scratch, { force: true, recursive: true }));
    const fixture = await buildFixture(scratch);
    const good = await collectFromLoopback(fixture);
    const replay = (material, repo) => runReplay({ ...material, repo, scratch });
    assert.deepEqual(await replay(good, RELEASE_REPO), { legacyLinks: false });
    if (RELEASE_REPO === 'yefengr/pi-deck') {
      assert.deepEqual(await replay(good, 'yefengr/pi-air'), { legacyLinks: true });
    }
    const bad = await collectFromLoopback(oldWrongLinks(fixture));
    await assert.rejects(replay(bad, 'yefengr/pi-air'), /下载显示的文件名不符/);

    // Worker 请求可绕过 Playwright 页面路由，仍须被回环代理拦截，不能直达另一监听端口。
    let contacts = 0;
    const sentinel = createServer((_req, res) => { contacts++; res.end(); });
    await new Promise(resolve => sentinel.listen(0, '127.0.0.1', resolve));
    try {
      const files = new Map(fixture.files);
      const script = files.get('/sw.js');
      const target = `http://127.0.0.1:${sentinel.address().port}/probe`;
      files.set('/sw.js', Buffer.concat([script, Buffer.from(`\nself.addEventListener('activate', e => e.waitUntil(fetch('${target}', { mode: 'no-cors' }).catch(() => {})));`)]));
      const blocked = await collectFromLoopback({ ...fixture, files, shell: shellSummary(files, true) });
      await assert.rejects(replay(blocked, RELEASE_REPO), /未授权的网络请求/);
      assert.equal(contacts, 0, '浏览器不得绕过回环代理连到其他端口');
    } finally { await new Promise(resolve => sentinel.close(resolve)); }
  });
