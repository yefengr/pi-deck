import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, rename, symlink, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { channelNginx } from '../lib/channel-nginx.mjs';

// 显式传入待验镜像；开发时也可仅用本地基础镜像验证路由。
const NGINX_IMAGE = process.argv[2] || 'nginxinc/nginx-unprivileged:1.28-alpine';
const NODE_IMAGE = 'node:24.22.3-alpine';
const OLD_DOWNLOAD_PATHS = ['/downloads/4/preview/arm64.zip', '/downloads/4/stable/x64.zip'];
const name = `pi-air-m7-nginx-${randomUUID()}`;
const tempRoot = fileURLToPath(new URL('../../.pi/tmp/m7-nginx/', import.meta.url));
const containers = [];
let temp;
let network;

// 按 Relay 的根路径接 Upgrade，仅使用内置模块模拟真实握手和服务端帧。
const relayCode = `
const { createServer } = require('node:http');
const { createHash } = require('node:crypto');
const id = process.argv[1];
const server = createServer((req, res) => {
  if (req.url !== '/health' || req.headers.upgrade) { res.writeHead(404).end(); return; }
  res.end(id + ' ' + req.url);
});
server.on('upgrade', (req, socket) => {
  if (req.url !== '/') { socket.end('HTTP/1.1 404 Not Found\\r\\n\\r\\n'); return; }
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
  let n = 0;
  const timer = setInterval(() => {
    const bytes = Buffer.from(id + ' ' + req.url + ' ' + ++n);
    socket.write(Buffer.concat([Buffer.from([0x81, bytes.length]), bytes]));
  }, 100);
  socket.on('data', (frame) => { if ((frame[0] & 15) === 8) socket.end(Buffer.from([0x88, 0])); });
  socket.once('close', () => clearInterval(timer));
  socket.on('error', () => socket.destroy());
});
server.listen(3000, '0.0.0.0');
`;

function docker(...args) {
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 30_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `docker ${args.slice(0, 2).join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function createContainer(suffix, options, image, ...command) {
  const id = docker('create', '--pull=never', '--name', `${name}-${suffix}`, ...options, image, ...command);
  containers.push(id);
  return id;
}

async function fixture(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
}

async function setPointer(site, target) {
  const next = join(site, 'current.next');
  await symlink(target, next);
  await rename(next, join(site, 'current'));
}

async function makeSite(site) {
  for (const generation of [1, 2, 3, 4]) {
    const root = join(site, 'generations', String(generation));
    const shell = generation % 2 ? 1 : 2;
    await fixture(join(root, 'shell/index.html'), `<html>shell ${shell}</html>`);
    await fixture(join(root, 'shell/sw.js'), `// sw ${shell}`);
    await fixture(join(root, 'shell/manifest.webmanifest'), JSON.stringify({ name: `shell ${shell}` }));
    if (shell === 2) await fixture(join(root, 'shell/air-push.js'), '// push 2');
    for (const icon of ['app-icon-192.png', 'app-icon-512.png', 'apple-touch-icon.png', 'icon.svg', 'logo.svg']) {
      await fixture(join(root, 'shell', icon), `${icon} ${shell}`);
    }
    await fixture(join(root, 'catalog.json'), JSON.stringify({ generation }));
  }
  await setPointer(site, 'generations/1');
  for (const [path, content] of [
    ['versions/7/index.html', '<html>version 7</html>'], ['versions/7/index.json', '{"id":7}'],
    ['versions/7/assets/module-A_1.js', '// immutable'], ['versions/7/assets/nested/main.css', '/* immutable */'],
    ['versions/7/assets/ui-regular.H7-A.woff2', 'font'], ['versions/7/assets/entry-A.mjs', '// module'],
    ['versions/7/icon.svg', 'version icon'], ['assets/rc2.js', '// rc.2'], ['startup/dark-1125x2436.png', 'rc.2 startup'],
  ]) await fixture(join(site, path), content);
  // 旧白名单曾允许这些地址，故意种下普通文件，避免用文件缺失造成的 404 误判。
  for (const path of [
    'private.json', '.env', 'versions/7/.env', 'versions/7/private.json', 'versions/7/install.sh',
    'versions/7/assets/module-A_1.js.map', 'versions/7/assets/.private/token.js', 'assets/.env',
    'assets/rc2.js.MAP', 'downloads/4/beta/x64.zip', 'versions/07/index.html', 'app.html', 'versions/7/air-push.js',
    ...OLD_DOWNLOAD_PATHS.map(path => path.slice(1)),
  ]) await fixture(join(site, path), 'MUST NOT BE PUBLIC');
  await symlink('../../../private.json', join(site, 'versions/7/assets/linked.json'));
}

