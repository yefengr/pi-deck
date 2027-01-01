import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, setGlobalProxyFromEnv } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { CONTROL_VERSION } from '@pi-air/protocol/control';
import { decodeOuter, encodeOuter, LIMITS, PROTOCOL_VERSION } from '@pi-air/protocol/outer';
import { encodeClientFrameV2, PROTOCOL_VERSION_V2 as SESSION_VERSION } from '@pi-air/protocol/session';
import { readRelayProxy } from '../dist/daemon/environment.js';
import { executeLocal } from '../dist/daemon/local.js';
import { serveLocal, tryLocal } from '../dist/daemon/local-socket.js';
import { RelayLink } from '../dist/daemon/relay.js';
import { Store } from '../dist/daemon/store.js';

const HOST_BUILD = 34;
const CATALOG = '/releases/catalog.json';
const REFRESH = 300_000;
const digest = 'a'.repeat(64);
const artifact = { sha256: digest, bytes: 10 };
const architectures = { arm64: artifact, x64: artifact };

function catalog(generation, { preview = [], stable = [] } = {}) {
  const channels = { preview: [], stable: [] };
  const builds = { relay: [], pwa: [], host: [] };
  const downloads = [];
  for (const [channel, records] of Object.entries({ preview, stable })) {
    for (const [index, [id, outer = PROTOCOL_VERSION]] of records.entries()) {
      const base = { id, input: digest, outer };
      const peer = { ...base, control: CONTROL_VERSION, session: SESSION_VERSION };
      builds.relay.push({ ...base, imageSha256: digest });
      builds.pwa.push({ ...peer, cache: 1, indexSha256: digest });
      builds.host.push({ ...peer, data: 2, payloads: architectures });
      const version = channel === 'preview' ? `1.0.0-rc.${records.length - index}` : `1.0.${records.length - index}`;
      const sha = 'b'.repeat(40);
      channels[channel].push({ version, sha, pwa: id, relay: id, host: id });
      downloads.push({ channel, host: id, version, sha, ...architectures });
    }
  }
  return JSON.stringify({ schema: 1, generation, channels, builds, downloads });
}

async function waitFor(check, label) {
  const deadline = performance.now() + 3_000;
  do {
    if (check()) return;
    // 使用不受测试 MockTimers 影响的短等待。
    await new Promise(resolve => setImmediate(resolve));
  } while (performance.now() < deadline);
  assert.fail(label);
}

