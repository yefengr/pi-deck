import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttp, request as httpRequest } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { connect, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const LOOPBACK = '127.0.0.1';
export const IPV4 = '192.168.2.1';
export const IPV6 = 'fd00::1';
export const QUOTA_HOST = 'quota.example.invalid';
export const AUTH_HOST = 'auth.openai.com';
export const USAGE_HOST = 'chatgpt.com';
export const BLOCK_LOG = 'network-blocked.log';

// 此预加载也由 Worker 继承。先拒绝非回环套接字，再考虑 DNS 或 TCP，绝不碰真实供应商。
if (process.env.W15_QUOTA_TEST_GUARD === '1') {
  function blocked(host) {
    appendFileSync(join(process.env.HOME, BLOCK_LOG), `${host}\n`);
    throw new Error('test refused non-loopback network');
  }
  const originalConnect = Socket.prototype.connect;
  Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof first === 'object' && first !== null ? first.host : args[1];
    if (host !== LOOPBACK) blocked(host);
    return originalConnect.apply(this, args);
  };
  const realLookup = dns.lookup;
  dns.lookup = async (host, options) => {
    if (host !== LOOPBACK) blocked(host);
    return realLookup(host, options);
  };
  syncBuiltinESMExports();
}

export async function tempHome(t) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'deck-quota-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

export async function certificate(home) {
  const ca = join(home, 'ca.pem');
  const key = join(home, 'tls-key.pem');
  const cert = join(home, 'tls-cert.pem');
  const env = { PATH: process.env.PATH, HOME: home, OPENSSL_CONF: '/dev/null' };
  const run = (args) => exec('openssl', args, { cwd: home, env });
  await writeFile(join(home, 'ca.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
  await run(['req', '-config', 'ca.cnf', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', 'ca-key.pem', '-out', ca, '-subj', '/CN=Pi Deck quota fixture CA']);
  await run(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', 'tls.csr', '-subj', `/CN=${QUOTA_HOST}`]);
  await writeFile(join(home, 'extensions.cnf'), [
    'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature,keyEncipherment', 'extendedKeyUsage=serverAuth',
    `subjectAltName=DNS:${QUOTA_HOST},DNS:${AUTH_HOST},DNS:${USAGE_HOST},IP:${LOOPBACK},IP:${IPV4},IP:${IPV6}`,
    'subjectKeyIdentifier=hash', 'authorityKeyIdentifier=keyid',
  ].join('\n'));
  await run(['x509', '-req', '-in', 'tls.csr', '-CA', ca, '-CAkey', 'ca-key.pem', '-CAcreateserial', '-days', '2', '-extfile', 'extensions.cnf', '-out', cert]);
  return { ca, tls: { key: await readFile(key), cert: await readFile(cert) } };
}

export async function listenLocal(t, server) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((done) => server.close(done));
  });
  return server.address().port;
}

export async function targetServer(t, tls, respond) {
  const requests = [];
  const handler = (req, res) => {
    const entry = { sni: req.socket.servername, url: req.url, host: req.headers.host,
      authorization: req.headers.authorization, proxyAuthorization: req.headers['proxy-authorization'], method: req.method };
    requests.push(entry);
    respond(req, res, entry);
  };
  const port = await listenLocal(t, tls ? createHttps(tls, handler) : createHttp(handler));
  return { port, requests };
}

export async function proxyServer(t, { tls, allowed, targetPort, reject, onConnect, route, httpTargetPort }) {
  const proxy = tls ? createHttps(tls) : createHttp();
  const requests = [];
  const record = (req) => requests.push({ target: req.url, host: req.headers.host,
    auth: req.headers['proxy-authorization'], authorization: req.headers.authorization });
  proxy.on('request', (req, res) => {
    record(req);
    if (!httpTargetPort || !allowed.includes(req.url)) return res.destroy();
    if (reject) return res.writeHead(reject).end();
    const url = new URL(req.url);
    // 模拟普通 HTTP 转发代理消费逐跳认证，实际只连接指定的回环服务。
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const upstream = httpRequest({ hostname: LOOPBACK, port: httpTargetPort, path: url.pathname + url.search,
      method: req.method, headers, agent: false }, (response) => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    res.once('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  proxy.on('connect', (req, socket, head) => {
    record(req);
    socket.on('error', () => {});
    if (!allowed.includes(req.url)) return socket.destroy();
    if (onConnect) {
      // CONNECT 脱离 HTTP parser 后，代理测试端也要在收到 EOF 时关闭写端。
      socket.once('end', () => socket.end());
      socket.resume();
      return onConnect(socket);
    }
    if (reject) return socket.end(`HTTP/1.1 ${reject} Fake private reason\r\nContent-Length: 0\r\n\r\n`);
    // CONNECT 只查验目标字符串，真实转接始终固定到回环。
    const upstream = connect(route ? route(req.url) : targetPort, LOOPBACK);
    socket.on('close', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    upstream.on('close', () => socket.destroy());
    upstream.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
  });
  const port = await listenLocal(t, proxy);
  return { url: `${tls ? 'https' : 'http'}://${LOOPBACK}:${port}`, requests };
}

export async function guardedNode(home, ca, block, data = {}, env = {}) {
  const source = `import assert from 'node:assert/strict';\nawait (${block.toString()})(${JSON.stringify(data)});`;
  const result = await exec(process.execPath, ['--import', fileURLToPath(import.meta.url), '-e', source], {
    cwd: new URL('./', import.meta.url), timeout: 15_000,
    env: { PATH: process.env.PATH, HOME: home, NODE_EXTRA_CA_CERTS: ca, W15_QUOTA_TEST_GUARD: '1', ...env },
  });
  assert.equal(result.stderr, '');
  return result.stdout;
}
