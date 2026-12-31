import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { createServer as createTlsServer } from 'node:tls';
import { Client, control, eventually, fixture, pair } from './fixture.mjs';
import { pairAndTalk, talkOnSlot } from './manual/air-smoke.mjs';

const LOOPBACK = '127.0.0.1';
const BAD_PROXY = 'http://127.0.0.1:1';

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((done) => server.close(done));
  });
  return server.address().port;
}

function forward(socket, destinationPort, onConnected = () => {}) {
  const upstream = connect(destinationPort, LOOPBACK, onConnected);
  socket.pipe(upstream).pipe(socket);
  socket.on('error', () => upstream.destroy());
  upstream.on('error', () => socket.destroy());
  socket.once('close', () => upstream.destroy());
  upstream.once('close', () => socket.destroy());
}

async function connectProxy(t, destination, toPort, { accept = true, auth } = {}) {
  const seen = [];
  const server = createServer((_request, response) => response.writeHead(502).end());
  server.on('connect', (request, socket, head) => {
    seen.push({ target: request.url, authorization: request.headers['proxy-authorization'] });
    if (!accept || request.url !== destination || request.headers['proxy-authorization'] !== auth) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      return;
    }
    socket.pause();
    if (head.length) socket.unshift(head);
    forward(socket, toPort, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.resume();
    });
  });
  const port = await listen(t, server);
  return { url: `http://${LOOPBACK}:${port}`, seen };
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });

function setTerminalProxy(f) {
  // 即使 Node 已为前台 Host 启用全局代理，Relay 与 Worker 也不使用它。
  Object.assign(f.world, { HTTP_PROXY: BAD_PROXY, https_proxy: BAD_PROXY, NODE_USE_ENV_PROXY: '1' });
}

async function tlsRelay(t, f) {
  const key = join(f.scratch, 'tls-fixture.key');
  const cert = join(f.scratch, 'tls-fixture.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', '/CN=localhost', '-addext', `subjectAltName=IP:${LOOPBACK}`], { stdio: 'ignore', timeout: 10_000 });
  f.world.NODE_EXTRA_CA_CERTS = cert;
  const tls = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) });
  tls.on('secureConnection', (socket) => forward(socket, f.server.port));
  return listen(t, tls);
}

test('Pi 全局 httpProxy 用于独立新建与恢复的 Worker，Relay 保持直连', { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const base = new URL(readJson(join(f.agentDir, 'models.json')).providers.fixture.baseUrl);
  const proxy = await connectProxy(t, base.host, Number(base.port));
  const settings = join(f.agentDir, 'settings.json');
  writeJson(settings, { ...readJson(settings), httpProxy: proxy.url });
  const projectSettings = join(f.project, '.pi');
  mkdirSync(projectSettings);
  writeJson(join(projectSettings, 'settings.json'), { httpProxy: BAD_PROXY });
  setTerminalProxy(f);
  f.world.NO_PROXY = LOOPBACK;
  await f.host();
  const { who, generation, slot } = await pairAndTalk(f, f.server.port);
  const owner = await Client.connect(f.server.port, 'owner', who);
  try {
    const { slot: next } = await control(owner, f, generation, 'start_slot', { project_id: slot.project_id });
    assert.notEqual(next.slot_id, slot.slot_id);
    assert.notEqual(next.runtime_instance_id, slot.runtime_instance_id);
    assert.notEqual(next.session_id, slot.session_id);
    await talkOnSlot(owner, f, next);
    await control(owner, f, generation, 'stop_slot', { slot_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id });
    const { slot: resumed } = await control(owner, f, generation, 'resume_slot', { slot_id: slot.slot_id, session_id: slot.session_id });
    assert.equal(resumed.session_id, slot.session_id);
    await talkOnSlot(owner, f, resumed);
    assert.equal((await f.cli('ps')).find((item) => item.slot_id === next.slot_id).runtime_instance_id, next.runtime_instance_id);
  } finally { await owner.close(); }
  assert.equal(f.inputs.length, 3);
  assert.ok(proxy.seen.length > 0);
  assert.ok(proxy.seen.every(({ target }) => target === base.host));
});

test('登录 Shell 提供模型 Key 和认证代理，冷预览不会采集', { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const models = join(f.agentDir, 'models.json');
  const config = readJson(models);
  const base = new URL(config.providers.fixture.baseUrl);
  config.providers.fixture.apiKey = '$AIR_PROXY_FIXTURE_KEY';
  writeJson(models, config);
  const authFile = join(f.agentDir, 'auth.json');
  writeJson(authFile, {});
  const user = 'air-fixture';
  const password = 'dummy@only';
  const auth = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  const proxy = await connectProxy(t, base.host, Number(base.port), { auth });
  const url = new URL(proxy.url);
  url.username = user;
  url.password = password;
  const marker = join(f.world.HOME, 'shell-init.log');
  appendFileSync(join(f.world.HOME, process.platform === 'darwin' ? '.zshrc' : '.bash_profile'), `\necho loaded >> "$HOME/shell-init.log"\n` +
    `export HTTP_PROXY='${url.href}' AIR_PROXY_FIXTURE_KEY='isolated-proxy-model-key'\n`);
  await f.host();
  await pairAndTalk(f, f.server.port, { beforeStart: async (request) => {
    const models = await request('list_project_models');
    assert.ok(Array.isArray(models.items));
    assert.ok(!models.items.some(({ provider }) => provider === 'fixture'));
    assert.equal(existsSync(marker), false);
    assert.deepEqual(proxy.seen, []);
  } });
  assert.equal(readFileSync(marker, 'utf8'), 'loaded\n');
  assert.deepEqual(proxy.seen, [{ target: base.host, authorization: auth }]);
  assert.deepEqual(readJson(authFile), {});
});

