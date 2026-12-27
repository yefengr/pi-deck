import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { ProviderQuota, ProviderSnapshot, QuotaFailureReason } from '@pi-air/protocol/control';
import { loadManagedQuotaCredentials } from './provider-quota-credentials.js';
import { QuotaRequestError, quotaFailureReason } from './provider-quota-errors.js';
import type { QuotaTransport } from './provider-quota-http.js';
import { checkQuotaAbort, QuotaLimiter, waitForQuota } from './provider-quota-io.js';
import { createManagedQuotaTransport } from './provider-quota-network.js';
import { QuotaAuthIdentities, QuotaProxyIdentity, quotaFileStamp, quotaTargets, type QuotaTarget } from './provider-quota-targets.js';
import { failedQuota, quotaValue, type QuotaCredentials, type QuotaKind, type QuotaValue } from './provider-quota-values.js';

const QUOTA_INTERVAL_MS = 5 * 60_000;
const TIMEOUT_MS = 10_000;
const pending: QuotaValue = { kind: 'pending' };

type Load = (id: string, kind: QuotaKind, revision: string, signal: AbortSignal) => Promise<QuotaCredentials | undefined>;
type Row = {
  target: QuotaTarget;
  identity: string | undefined;
  value: QuotaValue;
  job?: AbortController;
};
export type QuotaChange = { kind: 'reset'; ids?: ReadonlySet<string> } | { kind: 'item'; id: string; refreshing: boolean };
type Options = { load?: Load; transport?: QuotaTransport; timeoutMs?: number; intervalMs?: number };

function headersFor(kind: QuotaKind, { token, accountId }: QuotaCredentials): Record<string, string> | undefined {
  if (!/^[\x21-\x7e]+$/.test(token)) return;
  if (kind !== 'codex') return { Authorization: `Bearer ${token}` };
  // 不允许落到登录态的默认账号，读取必须绑定具体的订阅账号。
  if (!accountId || !/^[\x21-\x7e]+$/.test(accountId)) return;
  return { Authorization: `Bearer ${token}`, 'ChatGPT-Account-Id': accountId };
}

function localFailure(target: QuotaTarget, identity?: string): QuotaFailureReason | undefined {
  if (!target.url) return 'invalid_data';
  if (!identity) return target.kind === 'codex' ? 'reauthorize' : 'invalid_key';
}

