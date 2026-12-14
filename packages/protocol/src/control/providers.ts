import { z } from 'zod';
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
  route = { provider, modelId, providerId: id.optional() };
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
  providers: z.array(z.strictObject({ ...account, provider, baseUrl })),
  codexAccounts: z.array(z.strictObject(account)),
  groups: z.array(z.strictObject({ id, name, codexAccountId: id.optional(), routes: z.array(z.strictObject(route)) })),
  catalog: z.array(z.strictObject({ provider, modelId })).max(5000),
});
const mutation = z.union([
  z.strictObject({ kind: z.literal('add_provider'), name, provider, baseUrl, apiKey }),
  z.strictObject({ kind: z.literal('edit_provider'), id, name, baseUrl }),
  z.strictObject({ kind: z.literal('set_key'), id, apiKey }),
  z.strictObject({ kind: z.enum(['delete_provider', 'delete_account', 'delete_group', 'default_group']), id }),
  z.strictObject({ kind: z.enum(['rename_account', 'rename_group']), id, name }),
  z.strictObject({ kind: z.literal('add_group'), name, copyId: id.optional() }),
  z.strictObject({ kind: z.literal('bind_account'), id, accountId: id.nullable() }),
  z.strictObject({ kind: z.literal('set_route'), id, ...route, accountId: id.optional() }),
  z.strictObject({ kind: z.literal('remove_route'), id, modelId }),
]);
export const providerOperationSchema = z.union([
  z.strictObject({ kind: z.literal('read'), offset: z.number().int().nonnegative().max(5000).optional() }),
  z.strictObject({ kind: z.literal('update'), revision, mutation }),
  z.strictObject({ kind: z.literal('authorize'), flowId: id, revision, name, id: id.optional() }),
  z.strictObject({ kind: z.enum(['poll', 'cancel']), flowId: id }),
]);
export const providerResultSchema = z.union([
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
