import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderSnapshot } from '@pi-deck/protocol/control';
import { httpBase } from './provider-quota-http.js';
import type { QuotaCredentials, QuotaKind } from './provider-quota-values.js';

export const MAX_QUOTA_ROWS = 256;
const CODEX_USAGE = 'https://chatgpt.com/backend-api/wham/usage';
const DEEPSEEK_ORIGIN = 'https://api.deepseek.com';
const SUB2_USAGE = '/v1/usage';
const CODEX_CLAIM = 'https://api.openai.com/auth';
export type QuotaTarget = { id: string; name: string; kind: QuotaKind; url: URL | undefined };

function providerUrl(baseUrl: string, kind: 'deepseek' | 'sub2api'): URL | undefined {
  const url = httpBase(baseUrl);
  if (!url) return;
  if (kind === 'deepseek') return url.origin === DEEPSEEK_ORIGIN ? new URL(`${DEEPSEEK_ORIGIN}/user/balance`) : undefined;
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') + SUB2_USAGE;
  return url;
}

export function quotaTargets(snapshot: ProviderSnapshot | undefined) {
  const groups = new Map<string, string[]>();
  const targets = new Map<string, QuotaTarget>();
  if (!snapshot) return { groups, targets };
  const providers = new Map(snapshot.providers.map(({ id, name, baseUrl, quotaTemplate }) => [id, { id, name, baseUrl, quotaTemplate }]));
  const accounts = new Map(snapshot.codexAccounts.map(({ id, name }) => [id, { id, name }]));
  for (const group of snapshot.groups) {
    const ids = new Set<string>();
    const codex = (id: string) => {
      const account = accounts.get(id);
      if (!account) return;
      ids.add(id);
      if (!targets.has(id)) targets.set(id, { ...account, kind: 'codex', url: new URL(CODEX_USAGE) });
    };
    for (const route of group.routes) {
      if (route.accountId && route.provider === 'openai-codex') codex(route.accountId);
      if (!route.providerId) continue;
      const provider = providers.get(route.providerId);
      const kind = provider?.quotaTemplate;
      if (!provider || !kind) continue;
      ids.add(provider.id);
      if (!targets.has(provider.id)) targets.set(provider.id, {
        id: provider.id, name: provider.name, kind, url: providerUrl(provider.baseUrl, kind),
      });
    }
    if (group.imageAccountId) codex(group.imageAccountId);
    groups.set(group.id, [...ids]);
  }
  return { groups, targets };
}

export function quotaFileStamp(path: string): string {
  try {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}` : '';
  } catch { return ''; }
}

export class QuotaProxyIdentity {
  private readonly file: string;
  private readonly secret = randomBytes(32);
  private stamp?: string;
  private identity = '';

  constructor(dir: string) {
    this.file = join(dir, 'settings.json');
  }

  read(): string {
    const stamp = quotaFileStamp(this.file);
    if (stamp === this.stamp) return this.identity;
    let proxy: unknown;
    try {
      if (stamp) {
        const settings = JSON.parse(readFileSync(this.file, 'utf8'));
        proxy = settings?.httpProxy;
        if (typeof proxy === 'string') proxy = proxy.trim() || undefined;
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) proxy = false;
      }
    } catch { proxy = false; }
    // 只对代理配置变化失效；Pi 保存模型偏好等无关设置无需重查额度。
    this.identity = createHmac('sha256', this.secret).update(JSON.stringify({ proxy })).digest('hex');
    this.stamp = stamp;
    return this.identity;
  }
}

function codexIdentity(input: Record<string, unknown>) {
  if (typeof input.accountId !== 'string' || !input.accountId || typeof input.access !== 'string') return;
  try {
    const claims = JSON.parse(Buffer.from(input.access.split('.')[1]!, 'base64url').toString('utf8'));
    if (claims?.[CODEX_CLAIM]?.chatgpt_account_id === input.accountId) return input.accountId;
  } catch { /* 无法核对身份就不投影旧账号的额度。 */ }
}

type Identity = { kind: 'codex' | 'api'; fingerprint: string };

export class QuotaAuthIdentities {
  private readonly file: string;
  private readonly secret = randomBytes(32);
  private stamp?: string;
  private identities = new Map<string, Identity>();

  constructor(dir: string) {
    this.file = join(dir, 'auth.json');
  }

  read(): ReadonlyMap<string, Identity> {
    const stamp = quotaFileStamp(this.file);
    if (stamp === this.stamp) return this.identities;
    const identities = new Map<string, Identity>();
    try {
      if (stamp) {
        const input = JSON.parse(readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
        for (const [slot, raw] of Object.entries(input)) {
          if (!slot.startsWith('pm-') || !raw || typeof raw !== 'object') continue;
          const value = raw as Record<string, unknown>;
          if (value.type === 'api_key' && typeof value.key === 'string' && value.key) {
            identities.set(slot.slice(3), { kind: 'api', fingerprint: this.hash(JSON.stringify([value.key, value.env])) });
          } else if (value.type === 'oauth') {
            // SDK 续期会同时替换 access/refresh；额度归属只在已核对账号变化时失效。
            const identity = codexIdentity(value);
            if (identity) identities.set(slot.slice(3), { kind: 'codex', fingerprint: this.hash(identity) });
          }
        }
      }
    } catch { /* 文件不可用时不沿用任何旧身份。 */ }
    this.stamp = stamp;
    this.identities = identities;
    return identities;
  }

  matches(target: QuotaTarget, fingerprint: string, credentials: QuotaCredentials): boolean {
    return target.kind !== 'codex' || (!!credentials.accountId && this.hash(credentials.accountId) === fingerprint);
  }

  private hash(value: string): string {
    // 仅保存本进程密钥化指纹，不保留凭据，不把它写入日志或协议。
    return createHmac('sha256', this.secret).update(value).digest('hex');
  }
}