export class ProviderQuotas {
  private readonly limiter = new QuotaLimiter();
  private readonly auth: QuotaAuthIdentities;
  private readonly configPath: string;
  private readonly proxy: QuotaProxyIdentity;
  private readonly load: Load;
  private readonly transport: QuotaTransport;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  // 每个现存目标最多排队一次；只有有空闲槽位时才创建实际请求。
  private readonly waiting = new Set<string>();
  private snapshot?: ProviderSnapshot;
  private configuration?: string;
  private settings?: string;
  private identities?: ReturnType<QuotaAuthIdentities['read']>;
  private catalog = quotaTargets(undefined);
  private rows = new Map<string, Row>();
  private syncing?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly dir: string, private readonly changed: (change: QuotaChange) => void, options: Options = {}) {
    this.auth = new QuotaAuthIdentities(dir);
    this.configPath = join(dir, 'provider-manager.json');
    this.proxy = new QuotaProxyIdentity(dir);
    this.load = options.load ?? ((id, kind, revision, signal) => loadManagedQuotaCredentials(dir, id, kind, revision, signal));
    this.transport = options.transport ?? createManagedQuotaTransport(dir);
    this.intervalMs = options.intervalMs ?? QUOTA_INTERVAL_MS;
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  }

  start(): void {
    if (this.timer || this.closed) return;
    queueMicrotask(() => this.configurationChanged());
    this.timer = setInterval(() => {
      this.background(this.sync().then(() => this.refresh(this.rows.keys())));
    }, this.intervalMs);
    this.timer.unref();
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    for (const row of this.rows.values()) row.job?.abort();
    this.waiting.clear();
    this.rows.clear();
  }

  configurationChanged(): void {
    this.background(this.sync());
  }

  private background(task: Promise<void>): void {
    void task.catch(() => {});
  }

  async sync(): Promise<void> {
    if (this.closed) return;
    if (this.syncing) return this.syncing;
    const stamp = quotaFileStamp(this.configPath);
    if (this.configuration === stamp) {
      this.reconcile();
      return;
    }
    this.syncing = this.reload(stamp).finally(() => { this.syncing = undefined; });
    return this.syncing;
  }

  private async reload(stamp: string): Promise<void> {
    let snapshot = await this.readSnapshot();
    if (this.closed) return;
    const current = quotaFileStamp(this.configPath);
    if (current !== stamp) {
      // 合并读取期间的变更，但不追逐持续写入的配置，也不投影未核对的快照。
      stamp = current;
      snapshot = await this.readSnapshot();
      if (this.closed) return;
      if (quotaFileStamp(this.configPath) !== stamp) snapshot = undefined;
    }
    const reset = snapshot?.revision !== this.snapshot?.revision;
    this.snapshot = snapshot;
    this.configuration = snapshot ? stamp : undefined;
    if (reset) this.catalog = quotaTargets(this.snapshot);
    this.reconcile(reset);
  }

  private async readSnapshot(): Promise<ProviderSnapshot | undefined> {
    try {
      const { readProviders } = await import('@yefengr/pi-provider-manager/managed');
      return await readProviders(this.dir);
    } catch { return undefined; }
  }

  members(group: string): readonly string[] | undefined {
    return this.catalog.groups.get(group);
  }

  item(id: string): { entry: ProviderQuota; refreshing: boolean } | undefined {
    const row = this.rows.get(id);
    if (!row) return;
    return { entry: { id, name: row.target.name, value: row.value }, refreshing: !!row.job };
  }

  refresh(ids: Iterable<string>): void {
    if (this.closed) return;
    for (const id of ids) {
      const row = this.rows.get(id);
      if (!row || row.job) continue;
      row.job = new AbortController();
      this.waiting.add(id);
      this.changed({ kind: 'item', id, refreshing: true });
    }
    this.drain();
  }

  private reconcile(reset = false): void {
    const settings = this.proxy.read();
    const identities = this.auth.read();
    if (!reset && settings === this.settings && identities === this.identities) return;
    const changed = new Set<string>();
    const toQuery: string[] = [];
    const next = new Map<string, Row>();
    for (const [id, target] of this.catalog.targets) {
      const observed = identities.get(id);
      const identity = observed?.kind === (target.kind === 'codex' ? 'codex' : 'api') ? observed.fingerprint : undefined;
      const previous = this.rows.get(id);
      if (previous && previous.identity === identity && previous.target.kind === target.kind &&
          previous.target.url?.href === target.url?.href && settings === this.settings && !(reset && previous.job)) {
        previous.target = target;
        next.set(id, previous);
        continue;
      }
      previous?.job?.abort();
      this.waiting.delete(id);
      changed.add(id);
      const reason = localFailure(target, identity);
      next.set(id, { target, identity, value: reason ? failedQuota(reason) : pending });
      if (!reason) toQuery.push(id);
    }
    for (const [id, row] of this.rows) {
      if (next.has(id)) continue;
      row.job?.abort();
      this.waiting.delete(id);
    }
    this.rows = next;
    this.settings = settings;
    this.identities = identities;
    if (reset || changed.size) this.changed({ kind: 'reset', ...(reset ? {} : { ids: changed }) });
    this.refresh(toQuery);
  }

  private drain(): void {
    const revision = this.snapshot?.revision;
    if (this.closed || !revision) return;
    while (this.limiter.available) {
      const id = this.waiting.values().next().value;
      if (id === undefined) return;
      this.waiting.delete(id);
      const row = this.rows.get(id);
      const signal = row?.job?.signal;
      if (row && signal) {
        this.background(this.limiter.run(() => this.query(id, row, revision, signal)).finally(() => this.drain()));
      }
    }
  }

  private async query(id: string, row: Row, revision: string, active: AbortSignal): Promise<void> {
    const { target, identity } = row;
    const { kind, url } = target;
    const start = performance.now();
    let running: Promise<unknown> | undefined;
    const phase = async <T>(phase: 'auth' | 'response', run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      // 排队时间不计入凭据/网络期限；超时仍等底层安全收尾再释放并发槽位。
      const signal = AbortSignal.any([active, AbortSignal.timeout(this.timeoutMs)]);
      const task = run(signal);
      running = task;
      try { return await waitForQuota(task, signal); }
      catch (error) {
        if (error instanceof QuotaRequestError) throw error;
        throw new QuotaRequestError(quotaFailureReason(error), { phase });
      }
    };
    try {
      await this.sync();
      checkQuotaAbort(active);
      const reason = localFailure(target, identity);
      if (reason) throw new QuotaRequestError(reason, { phase: 'auth' });
      const credentials = await phase('auth', (signal) => this.load(id, kind, revision, signal));
      await this.sync();
      checkQuotaAbort(active);
      const headers = credentials && headersFor(kind, credentials);
      if (!credentials || !headers || !this.auth.matches(target, identity!, credentials)) {
        throw new QuotaRequestError(kind === 'codex' ? 'reauthorize' : 'invalid_key', { phase: 'auth' });
      }
      const payload = await phase('response', (signal) => this.transport(url!, headers, signal));
      const value = quotaValue(kind, payload, credentials);
      await this.complete(id, row, value.kind === 'failed' ? this.failure(row, start, new QuotaRequestError(value.reason, { phase: 'response' })) : value);
    } catch (error) {
      if (!active.aborted) await this.complete(id, row, this.failure(row, start, error));
    } finally {
      await running?.catch(() => {});
    }
  }

  private async complete(id: string, row: Row, value: QuotaValue): Promise<void> {
    await this.sync();
    if (this.closed || this.rows.get(id) !== row) return;
    delete row.job;
    row.value = value;
    this.changed({ kind: 'item', id, refreshing: false });
  }

  private failure(row: Row, start: number, error: unknown): QuotaValue {
    const reason = quotaFailureReason(error);
    const { phase, status, viaProxy } = error instanceof QuotaRequestError ? error : {};
    process.stderr.write(`${JSON.stringify({ event: 'provider_quota_failed', template: row.target.kind, phase, reason, status, viaProxy,
      elapsed_ms: Math.max(0, Math.round(performance.now() - start)), })}\n`);
    return failedQuota(reason);
  }
}
