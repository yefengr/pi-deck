import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { parseCatalog, selectRelay } from '../../packages/protocol/dist/release/index.js';
import { prepareApp } from './channel-smoke-package.mjs';
import { macSmokeRuntime, withSmokeService } from './channel-smoke-service.mjs';
import { info, need, regular } from './channel-transaction-files.mjs';

const INVALID = '首次封装的 Stable Host 与候选目录不符';
const WAIT_MS = 30_000;

function candidate({ catalog: value, download, payloads, files }) {
  const catalog = parseCatalog(value);
  const current = catalog.channels.stable[0];
  const entry = catalog.downloads.find(row => row.channel === 'stable' && row.host === current?.host);
  const host = catalog.builds.host.find(row => row.id === current?.host);
  need(current && entry && entry.version === current.version && entry.sha === current.sha &&
    isDeepStrictEqual(entry, download) && isDeepStrictEqual(host.payloads, payloads) &&
    selectRelay(catalog, 'stable', host.outer)?.id === current.relay, INVALID);
  return { catalog, download: entry, host, files, route: `/relay/${current.relay}/` };
}

async function loopback({ catalog, route, host }) {
  const bytes = JSON.stringify(catalog);
  const visited = new Set();
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/releases/catalog.json') {
      visited.add('catalog');
      res.setHeader('Content-Type', 'application/json').end(bytes);
    } else if (req.method === 'GET' && req.url === `${route}health`) {
      visited.add('health');
      res.end('OK');
    } else res.writeHead(404).end();
  });
  server.on('upgrade', (_, socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const site = `http://127.0.0.1:${server.address().port}`;
  const expected = { site, channel: 'stable', outer: host.outer, generation: catalog.generation,
    url: site.replace('http:', 'ws:') + route };
  return {
    site,
    close() { server.close(); server.closeAllConnections(); },
    async verify({ store }, status) {
      const cache = join(store, 'relay-route.json');
      const log = join(store, 'logs/host.err.log');
      const deadline = performance.now() + WAIT_MS;
      while (performance.now() < deadline) {
        // CLI status 在本地 socket 未就绪时会尝试打开 Store，不能与启动中的 Host 抢锁。
        if (visited.size === 2 && info(cache) && (info(join(store, 'air.sock'))?.isSocket() ||
            info(log) && readFileSync(log, 'utf8').split('\n').includes('{"event":"host_listening"}'))) {
          regular(cache, 2048);
          need(isDeepStrictEqual(JSON.parse(readFileSync(cache, 'utf8')), expected), 'Stable Host 选路与候选不符');
          const state = status();
          need(state.host_running === true && state.host_build === host.id && state.relay_supported === true,
            'Stable Host 运行状态、构建号或 Relay 支持状态不符');
          return;
        }
        await delay(100);
      }
      throw new Error('Stable Host 启动或本地选路超时');
    },
  };
}

// 仅用于已授权的首次封装；没有实测另一架构，不为它签发安装证明。
export async function smokePromotion({ proofDir, files, download, payloads, catalog }, runtime = macSmokeRuntime()) {
  const input = candidate({ catalog, download, payloads, files });
  need(['arm64', 'x64'].includes(process.arch), INVALID);
  let server;
  let phase = '核对旧标记及测试服务';
  try {
    await withSmokeService(proofDir, runtime, async scope => {
      phase = '核对双架构离线包';
      server = await loopback(input);
      const digest = await prepareApp(scope, input, server.site);
      phase = '安装或清理测试服务';
      return digest;
    }, async (scope, status) => {
      phase = '验证本地选路或清理测试服务';
      await server.verify(scope, status);
      phase = '清理测试服务';
    });
    return { arch: process.arch, download: input.download, payloads: input.host.payloads };
  } catch {
    // 子进程、文件系统和解码错误中可能含私有路径或包内容。
    throw new Error(`Stable Host 安装冒烟失败：${phase}。请人工核对私有标记、测试副本和测试服务`);
  } finally { server?.close(); }
}
