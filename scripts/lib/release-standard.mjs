import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withPreparedServer } from './release-deploy.mjs';
import { checkMain, parallel, run } from './release-pr.mjs';

async function get(url) {
  const response = await fetch(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000) });
  if (response.status !== 200) throw new Error('公网 HTTPS 验收失败。');
  return Buffer.from(await response.arrayBuffer());
}

async function checkRelay(config) {
  await get(new URL('/health', config.RELAY_URL));
  await new Promise((resolve, reject) => {
    const socket = new WebSocket(config.PI_AIR_DEFAULT_RELAY_URL);
    const timer = setTimeout(() => finish(false), 12000);
    function finish(success) {
      clearTimeout(timer);
      socket.close();
      if (success) resolve();
      else reject(new Error('公网 WSS 验收失败。'));
    }
    socket.onopen = () => finish(true);
    socket.onerror = () => finish(false);
  });
}

const assets = html => Array.from(html.toString().matchAll(/(?:src|href)="(\/assets\/[\w.-]+\.(?:js|css))"/g), m => m[1]).sort();
const hash = data => createHash('sha256').update(data).digest('hex');

export async function readAssets({ pwaId, scratch }) {
  const dir = join(scratch, 'static');
  const id = await run('docker', ['create', '--pull=never', pwaId]);
  try {
    await run('docker', ['cp', `${id}:/usr/share/nginx/html`, dir]);
    const files = assets(readFileSync(join(dir, 'index.html')));
    if (!files.some(f => f.endsWith('.js')) || !files.some(f => f.endsWith('.css'))) throw new Error('PWA 镜像缺少静态入口。');
    return new Map([...files, '/sw.js'].map(path => [path, hash(readFileSync(join(dir, path)))]));
  } finally {
    await run('docker', ['rm', '-v', id]);
  }
}

export async function checkPublic(config, files) {
  await checkRelay(config);
  if (!files) return;
  const expected = [...files.keys()].filter(path => path !== '/sw.js').join('\n');
  for (const path of ['/app', '/app/settings']) {
    const html = await get(new URL(path, config.PWA_URL));
    if (assets(html).join('\n') !== expected) throw new Error('线上入口与构建产物不同。');
  }
  await parallel([...files].map(async ([path, digest]) => {
    if (hash(await get(new URL(path, config.PWA_URL))) !== digest) throw new Error('公网资源与镜像不一致。');
  }));
}

export async function acceptStaging(context) {
  const { cwd, scratch, sha, pwa, pwaId, relayId, archive, targets: { staging } } = context;
  const prefix = join(scratch, 'consumer');
  const [files] = await parallel([
    pwa && readAssets(context),
    run('node', ['pwa/scripts/smoke-containers.mjs', relayId, pwaId], { cwd }),
    run('npm', ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--ignore-scripts', '--prefer-offline', archive], { cwd: scratch }),
  ]);
  await withPreparedServer(context, 'staging', async activate => {
    await checkMain(sha);
    await activate();
  });
  await checkPublic(staging, files);
  console.log('预发已就绪，开始隔离浏览器和 iPhone 验收。');
  const timing = join(scratch, 'manual-ms');
  const child = spawn(process.execPath, ['scripts/lib/release-staging.mjs', staging.PWA_URL,
    staging.PI_AIR_DEFAULT_RELAY_URL, join(prefix, 'node_modules/.bin/pi-air')], {
    cwd, stdio: 'inherit', env: { ...process.env, PI_AIR_RELEASE_TIMING: timing },
  });
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error('预发未通过，未切换生产。');
  return { files, manualMs: Number(readFileSync(timing, 'utf8')) };
}