async function serverFixture(t) {
  const requests = [];
  const registrations = [];
  const connections = [];
  const ws = new WebSocketServer({ noServer: true });
  const sockets = new Set();
  const responses = {
    catalog: (_req, res) => res.writeHead(503).end(),
    health: (_req, res) => res.end('OK'),
  };
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === CATALOG) responses.catalog(req, res);
    else if (/^\/relay\/[1-9][0-9]*\/health$/.test(req.url)) responses.health(req, res);
    else res.writeHead(404).end();
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket, head) => {
    if (!/^\/relay\/[1-9][0-9]*\/$/.test(req.url)) return socket.destroy();
    ws.handleUpgrade(req, socket, head, client => {
      const connection = { path: req.url, client, frames: [] };
      connections.push(connection);
      client.on('message', data => {
        const frame = decodeOuter('hostToRelay', data.toString());
        connection.frames.push(frame);
        if (frame.type === 'hello') {
          client.send(encodeOuter('relayToHost', { type: 'challenge', nonce: randomBytes(32).toString('base64') }));
        } else if (frame.type === 'device_snapshot') {
          const { control_runtime_id, acl_revision, control_version, session_version, host_build } = frame;
          registrations.push({ ...connection, control_runtime_id, control_version, session_version, host_build });
          client.send(encodeOuter('relayToHost', { type: 'device_snapshot_ack', control_runtime_id, acl_revision, accepted: true }));
        }
      });
    });
  });
  t.after(() => new Promise(resolve => {
    for (const client of ws.clients) client.terminate();
    for (const socket of sockets) socket.destroy();
    ws.close();
    server.close(resolve);
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    server, site: `http://127.0.0.1:${port}`, responses, requests, registrations, connections,
    publish: (generation, channels) => { responses.catalog = (_req, res) => res.end(catalog(generation, channels)); },
  };
}

function world(t, site, channel = 'preview') {
  const product = mkdtempSync(join(realpathSync('/tmp'), 'air-rt-'));
  const agentDir = join(product, 'agent');
  const root = join(product, 'host');
  mkdirSync(agentDir, { mode: 0o700 });
  const store = Store.init(root);
  const ctx = { store: { root, privateKey: store.privateKey, state: structuredClone(store.state), onProjectsChanged() {} },
    agentDir, unavailableProjects: new Set(), accepting: () => true };
  const manifest = { schema: 1, site, channel, build: HOST_BUILD, data: 2, files: digest, arch: process.arch };
  const links = new Set();
  t.after(() => {
    for (const link of links) link.close();
    store.close();
    rmSync(product, { recursive: true, force: true });
  });
  const cache = join(root, 'relay-route.json');
  return {
    ctx, root, cache,
    link() {
      const link = new RelayLink(manifest, ctx, readRelayProxy(root));
      links.add(link);
      return link;
    },
    record(generation, id, fields = {}) {
      return { site, channel, outer: PROTOCOL_VERSION, generation, url: id === null ? null : `${site.replace('http:', 'ws:')}/relay/${id}/`, ...fields };
    },
  };
}

function mockTime(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(Math, 'random', () => 0.5);
}

async function ping(client) {
  const pong = once(client, 'pong');
  client.ping();
  await pong;
}

async function advanceWhileOnline(t, client, duration = REFRESH) {
  for (let left = duration; left > 0;) {
    const step = Math.min(left, LIMITS.heartbeatMs);
    t.mock.timers.tick(step);
    await ping(client);
    left -= step;
  }
}

test('冷启动目录不可用仍服务私有 socket，重试只选本渠道最新兼容的路由', { timeout: 10_000 }, async (t) => {
  const site = await serverFixture(t);
  const w = world(t, site.site);
  const link = w.link();
  const service = await serveLocal(w.root, cmd => executeLocal(w.ctx, cmd, link));
  t.after(() => service.close());
  mockTime(t);
  link.start();
  link.start();
  const status = (await tryLocal(w.root, { command: 'status' })).result;
  assert.deepEqual(status, { relay_online: false, host_running: true, state_format: 2, acl_revision: 0, active_workers: 0,
    unknown_slots: 0, registered_slots: 0, host_build: HOST_BUILD, relay_supported: null });
  assert.throws(() => link.createOffer(), { code: 'relay_offline' });
  await waitFor(() => !link.routeSelection.running, '目录失败已结算');
  assert.deepEqual(site.requests, [CATALOG]);
  assert.equal(site.connections.length, 0);
  assert.equal(existsSync(w.cache), false);
  site.publish(4, { preview: [[80, PROTOCOL_VERSION + 1], [6], [99]], stable: [[101]] });
  t.mock.timers.tick(749);
  assert.deepEqual(site.requests, [CATALOG]);
  t.mock.timers.tick(1);
  await waitFor(() => link.ready, '兼容路由已上线');
  assert.deepEqual(site.requests, [CATALOG, CATALOG, '/relay/6/health']);
  assert.deepEqual(site.registrations.map(({ path, control_version, session_version, host_build }) => ({ path, control_version, session_version, host_build })), [
    { path: '/relay/6/', control_version: CONTROL_VERSION, session_version: SESSION_VERSION, host_build: HOST_BUILD },
  ]);
  assert.deepEqual(JSON.parse(readFileSync(w.cache)), w.record(4, 6));
  assert.equal(lstatSync(w.cache).mode & 0o7777, 0o600);
});

test('缓存暂时不可写不妨碍连接，权限恢复后同一目录代次重试落盘且不重连', async t => {
  const site = await serverFixture(t);
  const w = world(t, site.site);
  writeFileSync(w.cache, 'untrusted');
  chmodSync(w.cache, 0o644);
  const link = w.link();
  mockTime(t);
  site.publish(9, { preview: [[6]] });
  link.start();
  await waitFor(() => link.ready, '在线目录仍然可用');
  assert.equal(readFileSync(w.cache, 'utf8'), 'untrusted');
  chmodSync(w.cache, 0o600);
  await advanceWhileOnline(t, site.registrations[0].client);
  await waitFor(() => readFileSync(w.cache, 'utf8') !== 'untrusted', '同一代次补写缓存');
  assert.deepEqual(JSON.parse(readFileSync(w.cache)), w.record(9, 6));
  assert.equal(site.connections.length, 1);
  assert.deepEqual(site.requests, [CATALOG, '/relay/6/health', CATALOG]);
});

test('换代前等健康探测，废止旧定向输出与订阅但保留已准入工作，不接受低代或同代改写', { timeout: 15_000 }, async (t) => {
  const site = await serverFixture(t);
  const w = world(t, site.site);
  const state = w.ctx.store.state;
  const slot = { slot_id: randomUUID(), runtime_instance_id: randomUUID(), state: 'running' };
  state.slots.push(slot);
  state.owners.push({ publicKey: state.deviceId });
  const entered = Promise.withResolvers();
  const work = Promise.withResolvers();
  w.ctx.supervisor = { revoking: () => false, session: (_id, _runtime, task) => { entered.resolve(task); return work.promise; } };
  const link = w.link();
  mockTime(t);
  site.publish(8, { preview: [[21]] });
  link.start();
  await waitFor(() => link.ready, '原路由 ready');
  const first = site.registrations[0];
  const offer = link.createOffer();
  assert.equal(offer.code.length, 8);

  site.responses.health = (_req, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<html>fallback</html>');
  site.publish(9, { preview: [[15]] });
  await advanceWhileOnline(t, first.client);
  await waitFor(() => link.routeSelection.failures === 1, '拒绝 200 HTML 假健康页');
  assert.equal(link.ready, true);
  assert.equal(site.connections.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(w.cache)), w.record(8, 21));

  let health;
  site.responses.health = (_req, response) => { health = response; };
  t.mock.timers.tick(750);
  await waitFor(() => health !== undefined, '候选再次健康探测进行中');
  assert.equal(link.ready, true);
  assert.equal(site.connections.length, 1);
  const ct = Buffer.from(encodeClientFrameV2({ type: 'session_hello', protocol_version: SESSION_VERSION,
    id: randomUUID(), channel_id: 'old-channel', tool_details: 1 })).toString('base64');
  first.client.send(encodeOuter('relayToHost', { type: 'route', device_id: state.deviceId, purpose: 'session',
    target: { kind: 'session', endpoint_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id },
    route_id: randomUUID(), delivery_id: randomUUID(), source_owner_id: state.deviceId, traffic_class: 'normal', ct }));
  const task = await entered.promise;
  const pending = task.onOutput('e30=');
  await waitFor(() => first.frames.some(frame => frame.type === 'route'), '旧代定向输出等待 ACK');
  health.end('OK');
  await waitFor(() => link.ready && site.registrations.length === 2, '新路由完成重新握手');
  const second = site.registrations[1];
  assert.equal(first.client.readyState, first.client.CLOSED);
  assert.notEqual(second.control_runtime_id, first.control_runtime_id);
  assert.equal(second.path, '/relay/15/');
  assert.equal(await pending, false);
  assert.equal(await task.onOutput('e30='), false);
  assert.equal(await link.pushSession(slot.slot_id, slot.runtime_instance_id, state.deviceId, 'e30='), false);
  assert.equal(link.offer, undefined);
  work.resolve('e30=');
  await ping(second.client);
  assert.ok(second.frames.every(frame => frame.type !== 'route'));
  assert.deepEqual(JSON.parse(readFileSync(w.cache)), w.record(9, 15));

  site.publish(8, { preview: [[21]] });
  await advanceWhileOnline(t, second.client);
  await waitFor(() => !link.routeSelection.running && link.routeSelection.failures === 1, '低代拒绝');
  site.publish(9, { preview: [[12]] });
  t.mock.timers.tick(750);
  await waitFor(() => !link.routeSelection.running && link.routeSelection.failures === 2, '同代冲突拒绝');
  assert.equal(site.connections.length, 2);
  assert.deepEqual(JSON.parse(readFileSync(w.cache)), w.record(9, 15));

  site.publish(10, { preview: [[16, PROTOCOL_VERSION + 1]], stable: [[20]] });
  t.mock.timers.tick(1500);
  await waitFor(() => !link.ready && second.client.readyState === second.client.CLOSED, '不支持时释放旧连接');
  assert.deepEqual(link.managedStatus, { host_build: HOST_BUILD, relay_supported: false });
  assert.deepEqual(JSON.parse(readFileSync(w.cache)), w.record(10, null));
  assert.equal(state.slots[0].runtime_instance_id, slot.runtime_instance_id);
});

test('失联只回用经过校验的本渠道记录；错误站点、协议、路径、权限和明确不支持均不连', { timeout: 10_000 }, async (t) => {
  const site = await serverFixture(t);
  const w = world(t, site.site);
  for (const fields of [
    { channel: 'stable' }, { outer: PROTOCOL_VERSION + 1 }, { site: 'http://127.0.0.1:9' }, { generation: 0 },
    { url: `${site.site.replace('http:', 'ws:')}/relay/17/?` }, { url: `${site.site.replace('http:', 'ws:')}/relay/017/` },
    { url: `${site.site.replace('http:', 'ws:')}/evil/../relay/17/` }, { url: 'ws://127.0.0.1:9/relay/17/' },
    { url: null, extra: true },
  ]) {
    writeFileSync(w.cache, JSON.stringify(w.record(5, 17, fields)), { mode: 0o600 });
    const link = w.link();
    link.start();
    await waitFor(() => !link.routeSelection.running, '错误记录未采用');
    assert.deepEqual(link.managedStatus, { host_build: HOST_BUILD, relay_supported: null });
    assert.equal(site.connections.length, 0);
    link.close();
  }
  writeFileSync(w.cache, JSON.stringify(w.record(5, 17)));
  chmodSync(w.cache, 0o644);
  const wrongMode = w.link();
  assert.equal(wrongMode.managedStatus.relay_supported, null);
  wrongMode.close();
  chmodSync(w.cache, 0o600);
  const fallback = w.link();
  fallback.start();
  await waitFor(() => fallback.ready, '同渠道缓存回连');
  assert.deepEqual(site.registrations.map(({ path }) => path), ['/relay/17/']);
  fallback.close();
  writeFileSync(w.cache, JSON.stringify(w.record(6, null)));
  const unsupported = w.link();
  unsupported.start();
  await waitFor(() => !unsupported.routeSelection.running, '明确无支持缓存与目录失败结算');
  assert.equal(unsupported.managedStatus.relay_supported, false);
  assert.equal(site.connections.length, 1);
});

test('拒绝目录和健康重定向、超大响应和挂起请求，不把连接故障标为协议不支持', { timeout: 12_000 }, async (t) => {
  const site = await serverFixture(t);
  const w = world(t, site.site);
  const link = w.link();
  mockTime(t);
  site.responses.catalog = (_req, res) => res.writeHead(302, { Location: '/redirected-catalog' }).end();
  link.start();
  await waitFor(() => link.routeSelection.failures === 1, '拒绝目录重定向');
  site.responses.catalog = (_req, res) => { res.write('X'.repeat(128 * 1024)); res.end('X'); };
  t.mock.timers.tick(750);
  await waitFor(() => link.routeSelection.failures === 2, '拒绝超大目录');
  site.publish(2, { preview: [[7]] });
  site.responses.health = (_req, res) => res.writeHead(302, { Location: '/redirected-health' }).end();
  t.mock.timers.tick(1500);
  await waitFor(() => link.routeSelection.failures === 3, '拒绝健康重定向');
  assert.equal(link.managedStatus.relay_supported, true);
  assert.equal(link.ready, false);
  assert.equal(existsSync(w.cache), false);
  let closed = false;
  site.responses.health = (_req, res) => { res.on('close', () => { closed = true; }); res.write('O'); };
  t.mock.timers.tick(3000);
  // AbortSignal.timeout 使用实际时间；连续收到数据也不会无限延长总期限。
  await delay(5200);
  await waitFor(() => link.routeSelection.failures === 4 && closed, '总期限会中止挂起响应');
  assert.deepEqual(site.requests, [CATALOG, CATALOG, CATALOG, '/relay/7/health', CATALOG, '/relay/7/health']);
  assert.equal(site.connections.length, 0);
});

test('目录、健康探测和 WS 共用已配置 relay 代理，忽略 Node 全局代理', { timeout: 10_000 }, async (t) => {
  const site = await serverFixture(t);
  const w = world(t, site.site);
  site.publish(1, { preview: [[4]] });
  const seen = [];
  // 本地转发测试只接受指定目标，不向外访问。
  const proxy = createServer((req, res) => {
    const url = new URL(req.url);
    seen.push(url.href);
    assert.equal(url.origin, site.site);
    res.end(url.pathname === CATALOG ? catalog(1, { preview: [[4]] }) : 'OK');
  });
  proxy.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url);
    seen.push(url.href);
    assert.equal(url.origin, site.site);
    req.url = url.pathname;
    site.server.emit('upgrade', req, socket, head);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const restore = setGlobalProxyFromEnv({ HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl });
  t.after(restore);
  const direct = w.link();
  direct.start();
  await waitFor(() => direct.ready, '终端代理不参与');
  assert.deepEqual(seen, []);
  direct.close();
  rmSync(w.cache);
  writeFileSync(join(w.root, 'settings.json'), JSON.stringify({ relay: { httpProxy: proxyUrl } }), { mode: 0o600 });
  const proxied = w.link();
  proxied.start();
  await waitFor(() => proxied.ready, '显式代理上的三类请求均成功');
  assert.deepEqual(seen, [CATALOG, '/relay/4/health', '/relay/4/'].map(path => `${site.site}${path}`));
  proxied.close();
});
