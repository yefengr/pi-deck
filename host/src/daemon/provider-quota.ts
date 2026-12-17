import { createHmac, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { ProviderQuota, ProviderSnapshot } from '@pi-deck/protocol/control';
import { createQuotaTransport, httpsBase, type QuotaTransport } from './provider-quota-http.js';
import { checkQuotaAbort, QuotaLimiter, waitForQuota } from './provider-quota-io.js';
import { failedQuota, quotaValue, type QuotaCredentials, type QuotaKind, type QuotaValue } from './provider-quota-values.js';

type Load = (id: string, kind: QuotaKind, revision: string, signal: AbortSignal) => Promise<QuotaCredentials | undefined>;
type Target = { id: string; name: string; kind: QuotaKind; url: URL | undefined; configured: boolean };
type Cached = { until: number; value: QuotaValue };
type Pending = { controller: AbortController; watchers: Set<AbortSignal>; result: Promise<QuotaValue> };
const CACHE_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 10_000;
const MAX_QUOTA_ROWS = 256;
const MAX_CACHE = 256;
const REQUEST_WINDOW_MS = 10_000;
const MAX_REQUESTS_PER_WINDOW = MAX_QUOTA_ROWS;
const CODEX_USAGE = 'https://chatgpt.com/backend-api/wham/usage';
const DEEPSEEK_ORIGIN = 'https://api.deepseek.com';
const DEEPSEEK_BALANCE = `${DEEPSEEK_ORIGIN}/user/balance`;
const SUB2_USAGE = '/v1/usage';

function providerUrl(baseUrl: string, kind: 'deepseek' | 'sub2api'): URL | undefined {
  const url = httpsBase(baseUrl);
  if (!url) return;
  if (kind === 'deepseek') return url.origin === DEEPSEEK_ORIGIN ? new URL(DEEPSEEK_BALANCE) : undefined;
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') + SUB2_USAGE;
  return url;
}

function groupTargets(snapshot: ProviderSnapshot, groupId: string): Target[] {
  const group = snapshot.groups.find(({ id }) => id === groupId);
  if (!group) return [];
  const providers = new Map(snapshot.providers.map((item) => [item.id, item]));
  const accounts = new Map(snapshot.codexAccounts.map((item) => [item.id, item]));
  const targets = new Map<string, Target>();
  const codex = (id: string) => {
    const account = accounts.get(id);
    const key = `codex:${id}`;
    if (account && !targets.has(key)) targets.set(key, { ...account, kind: 'codex', url: new URL(CODEX_USAGE) });
  };
  for (const route of group.routes) {
    if (route.accountId && route.provider === 'openai-codex') codex(route.accountId);
    if (!route.providerId) continue;
    const provider = providers.get(route.providerId);
    const template = provider?.quotaTemplate;
    const key = `api:${route.providerId}`;
    if (provider && template && !targets.has(key)) targets.set(key, {
      id: provider.id, name: provider.name, configured: provider.configured,
      kind: template, url: providerUrl(provider.baseUrl, template),
    });
  }
  if (group.imageAccountId) codex(group.imageAccountId);
  if (targets.size > MAX_QUOTA_ROWS) throw new Error('分组额度项目过多');
  return [...targets.values()];
}

function headersFor(kind: QuotaKind, credentials: QuotaCredentials): Record<string, string> | undefined {
  const { token, accountId } = credentials;
  if (!/^[\x21-\x7e]+$/.test(token)) return;
  if (kind !== 'codex') return { Authorization: `Bearer ${token}` };
  // 不允许落到登录态的默认账号，读取必须绑定具体的订阅账号。
  if (!accountId || !/^[\x21-\x7e]+$/.test(accountId)) return;
  return { Authorization: `Bearer ${token}`, 'ChatGPT-Account-Id': accountId };
}

export class ProviderQuotas {
  private readonly secret = randomBytes(32);
  private readonly limiter = new QuotaLimiter();
  private readonly cache = new Map<string, Cached>();
  private readonly pending = new Map<string, Pending>();
  private readonly requestStarts: number[] = [];
  private readonly transport: QuotaTransport;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private generation = new AbortController();

  constructor(private readonly load: Load, options: { transport?: QuotaTransport; now?: () => number; timeoutMs?: number } = {}) {
    this.transport = options.transport ?? createQuotaTransport();
    this.now = options.now ?? (() => performance.now());
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  }

  invalidate(): void {
    this.generation.abort();
    this.generation = new AbortController();
    this.cache.clear();
    for (const { controller } of this.pending.values()) controller.abort();
    this.pending.clear();
  }

  async read(snapshot: ProviderSnapshot, groupId: string, refresh: boolean, signal?: AbortSignal): Promise<ProviderQuota[]> {
    const active = AbortSignal.any([this.generation.signal, ...(signal ? [signal] : [])]);
    checkQuotaAbort(active);
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const results = await Promise.all(groupTargets(snapshot, groupId).map((target) => this.readOne(
      target, snapshot.revision, refresh, active, AbortSignal.any([active, deadline]),
    )));
    checkQuotaAbort(active);
    return results;
  }

  private async readOne(target: Target, revision: string, refresh: boolean, active: AbortSignal, signal: AbortSignal): Promise<ProviderQuota> {
    const { id, name, kind, url, configured } = target;
    const failed = { id, name, value: failedQuota };
    if (!url) return failed;
    const scope = JSON.stringify([id, kind, revision, url.href]) + '\n';
    let key: string | undefined;
    try {
      const credentials = configured ? await waitForQuota(this.limiter.run(() => this.load(id, kind, revision, signal), signal), signal) : undefined;
      checkQuotaAbort(signal);
      const headers = credentials && headersFor(kind, credentials);
      if (!credentials || !headers) {
        this.clearScope(scope);
        return failed;
      }
      key = scope + createHmac('sha256', this.secret).update(JSON.stringify([credentials.token, credentials.accountId])).digest('hex');
      const cached = this.cache.get(key);
      if (!refresh && cached && cached.until > this.now()) return { id, name, value: cached.value };
      this.cache.delete(key);
      const pending = this.pending.get(key) ?? this.start(key, url, kind, credentials, headers);
      return { id, name, value: await this.observe(key, pending, signal) };
    } catch {
      if (!key && !active.aborted) this.clearScope(scope);
      return failed;
    }
  }

  private clearScope(scope: string) {
    for (const key of this.cache.keys()) if (key.startsWith(scope)) this.cache.delete(key);
  }

  private start(key: string, url: URL, kind: QuotaKind, credentials: QuotaCredentials, headers: Record<string, string>): Pending {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.timeoutMs)]);
    const job = this.limiter.run(() => {
      const now = this.now();
      while (this.requestStarts.length && now - this.requestStarts[0] >= REQUEST_WINDOW_MS) this.requestStarts.shift();
      if (this.requestStarts.length >= MAX_REQUESTS_PER_WINDOW) throw new Error('额度查询繁忙');
      this.requestStarts.push(now);
      return this.transport(url, headers, signal);
    }, signal);
    const result = waitForQuota(job, signal)
      .then((payload) => quotaValue(kind, payload, credentials))
      .catch(() => failedQuota)
      .then((value) => {
        if (this.pending.get(key) === pending) {
          this.pending.delete(key);
          if (value.kind !== 'failed' && !signal.aborted && [...pending.watchers].some((watcher) => !watcher.aborted)) {
            if (this.cache.size >= MAX_CACHE) {
              const oldest = this.cache.keys().next().value;
              if (oldest) this.cache.delete(oldest);
            }
            this.cache.set(key, { until: this.now() + CACHE_MS, value });
          }
        }
        return value;
      });
    const pending: Pending = { controller, watchers: new Set(), result };
    this.pending.set(key, pending);
    return pending;
  }

  private async observe(key: string, pending: Pending, signal: AbortSignal): Promise<QuotaValue> {
    pending.watchers.add(signal);
    try {
      return await waitForQuota(pending.result, signal);
    } finally {
      pending.watchers.delete(signal);
      if (!pending.watchers.size && this.pending.get(key) === pending) {
        this.pending.delete(key);
        pending.controller.abort();
      }
    }
  }
}
