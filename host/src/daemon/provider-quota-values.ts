import { providerQuotaSchema, type ProviderQuota, type QuotaFailureReason } from '@pi-deck/protocol/control';

export type QuotaValue = ProviderQuota['value'];
export type QuotaKind = Extract<QuotaValue['kind'], 'codex' | 'deepseek' | 'sub2api'>;
export type QuotaCredentials = { token: string; accountId?: string };
export const failedQuota = (reason: QuotaFailureReason) => ({ kind: 'failed', reason } as const);

type CodexWindow = Extract<QuotaValue, { kind: 'codex' }>['windows'][number];
type Sub2Limit = NonNullable<Extract<QuotaValue, { kind: 'sub2api' }>['limits']>[number];
const MILLISECONDS_PER_SECOND = 1000;
const SUB2_PERIODS = new Map<string, Sub2Limit['period']>([['5h', '5h'], ['1d', 'day'], ['7d', 'week']]);
const MAX_CURRENCIES = 16;
const CURRENCY = /^[A-Z]{3,8}$/;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function number(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function codex(payload: Record<string, unknown>, credentials: QuotaCredentials) {
  if (payload.account_id != null && payload.account_id !== credentials.accountId) return failedQuota('reauthorize');
  const limit = object(payload.rate_limit);
  const windows: CodexWindow[] = [];
  for (const input of [limit?.primary_window, limit?.secondary_window]) {
    const window = object(input);
    const windowSeconds = number(window?.limit_window_seconds);
    const used = number(window?.used_percent);
    if (windowSeconds === undefined || windowSeconds <= 0 || !Number.isSafeInteger(windowSeconds) ||
        used === undefined || used < 0 || used > 100) continue;
    const reset = number(window?.reset_at) ?? 0;
    const resetAt = reset * MILLISECONDS_PER_SECOND;
    windows.push({ windowSeconds, remainingPercent: 100 - used,
      ...(Number.isSafeInteger(reset) && resetAt > 0 && Number.isSafeInteger(resetAt) ? { resetAt } : {}),
    });
  }
  const plan = planName(payload.plan_type, credentials.token, credentials.accountId);
  return { kind: 'codex', windows, ...(plan ? { plan } : {}) };
}

function deepseek(payload: Record<string, unknown>) {
  if (!Array.isArray(payload.balance_infos)) return;
  const balances = new Map<string, { currency: string; balance: number }>();
  for (const item of payload.balance_infos) {
    const { currency, total_balance: amount } = object(item) ?? {};
    if (typeof currency !== 'string' || !CURRENCY.test(currency) || balances.has(currency) ||
        typeof amount !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(amount)) continue;
    const balance = number(Number(amount));
    if (balance !== undefined) balances.set(currency, { currency, balance });
    if (balances.size === MAX_CURRENCIES) break;
  }
  return { kind: 'deepseek', balances: [...balances.values()] };
}

function planName(input: unknown, token: string, accountId?: string) {
  if (typeof input !== 'string') return;
  const name = input.trim();
  // 仅保留展示名，不传控制字符、路径、链接或回显的凭据。
  if (!name || name.length > 100 || /[:\\/\p{Cc}\p{Cf}]/u.test(name) || name.includes(token) ||
      (accountId && name.includes(accountId))) return;
  return name;
}

function addLimit(limits: Map<Sub2Limit['period'], Sub2Limit>, period: Sub2Limit['period'], usedInput: unknown, totalInput: unknown) {
  const used = number(usedInput), total = number(totalInput);
  if (!limits.has(period) && used !== undefined && used >= 0 && total !== undefined && total > 0) {
    limits.set(period, { period, used, total });
  }
}

function sub2api(payload: Record<string, unknown>, token: string) {
  if (payload.mode !== 'quota_limited' && payload.mode !== 'unrestricted') return;
  if (payload.status === 'expired') return failedQuota('invalid_key');
  if (payload.isValid === false) return failedQuota('forbidden');
  if (payload.isValid !== true) return;
  const limits = new Map<Sub2Limit['period'], Sub2Limit>();
  let balance: number | undefined;
  let plan: string | undefined;
  let remaining = number(payload.remaining);
  if (payload.mode === 'quota_limited') {
    if (payload.status !== 'active' && payload.status !== 'quota_exhausted') return;
    const quota = object(payload.quota);
    remaining ??= number(quota?.remaining);
    addLimit(limits, 'total', quota?.used, quota?.limit);
    for (const item of Array.isArray(payload.rate_limits) ? payload.rate_limits : []) {
      const entry = object(item);
      const period = typeof entry?.window === 'string' ? SUB2_PERIODS.get(entry.window) : undefined;
      if (period) addLimit(limits, period, entry?.used, entry?.limit);
    }
  } else {
    plan = planName(payload.planName, token);
    balance = number(payload.balance);
    if (remaining === -1 || (balance !== undefined && remaining === balance)) remaining = undefined;
    const subscription = object(payload.subscription);
    addLimit(limits, 'day', subscription?.daily_usage_usd, subscription?.daily_limit_usd);
    addLimit(limits, 'week', subscription?.weekly_usage_usd, subscription?.weekly_limit_usd);
    addLimit(limits, 'month', subscription?.monthly_usage_usd, subscription?.monthly_limit_usd);
  }
  return {
    kind: 'sub2api',
    ...(plan !== undefined ? { plan } : {}),
    ...(balance !== undefined ? { balance } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(payload.unit === 'USD' || limits.size ? { currency: 'USD' } : {}),
    ...(limits.size ? { limits: [...limits.values()] } : {}),
  };
}

export function quotaValue(kind: QuotaKind, result: unknown, credentials: QuotaCredentials): QuotaValue {
  const payload = object(result);
  if (!payload) return failedQuota('invalid_data');
  const value = kind === 'codex' ? codex(payload, credentials)
    : kind === 'deepseek' ? deepseek(payload) : sub2api(payload, credentials.token);
  const parsed = providerQuotaSchema.shape.value.safeParse(value);
  return parsed.success ? parsed.data : failedQuota('invalid_data');
}
