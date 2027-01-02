import { createHash, randomBytes } from 'node:crypto';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { decodeCatalog } from '../../packages/protocol/dist/release/index.js';
import { frozenAsset, hashBytes, PUSH_SCOPE, PUSH_SCRIPT, readBounded, requireDocker, ROOT_ICONS,
  SHA256, validId } from './channel-docker-files.mjs';
import { checkRoot, shellFiles, shellProof, shellSummaries } from './channel-transaction-files.mjs';

const INDEX_LIMIT = 1024 * 1024;
const CATALOG_LIMIT = 128 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PARALLEL = 6;
const STATIC_TIMEOUT = 12_000;
const STARTUP_TIMEOUT = 20_000;
const CATALOG_PATH = '/releases/catalog.json';
const mime = (headers, expected) => headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() === expected;
const cacheHas = (headers, flag) => headers['cache-control']?.toLowerCase().split(/\s*,\s*/).includes(flag);

class ProbeUnavailable extends Error {}

// HTTP 和 WS 均直连固定来源，不走代理、重定向或 TLS 降级。仅保留受约束的响应体。
function originProbe(origin, timeout) {
  const secure = new URL(origin).protocol === 'https:';
  const Agent = secure ? HttpsAgent : HttpAgent;
  const request = secure ? httpsRequest : httpRequest;
  const agent = new Agent({ keepAlive: true, maxSockets: PARALLEL });

  async function get(path, { maxBytes, bytes, sha256, type, cache, scope, returnBody = false, status = 200, waitStatus }) {
    const limit = bytes ?? maxBytes;
    return new Promise((resolve, reject) => {
      const signal = AbortSignal.timeout(timeout);
      const req = request(origin + path, { agent, signal, rejectUnauthorized: true, headers: { 'accept-encoding': 'identity' } });
      req.once('error', () => reject(new ProbeUnavailable(`验活连接失败：${path}`)));
      req.once('response', async res => {
        try {
          if (res.statusCode === waitStatus || [502, 503, 504].includes(res.statusCode)) {
            throw new ProbeUnavailable(`站点尚不可达：${path}`);
          }
          requireDocker(res.statusCode === status && (!type || mime(res.headers, type)) && (!cache || cacheHas(res.headers, cache)) &&
            (scope === undefined || (res.headers['service-worker-allowed'] ?? null) === scope) &&
            (!res.headers['content-encoding'] || res.headers['content-encoding'] === 'identity'), `验活响应不合法：${path}`);
          if (res.headers['content-length'] !== undefined) {
            const length = Number(res.headers['content-length']);
            requireDocker(Number.isSafeInteger(length) && length >= 0 && length <= limit && (bytes === undefined || length === bytes),
              `验活响应长度不匹配：${path}`);
          }
          const hash = createHash('sha256');
          const chunks = [];
          let length = 0;
          for await (const chunk of res) {
            length += chunk.length;
            requireDocker(length <= limit, `验活响应超出预算：${path}`);
            hash.update(chunk);
            if (returnBody) chunks.push(chunk);
          }
          requireDocker((bytes === undefined || length === bytes) && (!sha256 || hash.digest('hex') === sha256),
            `验活内容摘要不匹配：${path}`);
          resolve(returnBody ? Buffer.concat(chunks, length) : undefined);
        } catch (error) {
          res.destroy();
          reject(error);
        }
      });
      req.end();
    });
  }

  async function ws(path) {
    return new Promise((resolve, reject) => {
      const key = randomBytes(16).toString('base64');
      // SHA-1 在此只用于 RFC 6455 握手互操作，不用于产物或授权校验。
      const expected = createHash('sha1').update(key + WS_GUID).digest('base64');
      const req = request(origin + path, { agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(timeout),
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' } });
      req.once('error', () => reject(new ProbeUnavailable(`WebSocket 验活连接失败：${path}`)));
      req.once('response', res => {
        res.destroy();
        reject([502, 503, 504].includes(res.statusCode) ? new ProbeUnavailable(`WebSocket 尚不可达：${path}`) :
          new Error(`WebSocket 未升档：${path}`));
      });
      req.once('upgrade', (res, socket) => {
        socket.destroy();
        if (res.statusCode === 101 && res.headers.upgrade?.toLowerCase() === 'websocket' &&
            res.headers.connection?.toLowerCase().split(/\s*,\s*/).includes('upgrade') &&
            res.headers['sec-websocket-accept'] === expected &&
            !res.headers['sec-websocket-protocol'] && !res.headers['sec-websocket-extensions']) resolve();
        else reject(new Error(`WebSocket 握手不匹配：${path}`));
      });
      req.end();
    });
  }

  return { get, ws, close: () => agent.destroy() };
}

async function concurrent(items, use) {
  let next = 0;
  let error;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    while (!error && next < items.length) {
      try { await use(items[next++]); }
      catch (cause) { error ??= cause; }
    }
  }));
  if (error) throw error;
}

