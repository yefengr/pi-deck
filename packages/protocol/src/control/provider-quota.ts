import { z } from 'zod';
import { safeIntegerSchema } from '../outer/fields.js';

export const QUOTA_SUBSCRIPTION_LEASE_MS = 30 * 60_000;
export const QUOTA_SUBSCRIPTION_RENEW_MS = 10 * 60_000;

export const quotaTemplateSchema = z.enum(['deepseek', 'sub2api']);
export const quotaFailureReasonSchema = z.enum([
  'connection_failed', 'timeout', 'reauthorize', 'invalid_key', 'forbidden',
  'rate_limited', 'unavailable', 'invalid_data', 'query_failed',
]);
export type QuotaFailureReason = z.infer<typeof quotaFailureReasonSchema>;

const amount = z.number().finite();
const currency = z.string().regex(/^[A-Z]{3,8}$/);
const period = z.enum(['5h', 'day', 'week', 'month', 'total']);
const positiveInteger = safeIntegerSchema.min(1);
const MAX_PLAN_CHARS = 100;
const safePlanCharacters = /^[^\\/\x00-\x1f\x7f-\x9f]+$/;
const quota = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pending') }),
  z.strictObject({ kind: z.literal('failed'), reason: quotaFailureReasonSchema }),
  z.strictObject({
    kind: z.literal('codex'),
    plan: z.string().max(MAX_PLAN_CHARS).regex(safePlanCharacters).trim().min(1).optional(),
    windows: z.array(z.strictObject({
      windowSeconds: positiveInteger,
      remainingPercent: amount.min(0).max(100),
      resetAt: positiveInteger.optional(),
    })).min(1).max(2),
  }),
  z.strictObject({
    kind: z.literal('deepseek'),
    balances: z.array(z.strictObject({ currency, balance: amount })).min(1).max(16),
  }),
  z.strictObject({
    kind: z.literal('sub2api'),
    plan: z.string().trim().min(1).max(MAX_PLAN_CHARS).regex(safePlanCharacters).optional(),
    currency: currency.optional(),
    balance: amount.optional(),
    remaining: amount.optional(),
    limits: z.array(z.strictObject({ period, used: amount.nonnegative(), total: amount.positive() })).min(1).max(8).optional(),
  }).refine((v) => v.plan !== undefined || v.balance !== undefined || v.remaining !== undefined || v.limits !== undefined),
]);
export const providerQuotaSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().trim().min(1).max(120).regex(/^[^\\/\x00-\x1f]+$/),
  value: quota,
});
export type ProviderQuota = z.infer<typeof providerQuotaSchema>;
export type QuotaTemplate = z.infer<typeof quotaTemplateSchema>;