async function fetchText(origin, path, expectedStatus = 200, options = {}) {
  const response = await fetch(origin + path, { signal: AbortSignal.timeout(6_000), ...options });
  const text = await response.text();
  assert.equal(response.status, expectedStatus, `${path}: ${text}`);
  return { text, headers: response.headers };
}

async function waitUntil(check) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await delay(100);
    }
  }
}

async function checkPushRoutes(origin, present) {
  const script = await fetchText(origin, '/air-push.js', present ? 200 : 404, { redirect: 'manual' });
  assert.equal(script.headers.get('cache-control'), 'no-cache');
  assert.equal(script.headers.get('service-worker-allowed'), present ? '/app/_push/' : null);
  assert.equal(script.headers.get('content-type'), present ? 'application/javascript' : 'text/plain');
  if (present) assert.equal(script.text, '// push 2');
  else assert.doesNotMatch(script.text, /<html>/i);
  for (const path of ['/app/_push', '/app/_push/', '/app/_push/probe/settings', '/app/%5fpush%2Fprobe/settings']) {
    const { text } = await fetchText(origin, path, 404, { redirect: 'manual' });
    assert.doesNotMatch(text, /shell [123]/);
  }
  const media = await fetchText(origin, '/_air_media/v1/probe', 404, { redirect: 'manual' });
  assert.equal(media.headers.get('cache-control'), 'no-store');
  await fetchText(origin, '/versions/7/air-push.js', 404, { redirect: 'manual' });
}

async function staticSmoke(origin) {
  for (const path of ['/app', '/app/', '/app/settings/a/b?nav=1']) {
    const page = await fetchText(origin, path);
    assert.equal(page.text, '<html>shell 1</html>');
    assert.match(page.headers.get('content-type'), /^text\/html\b/);
    assert.equal(page.headers.get('cache-control'), 'no-cache');
  }
  for (const [path, type, text] of [
    ['/releases/catalog.json', 'application/json', '{"generation":1}'],
    ['/sw.js', 'application/javascript', '// sw 1'],
    ['/manifest.webmanifest', 'application/manifest+json', '{"name":"shell 1"}'],
    ['/versions/7/index.json', 'application/json', '{"id":7}'],
    ['/versions/7/index.html', 'text/html', '<html>version 7</html>'],
    ['/versions/7/assets/module-A_1.js', 'application/javascript', '// immutable'],
    ['/versions/7/assets/nested/main.css', 'text/css', '/* immutable */'],
    ['/versions/7/assets/ui-regular.H7-A.woff2', 'font/woff2', 'font'],
    ['/versions/7/assets/entry-A.mjs', 'application/javascript', '// module'],
    ['/versions/7/icon.svg', 'image/svg+xml', 'version icon'],
    ['/assets/rc2.js', 'application/javascript', '// rc.2'],
    ['/startup/dark-1125x2436.png', 'image/png', 'rc.2 startup'],
  ]) {
    const result = await fetchText(origin, path);
    assert.equal(result.text, text, path);
    assert.equal(result.headers.get('content-type'), type, path);
  }
  assert.equal((await fetchText(origin, '/releases/catalog.json')).headers.get('cache-control'), 'no-store');
  for (const icon of ['app-icon-192.png', 'app-icon-512.png', 'apple-touch-icon.png', 'icon.svg', 'logo.svg']) {
    assert.equal((await fetchText(origin, `/${icon}`)).text, `${icon} 1`);
  }
  await fetchText(origin, OLD_DOWNLOAD_PATHS[0], 404, { redirect: 'manual', headers: { Range: 'bytes=0-3' } });
  for (const path of [
    '/current', '/current/shell/index.html', '/current/catalog.json', '/generations/1/catalog.json',
    '/index.html', '/app.html', '/private.json', '/.env', '/app/.env', '/app/s.js.map',
    '/versions/', '/versions/7/', '/versions/7/assets/', '/versions/07/index.html', '/versions/8/index.html',
    '/versions/7/%2eenv', '/versions/7/private.json', '/versions/7/assets/linked.json', '/versions/7/install.sh',
    '/versions/7/assets/module-A_1.js.map', '/versions/7/assets/.private/token.js', '/versions/7/assets/missing.js',
    '/assets/.env', '/assets/rc2.js.MAP', '/startup/', '/downloads/4/', '/downloads/4/preview/', '/downloads/4/beta/x64.zip',
    '/downloads/4/preview/x64.zip', ...OLD_DOWNLOAD_PATHS, '/releases/unknown.json', '/relay/11', '/relay/11/health/',
    '/relay/11%2fhealth', '/relay//11/health', '/relay/99/health', '/relay/33/health',
  ]) {
    // 旧下载地址必须直接拒绝；其余路径仍按现有浏览器跟随规则检查最终响应。
    const { text } = await fetchText(origin, path, 404, path.startsWith('/downloads/') ? { redirect: 'manual' } : {});
    assert.doesNotMatch(text, /MUST NOT BE PUBLIC|shell 1|\/srv\/air/, path);
  }
}