test('登录 Shell 的 no_proxy 可绕开 Pi 全局补缺的代理', { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const base = new URL(readJson(join(f.agentDir, 'models.json')).providers.fixture.baseUrl);
  const proxy = await connectProxy(t, base.host, Number(base.port), { accept: false });
  const settings = join(f.agentDir, 'settings.json');
  writeJson(settings, { ...readJson(settings), httpProxy: proxy.url });
  appendFileSync(join(f.world.HOME, process.platform === 'darwin' ? '.zshrc' : '.bash_profile'), `\nexport no_proxy='${base.host}'\n`);
  await f.host();
  await pairAndTalk(f, f.server.port);
  assert.deepEqual(proxy.seen, []);
});

test('非法的 Pi 全局代理使 Worker 启动失败，不静默切到直连', { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const settings = join(f.agentDir, 'settings.json');
  writeJson(settings, { ...readJson(settings), httpProxy: 'socks5://127.0.0.1:9' });
  const { project_id } = await f.cli('project', 'add', f.project);
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  try {
    const { generation } = await pair(f, owner);
    assert.deepEqual(await control(owner, f, generation, 'start_slot', { project_id }), { error: 'runtime_error' });
    assert.equal((await f.cli('status')).active_workers, 0);
    assert.equal(f.inputs.length, 0);
  } finally { await owner.close(); }
});

test('Air Relay 代理用于认证的 WSS CONNECT，Worker 未配置 Pi 代理时直连模型', { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const port = await tlsRelay(t, f);
  const endpoint = `${LOOPBACK}:${port}`;
  const credentials = 'air-fixture:dummy-only';
  const auth = `Basic ${Buffer.from(credentials).toString('base64')}`;
  const proxy = await connectProxy(t, endpoint, port, { auth });
  const settings = join(f.root, 'settings.json');
  writeJson(settings, { relay: { httpProxy: proxy.url.replace('://', `://${credentials}@`) } });
  setTerminalProxy(f);
  f.world.NO_PROXY = '*';
  await f.host(`wss://${endpoint}`);
  await pairAndTalk(f, f.server.port);
  assert.deepEqual(proxy.seen, [{ target: endpoint, authorization: auth }]);
});

test('本地明文 Relay 的 WebSocket Upgrade 也走 Air 代理', { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const expected = `http://${LOOPBACK}:${f.server.port}/`;
  const seen = [];
  const server = createServer();
  server.on('upgrade', (request, socket, head) => {
    seen.push(request.url);
    if (request.url !== expected) { socket.destroy(); return; }
    const headers = [];
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      headers.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
    }
    const upgrade = Buffer.from(`GET / HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`);
    socket.unshift(Buffer.concat([upgrade, head]));
    forward(socket, f.server.port);
  });
  const port = await listen(t, server);
  writeJson(join(f.root, 'settings.json'), { relay: { httpProxy: `http://${LOOPBACK}:${port}` } });
  await f.host();
  await pairAndTalk(f, f.server.port);
  assert.deepEqual(seen, [expected]);
});

test('Relay 代理拒绝 CONNECT 时不回落直连', { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const direct = [];
  const targetPort = await listen(t, createTcpServer((socket) => { direct.push(true); socket.destroy(); }));
  const endpoint = `${LOOPBACK}:${targetPort}`;
  const proxy = await connectProxy(t, endpoint, targetPort, { accept: false });
  writeJson(join(f.root, 'settings.json'), { relay: { httpProxy: proxy.url } });
  await f.host(`wss://${endpoint}`);
  await eventually(() => proxy.seen.length >= 2);
  assert.equal((await f.cli('status')).relay_online, false);
  assert.deepEqual(direct, []);
});

test('Air settings 必须是私有文件且代理限 HTTP(S)、拒绝 Worker 覆盖项', async (t) => {
  const f = await fixture(t);
  const settings = join(f.root, 'settings.json');
  const source = join(f.scratch, 'settings-source.json');
  const run = ['run', '--relay', `ws://${LOOPBACK}:${f.server.port}`];
  for (const invalid of [{ relay: { httpProxy: 'socks5://127.0.0.1:9' } }, { worker: { httpProxy: BAD_PROXY } }]) {
    writeJson(settings, invalid);
    await f.rejected('invalid_host_settings', ...run);
  }
  writeJson(settings, {});
  chmodSync(settings, 0o644);
  await f.rejected('invalid_host_settings', ...run);
  writeJson(source, {});
  unlinkSync(settings);
  symlinkSync(source, settings);
  await f.rejected('invalid_host_settings', ...run);
});
