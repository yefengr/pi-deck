import { createServer } from 'node:http';
import { extname } from 'node:path';
import { PUSH_SCOPE, PUSH_SCRIPT } from './channel-docker-files.mjs';

const MIME = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.mjs': 'application/javascript',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.wasm': 'application/wasm',
};
const APP = /^\/app(?:\/|$)/;
export const LEGACY_FIXTURE = '/_release_fixture';
export const LEGACY_RELAY = '/_release_fixture_relay';

export async function startReplaySite({ catalog, files }) {
  const json = Buffer.from(JSON.stringify(catalog));
  const pushPath = `/${PUSH_SCRIPT}`;
  let origin;
  let outside = false;
  // 同一回环监听同时充当禁外联代理；Worker 或 IP 字面量请求也不能绕过页面路由出去。
  const server = createServer((req, res) => {
    const url = URL.parse(req.url, origin);
    if (!url || url.origin !== origin || req.method !== 'GET') {
      outside = true;
      res.writeHead(403).end();
      return;
    }
    const { pathname } = url;
    const inPushScope = pathname === PUSH_SCOPE.slice(0, -1) || pathname.startsWith(PUSH_SCOPE);
    const key = APP.test(pathname) ? '/app' : pathname;
    const body = inPushScope ? undefined : pathname === LEGACY_FIXTURE ? Buffer.from('<!doctype html><title>RC.2 fixture</title>') :
      pathname === '/releases/catalog.json' ? json : files.get(key);
    if (!body) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not Found\n'); return; }
    const type = key === '/app' || pathname === LEGACY_FIXTURE ? MIME['.html'] : MIME[extname(key)] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store',
      ...(pathname === pushPath ? { 'Service-Worker-Allowed': PUSH_SCOPE } : {}) }).end(body);
  });
  const rejectTunnel = (_req, socket) => { outside = true; socket.destroy(); };
  server.on('connect', rejectTunnel);
  server.on('upgrade', rejectTunnel);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin, attemptedOutside: () => outside,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