async function exerciseSite(origin) {
  await waitUntil(() => fetchText(origin, '/app'));
  await staticSmoke(origin);
  await checkPushRoutes(origin, false);
  for (const build of [11, 22]) {
    await waitUntil(async () => assert.equal((await fetchText(origin, `/relay/${build}/health`)).text, `${build} /health`));
  }
  await fetchText(origin, '/relay/11/health?not-forwarded=1', 400);
  await fetchText(origin, '/relay/11/?not-forwarded=1', 400);

  const wsUrl = `${origin.replace(/^http:/, 'ws:')}/relay/11/`;
  const rejected = new WebSocket(`${wsUrl}?not-forwarded=1`);
  try {
    await once(rejected, 'error', { signal: AbortSignal.timeout(5_000) });
  } finally {
    rejected.close();
  }
  const ws = new WebSocket(wsUrl);
  try {
    const message = async () => {
      const [event] = await once(ws, 'message', { signal: AbortSignal.timeout(5_000) });
      assert.match(event.data, /^11 \/ [1-9][0-9]*$/);
      return Number(event.data.split(' ')[2]);
    };
    const before = await message();
    console.log('reload');
    await waitUntil(async () => assert.equal((await fetchText(origin, '/relay/33/health')).text, '33 /health'));
    assert.ok(await message() > before, '已有 WS 连接应跨 reload 保持并继续传输');
    await fetchText(origin, '/relay/22/health', 502);

    // 所有可变公开入口都随同一个相对软链切换，无需再次 reload。
    console.log('switch');
    await waitUntil(async () => assert.equal((await fetchText(origin, '/releases/catalog.json')).text, '{"generation":2}'));
    assert.equal((await fetchText(origin, '/app/settings')).text, '<html>shell 2</html>');
    assert.equal((await fetchText(origin, '/sw.js')).text, '// sw 2');
    assert.equal((await fetchText(origin, '/manifest.webmanifest')).text, '{"name":"shell 2"}');
    assert.equal((await fetchText(origin, '/icon.svg')).text, 'icon.svg 2');
    assert.equal((await fetchText(origin, '/versions/7/index.html')).text, '<html>version 7</html>');
    await fetchText(origin, OLD_DOWNLOAD_PATHS[1], 404, { redirect: 'manual' });
    await fetchText(origin, '/current/shell/index.html', 404);
    await checkPushRoutes(origin, true);

    console.log('restore');
    await waitUntil(async () => assert.equal((await fetchText(origin, '/releases/catalog.json')).text, '{"generation":3}'));
    assert.equal((await fetchText(origin, '/app/settings')).text, '<html>shell 1</html>');
    await checkPushRoutes(origin, false);
    console.log('upgrade-again');
    await waitUntil(async () => assert.equal((await fetchText(origin, '/releases/catalog.json')).text, '{"generation":4}'));
    await checkPushRoutes(origin, true);
  } finally {
    ws.close();
  }
}

