import { Agent, request } from 'node:https';
import { parseCatalog } from '../../packages/protocol/dist/release/index.js';
import { frozenAsset, hashBytes, PUSH_SCRIPT, ROOT_ICONS, SHA256, SHELL_FILES } from './channel-docker-files.mjs';
import { SITE } from './channel-mac-format.mjs';

const INDEX_LIMIT = 1024 * 1024;
const FILE_LIMIT = 32 * INDEX_LIMIT;
const BUILD_LIMIT = 128 * INDEX_LIMIT;
const PARALLEL = 6;
const REQUEST_TIMEOUT = 12_000;
const REPLAY_FETCH_TIMEOUT = 120_000;
const objectKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const hash = value => typeof value === 'string' && SHA256.test(value);
const proof = (value, min) => objectKeys(value, ['sha256', 'bytes']) && hash(value.sha256) &&
  Number.isSafeInteger(value.bytes) && value.bytes >= min && value.bytes <= FILE_LIMIT;

// 固定来源直连；不读取代理、Cookie 或 GitHub 授权，不跟随跳转。
export function replayReader(send = request) {
  const agent = new Agent({ keepAlive: true, maxSockets: PARALLEL });
  const overall = AbortSignal.timeout(REPLAY_FETCH_TIMEOUT);
  async function get(path, { bytes, sha256 }) {
    const url = new URL(path, SITE);
    if (url.origin !== SITE || path !== url.pathname) throw new Error('晋升实物地址超出白名单');
    const limit = bytes ?? INDEX_LIMIT;
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error(`晋升实物读取失败或响应不符：${path}`));
      const signal = AbortSignal.any([overall, AbortSignal.timeout(REQUEST_TIMEOUT)]);
      const req = send(url, { agent, signal, rejectUnauthorized: true, headers: { 'accept-encoding': 'identity' } });
      req.once('error', fail);
      req.once('response', async res => {
        try {
          const length = res.headers['content-length'];
          if (res.statusCode !== 200 || res.headers.location !== undefined ||
              ![undefined, 'identity'].includes(res.headers['content-encoding']) ||
              (length !== undefined && (!/^\d+$/.test(length) || Number(length) > limit ||
                (bytes !== undefined && Number(length) !== bytes)))) throw new Error();
          const chunks = [];
          let size = 0;
          for await (const chunk of res) {
            size += chunk.length;
            if (size > limit) throw new Error();
            chunks.push(chunk);
          }
          const body = Buffer.concat(chunks, size);
          if ((bytes !== undefined && size !== bytes) || hashBytes(body) !== sha256) throw new Error();
          resolve(body);
        } catch {
          res.destroy();
          fail();
        }
      });
      req.end();
    });
  }
  return { get, close: () => agent.destroy() };
}

function shellRequests(summaries) {
  if (!Array.isArray(summaries)) throw new Error('现役站点壳清单无效');
  const names = new Set([...SHELL_FILES, PUSH_SCRIPT]);
  const files = [];
  for (const row of summaries) {
    if (!Array.isArray(row) || row.length !== 2 || !names.delete(row[0]) || !proof(row[1], 1)) {
      throw new Error('现役站点壳清单无效');
    }
    const [name, expected] = row;
    files.push([name === 'index.html' ? '/app' : `/${name}`, expected]);
  }
  if (SHELL_FILES.some(name => names.has(name))) throw new Error('现役站点壳清单缺件');
  return files;
}

function pwaRequests(body, id) {
  let index;
  try { index = JSON.parse(body); } catch { throw new Error(`PWA #${id} 索引格式无效`); }
  if (!objectKeys(index, ['schema', 'build', 'files']) || index.schema !== 1 || index.build !== id ||
      !Array.isArray(index.files) || index.files.length > 2048) throw new Error(`PWA #${id} 索引格式无效`);
  const seen = new Set();
  let total = 0;
  const files = index.files.map(entry => {
    if (!objectKeys(entry, ['path', 'bytes', 'sha256'])) throw new Error(`PWA #${id} 索引项无效`);
    const { path, ...expected } = entry;
    if ((!['index.html', ...ROOT_ICONS].includes(path) && !frozenAsset(path)) || seen.has(path) || !proof(expected, 0)) {
      throw new Error(`PWA #${id} 索引项无效`);
    }
    seen.add(path);
    total += expected.bytes;
    if (total > BUILD_LIMIT) throw new Error(`PWA #${id} 资源超出预算`);
    return [`/versions/${id}/${path}`, expected];
  });
  if (!seen.has('index.html')) throw new Error(`PWA #${id} 索引缺少入口`);
  return files;
}

async function readAll(client, items, files) {
  let next = 0;
  let failure;
  await Promise.all(Array.from({ length: Math.min(items.length, PARALLEL) }, async () => {
    while (!failure && next < items.length) {
      const [path, expected] = items[next++];
      try { files.set(path, await client.get(path, expected)); }
      catch (error) { failure ??= error; }
    }
  }));
  if (failure) throw failure;
}

export async function collectReplay({ catalog, shell }, client) {
  const candidate = parseCatalog(catalog);
  const { stable: [stable], preview: [preview] } = candidate.channels;
  if (!stable || !preview || !candidate.channels.preview.some(row =>
    ['pwa', 'relay', 'host', 'sha'].every(key => row[key] === stable[key]))) throw new Error('候选目录缺少晋升版或其当前 Preview 来源');
  const requests = shellRequests(shell);
  const files = new Map();
  // 只抓回放所需的两套构建；同一 PWA 构建只抓一次。解析索引前先按目录核验原字节。
  for (const id of new Set([stable.pwa, preview.pwa])) {
    const { indexSha256 } = candidate.builds.pwa.find(build => build.id === id);
    const path = `/versions/${id}/index.json`;
    const body = await client.get(path, { sha256: indexSha256 });
    files.set(path, body);
    requests.push(...pwaRequests(body, id));
  }
  await readAll(client, requests, files);
  return { catalog: candidate, files };
}