async function retryUnavailable(run, timeout) {
  const until = Date.now() + timeout;
  for (;;) {
    try { return await run(); }
    catch (error) {
      if (!(error instanceof ProbeUnavailable) || Date.now() >= until) throw error;
      await delay(200);
    }
  }
}

async function checkCatalog(client, root, catalog) {
  requireDocker(validId(catalog?.generation), '验活目录代次无效');
  const file = join(root, 'web', 'generations', String(catalog.generation), 'catalog.json');
  const local = await readBounded(file, CATALOG_LIMIT);
  requireDocker(isDeepStrictEqual(decodeCatalog(local.toString('utf8')), catalog), '本地代次不对应验活目录');
  await client.get(CATALOG_PATH, { bytes: local.length, sha256: hashBytes(local), type: 'application/json', cache: 'no-store' });
}

async function checkShell(client, root, generation, ref, waitForRoutes = false) {
  requireDocker(ref?.generation === generation, '站点壳验活代次不匹配');
  const dir = join(root, 'web', 'generations', String(generation), 'shell');
  const files = shellFiles(dir, checkRoot(root), { installed: true });
  const summaries = shellSummaries(dir, files);
  requireDocker(shellProof(summaries) === ref.shellSha256, '站点壳验活本地摘要不匹配');
  await concurrent(summaries, async ([name, proof]) => {
    if (name === 'index.html') {
      for (const path of ['/app', '/app/settings']) await client.get(path, { ...proof, type: 'text/html', cache: 'no-cache' });
    } else if (name === PUSH_SCRIPT) {
      await client.get(`/${name}`, { ...proof, type: 'application/javascript', cache: 'no-cache', scope: PUSH_SCOPE });
    } else {
      const types = { 'sw.js': 'application/javascript', 'manifest.webmanifest': 'application/manifest+json' };
      await client.get(`/${name}`, { ...proof, type: types[name], cache: 'no-cache' });
    }
  });
  // 旧配置若尚未退出，会把专用地址当作应用页。切换前等新路由生效，不能将它认作 404。
  for (const path of [PUSH_SCOPE.slice(0, -1), PUSH_SCOPE, `${PUSH_SCOPE}probe/settings`]) {
    await client.get(path, { status: 404, maxBytes: 8192, waitStatus: waitForRoutes ? 200 : undefined });
  }
  await client.get('/_air_media/v1/probe', { status: 404, maxBytes: 8192, cache: 'no-store', waitStatus: waitForRoutes ? 200 : undefined });
  if (!files.has(PUSH_SCRIPT)) {
    await client.get(`/${PUSH_SCRIPT}`, { status: 404, maxBytes: 8192, type: 'text/plain', cache: 'no-cache', scope: null });
  }
}