function cleanup() {
  const errors = [];
  for (const id of containers.reverse()) {
    try { docker('rm', '-f', id); } catch (error) { errors.push(error); }
  }
  if (network) {
    try { docker('network', 'rm', network); } catch (error) { errors.push(error); }
  }
  if (temp) {
    try { rmSync(temp, { recursive: true, force: true }); } catch (error) { errors.push(error); }
  }
  if (errors.length) {
    console.error(new AggregateError(errors, '未能清理全部本次冒烟资产'));
    process.exitCode = 1;
  }
}

async function runProbe(nginx, stoppedRelay, site, config) {
  // 共享临时 Nginx 的网络命名空间，通过 loopback 探测，不发布端口或连接公网。
  const probe = join(temp, 'probe');
  for (const file of ['test/channel-nginx-smoke.mjs', 'lib/channel-nginx.mjs', 'lib/channel-docker-files.mjs']) {
    const target = join(probe, file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(new URL(`../${file}`, import.meta.url), target);
  }
  const id = createContainer('probe', [
    '--network', `container:${nginx}`, '--read-only', '--user', 'node',
    '--mount', `type=bind,source=${probe},target=/probe,readonly`,
  ], NODE_IMAGE, 'node', '/probe/test/channel-nginx-smoke.mjs', '--probe');
  const child = spawn('docker', ['start', '-a', id], { stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  const phases = [];
  for await (const line of createInterface({ input: child.stdout })) {
    phases.push(line);
    if (line === 'reload') {
      docker('kill', stoppedRelay);
      await writeFile(join(config, 'next'), channelNginx([11, 22, 33]));
      await rename(join(config, 'next'), join(config, 'default.conf'));
      docker('exec', nginx, 'nginx', '-t');
      docker('exec', nginx, 'nginx', '-s', 'reload');
    } else if (line === 'switch') {
      await setPointer(site, 'generations/2');
    } else if (line === 'restore') {
      await setPointer(site, 'generations/3');
    } else if (line === 'upgrade-again') {
      await setPointer(site, 'generations/4');
    }
  }
  assert.equal((await closed)[0], 0, '隔离探针失败');
  assert.deepEqual(phases, ['reload', 'switch', 'restore', 'upgrade-again', 'verified']);
}

async function runSmoke() {
  // 所有 Docker 资源都随机命名；只清理由本进程实际创建并记录的 ID。
  process.once('exit', cleanup);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(signal, () => process.exit(code));

  docker('image', 'inspect', NGINX_IMAGE, NODE_IMAGE);
  await mkdir(tempRoot, { recursive: true });
  temp = await mkdtemp(join(tempRoot, 'smoke-'));
  await chmod(temp, 0o755);
  const site = join(temp, 'site');
  const config = join(temp, 'config');
  await makeSite(site);
  await fixture(join(config, 'default.conf'), channelNginx([11, 22]));
  network = docker('network', 'create', '--internal', name);
  const relays = new Map();
  for (const build of [11, 22, 33]) {
    const relay = createContainer(`relay-${build}`, ['--network', network, '--network-alias', `air-relay-${build}`,
      '--read-only', '--user', 'node'], NODE_IMAGE, 'node', '-e', relayCode, String(build));
    relays.set(build, relay);
    docker('start', relay);
  }
  const nginx = createContainer('site', [
    '--network', network,
    '--mount', `type=bind,source=${site},target=/srv/air,readonly`,
    '--mount', `type=bind,source=${config},target=/etc/nginx/conf.d,readonly`,
    '--read-only', '--tmpfs', '/tmp',
  ], NGINX_IMAGE);
  docker('start', nginx);
  docker('exec', nginx, 'nginx', '-t');
  await runProbe(nginx, relays.get(22), site, config);
  console.log('隔离 Nginx 冒烟通过：白名单、旧下载地址 404、Relay WS/health、失联 reload、原子指针切换');
}

if (process.argv[2] === '--probe') {
  await exerciseSite('http://127.0.0.1:8080');
  console.log('verified');
} else {
  await runSmoke();
}
