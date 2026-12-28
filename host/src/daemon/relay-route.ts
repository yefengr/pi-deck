import { type Agent as HttpAgent, get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { decodeCatalog, selectRelay } from '@pi-air/protocol/release';
import { PROTOCOL_VERSION } from '@pi-air/protocol/outer';
import type { ManagedManifest } from './managed-manifest.js';
import { readPrivateFile, writePrivateFileAtomic } from './store-files.js';

const CATALOG_PATH = '/releases/catalog.json';
const CACHE_FILE = 'relay-route.json';
const MAX_CATALOG_BYTES = 128 * 1024;
const HEALTH_OK = Buffer.from('OK');
const MAX_CACHE_BYTES = 2 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
const REFRESH_MS = 5 * 60_000;
const RETRY_MIN_MS = 1_000;
const ROUTE_ERROR = 'relay_route_unavailable';

type RouteSelection = { generation: number; url: string | null };
type RouteScope = { site: string; channel: ManagedManifest['channel']; outer: number };

function wsUrl(site: string, id: number): string {
  const url = new URL(`/relay/${id}/`, site);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

function validRoute(site: string, value: unknown): value is RouteSelection['url'] {
  if (value === null) return true;
  if (typeof value !== 'string') return false;
  const url = new URL(value);
  const match = /^\/relay\/([1-9][0-9]*)\/$/.exec(url.pathname);
  const id = Number(match?.[1]);
  return Number.isSafeInteger(id) && value === wsUrl(site, id);
}

function readCache(root: string, scope: RouteScope): RouteSelection | undefined {
  try {
    const bytes = readPrivateFile(root, CACHE_FILE, MAX_CACHE_BYTES, ROUTE_ERROR, ROUTE_ERROR);
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 5) return;
    const { site, channel, outer, generation, url } = value as Record<string, unknown>;
    if (site === scope.site && channel === scope.channel && outer === scope.outer &&
        typeof generation === 'number' && Number.isSafeInteger(generation) && generation > 0 && validRoute(scope.site, url)) {
      return { generation, url };
    }
  } catch { /* 没有可信记录，不向外暴露私有文件或原始错误。 */ }
}

function boundedGet(url: URL, agent: HttpAgent, limit: number, stop: AbortSignal): Promise<Buffer> {
  const get = url.protocol === 'https:' ? httpsGet : httpGet;
  const signal = AbortSignal.any([stop, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(new Error(ROUTE_ERROR));
    const request = get(url, { agent, signal, headers: { 'Cache-Control': 'no-cache' } }, (response) => {
      response.on('error', unavailable);
      response.once('close', () => { if (!response.complete) unavailable(); });
      if (response.statusCode !== 200 || Number(response.headers['content-length']) > limit) {
        unavailable();
        response.destroy();
        return;
      }
      let bytes = 0;
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= limit) chunks.push(chunk);
        else { unavailable(); response.destroy(); }
      });
      response.once('end', () => { if (bytes <= limit) resolve(Buffer.concat(chunks, bytes)); });
    });
    request.on('error', unavailable);
  });
}

export class RelayRoute {
  private readonly stop = new AbortController();
  private readonly scope: RouteScope;
  private observed?: RouteSelection;
  private accepted?: RouteSelection;
  private cachePending = false;
  private published: string | null = null;
  private timer?: NodeJS.Timeout;
  private started = false;
  private running = false;
  private failures = 0;
  private lastFinishedAt = 0;

  constructor(private readonly root: string, manifest: ManagedManifest, private readonly agent: HttpAgent,
    private readonly onChange: () => void) {
    this.scope = { site: manifest.site, channel: manifest.channel, outer: PROTOCOL_VERSION };
    this.accepted = this.observed = readCache(root, this.scope);
  }

  get url(): string | null { return this.published; }
  get supported(): boolean | null { return this.observed === undefined ? null : this.observed.url !== null; }

  start(): void {
    if (this.started || this.stop.signal.aborted) return;
    this.started = true;
    void this.refresh();
  }

  refreshOnDisconnect(): void {
    if (!this.started || this.running || this.failures || this.stop.signal.aborted) return;
    this.schedule(Math.max(0, RETRY_MIN_MS - (Date.now() - this.lastFinishedAt)));
  }

  close(): void {
    this.stop.abort();
    clearTimeout(this.timer);
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.refresh(); }, delay).unref();
  }

  private async refresh(): Promise<void> {
    this.running = true;
    try {
      await this.resolveRoute();
      this.failures = 0;
    } catch { this.failures++; }
    finally {
      this.running = false;
      if (!this.stop.signal.aborted) {
        this.lastFinishedAt = Date.now();
        const base = Math.min(REFRESH_MS, RETRY_MIN_MS * 2 ** Math.min(this.failures - 1, 9));
        this.schedule(this.failures ? base * (0.5 + Math.random() * 0.5) : REFRESH_MS * (0.9 + Math.random() * 0.2));
        // 先查目录；只有目录或候选健康检查失败才继续使用上次可信路线。
        const url = this.accepted?.url ?? null;
        if (this.published !== url) { this.published = url; this.onChange(); }
      }
    }
  }

  private async resolveRoute(): Promise<void> {
    const { site, channel, outer } = this.scope;
    const signal = this.stop.signal;
    const bytes = await boundedGet(new URL(CATALOG_PATH, site), this.agent, MAX_CATALOG_BYTES, signal);
    if (signal.aborted) return;
    const catalog = decodeCatalog(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const relay = selectRelay(catalog, channel, outer);
    const next = { generation: catalog.generation, url: relay ? wsUrl(site, relay.id) : null };
    const observed = this.observed;
    if (observed && (next.generation < observed.generation || next.generation === observed.generation && next.url !== observed.url)) {
      throw new Error(ROUTE_ERROR);
    }
    this.observed = next;
    if (this.accepted?.generation === next.generation && !this.cachePending) return;
    if (relay && this.accepted?.url !== next.url) {
      const body = await boundedGet(new URL(`/relay/${relay.id}/health`, site), this.agent, HEALTH_OK.length, signal);
      if (signal.aborted) return;
      // 反代可能把错误路由改写为 200 HTML，只有 Relay 的精确正文才算验活。
      if (!body.equals(HEALTH_OK)) throw new Error(ROUTE_ERROR);
    }
    this.accepted = next;
    try {
      writePrivateFileAtomic(this.root, CACHE_FILE, Buffer.from(JSON.stringify({ ...this.scope, ...next })), ROUTE_ERROR);
      this.cachePending = false;
    } catch {
      // 在线连接不依赖落盘成功；下一次查到相同目录也要补写缓存。
      this.cachePending = true;
    }
  }
}