function indexFiles(body, build) {
  const { schema, build: id, files, ...rest } = JSON.parse(body.toString('utf8'));
  requireDocker(schema === 1 && id === build && !Object.keys(rest).length && Array.isArray(files) && files.length <= 2048,
    '验活资源表不合法');
  const paths = new Set();
  let total = 0;
  for (const { path, bytes, sha256, ...extra } of files) {
    total += bytes;
    requireDocker(!Object.keys(extra).length && (path === 'index.html' || ROOT_ICONS.includes(path) || frozenAsset(path)) &&
      !paths.has(path) && Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= 32 * 1024 * 1024 &&
      total <= 128 * 1024 * 1024 && typeof sha256 === 'string' && SHA256.test(sha256), '验活资源项不合法');
    paths.add(path);
  }
  requireDocker(paths.has('index.html'), '验活资源表缺少入口');
  return files;
}

async function checkProduct(client, catalog, plan) {
  const selected = catalog.channels[plan.channel]?.[0];
  requireDocker(selected?.version === plan.version && selected.sha === plan.sha, '验活产品不匹配');
  const pwa = catalog.builds.pwa.find(build => build.id === selected.pwa);
  requireDocker(pwa, '验活产品缺少配套 PWA');
  const dir = `/versions/${pwa.id}/`;
  const index = await client.get(`${dir}index.json`, {
    maxBytes: INDEX_LIMIT, sha256: pwa.indexSha256, type: 'application/json', cache: 'immutable', returnBody: true,
  });
  const resources = indexFiles(index, pwa.id).map(({ path, ...proof }) => [`${dir}${path}`, { ...proof,
    ...(path === 'index.html' ? { type: 'text/html', cache: 'no-cache' } : { cache: 'immutable' }) }]);
  await concurrent(resources, ([path, proof]) => client.get(path, proof));
}

async function checkRelay(client, prefix) {
  const body = await client.get(`${prefix}health`, { bytes: 2, type: 'text/plain', returnBody: true,
    waitStatus: prefix === '/' ? undefined : 404 });
  requireDocker(body.toString('utf8') === 'OK', 'Relay 健康响应不合法');
  await client.ws(prefix);
}

export function createChannelProbes({ normal = STATIC_TIMEOUT, startup = STARTUP_TIMEOUT } = {}) {
  async function atOrigin(origin, run) {
    const client = originProbe(origin, normal);
    try { await run(client); }
    finally { client.close(); }
  }
  function checkRelays(client, builds, starting = false) {
    return concurrent(builds, ({ id }) => {
      const check = () => checkRelay(client, `/relay/${id}/`);
      return starting ? retryUnavailable(check, startup) : check();
    });
  }

  return {
    async relays(origin, builds) {
      await atOrigin(origin, client => checkRelays(client, builds));
    },
    async site(origin, { root, catalog, previous, plan, candidateShell, previousShell }, legacyFiles = []) {
      await atOrigin(origin, async client => {
        const current = previous ?? catalog;
        await retryUnavailable(() => checkCatalog(client, root, current), startup);
        await retryUnavailable(() => checkShell(client, root, current.generation,
          previous ? previousShell : candidateShell, true), startup);
        // 当前候选的目标和保留的路由都要验活；探测只握手，不认证或操作真实设备。
        await checkRelays(client, catalog.builds.relay, true);
        await checkProduct(client, catalog, plan);
        await concurrent(legacyFiles, ({ path, ...proof }) => client.get(`/${path}`, { ...proof, cache: 'immutable' }));
      });
    },
    async confirm(origin, root, catalog, ref) {
      await atOrigin(origin, async client => {
        await retryUnavailable(() => checkCatalog(client, root, catalog), startup);
        await checkShell(client, root, catalog.generation, ref);
      });
    },
    async retired(origin, relayIds) {
      await atOrigin(origin, client => concurrent(relayIds, id => retryUnavailable(() =>
        client.get(`/relay/${id}/health`, { status: 404, waitStatus: 200, maxBytes: 8192 }), startup)));
    },
    async legacyRelay(origin) {
      await atOrigin(origin, client => retryUnavailable(() => checkRelay(client, '/'), startup));
    },
    async legacyPwa(origin, sha256) {
      await atOrigin(origin, client => retryUnavailable(() => client.get('/app', {
        maxBytes: INDEX_LIMIT, sha256, type: 'text/html',
      }), startup));
    },
  };
}
