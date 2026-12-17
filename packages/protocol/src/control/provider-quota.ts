import { z } from 'zod';

export const quotaTemplateSchema = z.enum(['deepseek', 'sub2api']);
const amount = z.number().finite();
const currency = z.string().regex(/^[A-Z]{3,8}$/);
const period = z.enum(['5h', 'day', 'week', 'month', 'total']);
const quota = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('failed') }),
  z.strictObject({
    kind: z.literal('codex'),
    windows: z.array(z.strictObject({
      period: z.enum(['5h', 'week']),
      remainingPercent: amount.min(0).max(100),
      resetAt: z.number().int().positive().optional(),
    })).min(1).max(2),
  }),
  z.strictObject({
    kind: z.literal('deepseek'),
    balances: z.array(z.strictObject({ currency, balance: amount })).min(1).max(16),
  }),
  z.strictObject({
    kind: z.literal('sub2api'),
    plan: z.string().trim().min(1).max(100).regex(/^[^\\/\x00-\x1f\x7f-\x9f]+$/).optional(),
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
