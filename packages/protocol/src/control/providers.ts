import { z } from 'zod';
import { MAX_ID_CHARS, thinkingLevelSchema } from '../session/schema.js';
import { uuidSchema } from '../outer/fields.js';
import { quotaTemplateSchema } from './provider-quota.js';
export * from './provider-quota.js';
const id = z.uuid(),
  name = z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^\x00-\x1f\\/]+$/),
  revision = z.string().regex(/^[a-f0-9]{64}$/);
const provider = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  modelId = z
    .string()
    .min(1)
    .max(512)
    .regex(/^[^/\\\x00-\x1f][^\x00-\x1f]*$/);
const baseUrl = z
  .url({ protocol: /^https?$/ })
  .max(2048)
  .refine((s) => {
    const u = new URL(s);
    return !u.username && !u.password && !u.search && !u.hash;
  });
const apiKey = z.string().min(1).max(8192),
  account = { id, name, configured: z.boolean() },
  source = { provider, providerId: id.optional(), accountId: id.optional() },
  route = { ...source, modelId };
function validSource(s: { provider: string; accountId?: string; providerId?: string }) {
  return s.provider === 'openai-codex' ? !!s.accountId && !s.providerId : !!s.providerId && !s.accountId;
}
const choiceText = z.string().min(1).max(MAX_ID_CHARS).regex(/^[^/\\\x00-\x1f][^\\\x00-\x1f\x7f-\x9f]*$/);
export const projectModelChoiceSchema = z.strictObject({
  groupId: id.nullable(), provider: choiceText.max(128), modelId: choiceText, thinkingLevel: thinkingLevelSchema,
}).refine((s) => s.provider !== 'openai-codex' && !s.provider.startsWith('pm-line-') && (s.provider !== 'pm' || !!s.groupId));
export type ProjectModelChoice = z.infer<typeof projectModelChoiceSchema>;
export const providerSelectionSchema = z.strictObject({ groupId: id, revision });
export const providerBindingSchema = z.strictObject({
  groupId: id.nullable(),
  groupName: name.optional(),
  stale: z.boolean(),
  channel: name.optional(),
  imageAccount: name.optional(),
});
export const providerSnapshotSchema = z.strictObject({
  revision,
  activeGroupId: id.optional(),
  projectDefault: projectModelChoiceSchema.optional(),
  providers: z.array(z.strictObject({ ...account, provider, baseUrl, quotaTemplate: quotaTemplateSchema.optional() })),
  codexAccounts: z.array(z.strictObject(account)),
  groups: z.array(z.strictObject({ id, name, imageAccountId: id.optional(), routes: z.array(z.strictObject(route).refine(validSource)) })),
  catalog: z.array(z.strictObject({ provider, modelId, name: z.string().max(512).regex(/^[^\x00-\x1f]*$/) })).max(5000),
});
const mutation = z.union([
  z.strictObject({ kind: z.literal('add_provider'), name, provider, baseUrl, apiKey, quotaTemplate: quotaTemplateSchema.optional() }),
  z.strictObject({ kind: z.literal('edit_provider'), id, name, baseUrl, quotaTemplate: quotaTemplateSchema.optional() }),
  z.strictObject({ kind: z.literal('set_key'), id, apiKey }),
  z.strictObject({ kind: z.enum(['delete_provider', 'delete_account', 'delete_group', 'default_group']), id }),
  z.strictObject({ kind: z.enum(['rename_account', 'rename_group']), id, name }),
  z.strictObject({ kind: z.literal('add_group'), name, copyId: id.optional() }),
  z.strictObject({ kind: z.literal('bind_image'), id, accountId: id.nullable() }),
  z.strictObject({ kind: z.literal('set_route'), id, ...route }).refine(validSource),
  z.strictObject({ kind: z.literal('add_routes'), id, ...source,
    modelIds: z.array(modelId).min(1).max(100).refine((ids) => new Set(ids).size === ids.length),
  }).refine(validSource),
  z.strictObject({ kind: z.literal('remove_route'), id, modelId }),
]);
export const providerOperationSchema = z.union([
  z.strictObject({ kind: z.literal('read'), offset: z.number().int().nonnegative().max(5000).optional() }),
  z.strictObject({ kind: z.literal('update'), revision, mutation }),
  z.strictObject({ kind: z.literal('save_default'), revision, choice: projectModelChoiceSchema }),
  z.strictObject({
    kind: z.literal('quotas'),
    action: z.enum(['subscribe', 'renew', 'unsubscribe', 'refresh']),
    groupId: id,
    subscriptionId: uuidSchema,
  }),
  z.strictObject({ kind: z.literal('authorize'), flowId: id, revision, name, id: id.optional() }),
  z.strictObject({ kind: z.enum(['poll', 'cancel']), flowId: id }),
]);
export const providerResultSchema = z.union([
  z.strictObject({ projectDefault: projectModelChoiceSchema }),
  z.strictObject({ quotaSubscriptionId: uuidSchema }),
  z.strictObject({ snapshot: providerSnapshotSchema, next: z.number().int().positive().optional() }),
  z.strictObject({
    authorization: z.strictObject({
      flowId: id,
      userCode: z.string().regex(/^[A-Za-z0-9-]{4,32}$/),
      url: z.literal('https://auth.openai.com/codex/device'),
    }),
  }),
  z.strictObject({ error: name }),
]);
export type ProviderSnapshot = z.infer<typeof providerSnapshotSchema>;
export type ProviderOperation = z.infer<typeof providerOperationSchema>;
export type ProviderResult = z.infer<typeof providerResultSchema>;
export type ProviderMutation = z.infer<typeof mutation>;
export type ProviderBinding = z.infer<typeof providerBindingSchema>;
export type ProviderSelection = z.infer<typeof providerSelectionSchema>;
