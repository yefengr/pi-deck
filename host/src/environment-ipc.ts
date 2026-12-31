import { z } from 'zod';

export const commandName = z.string().max(96).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/);
export const environmentQuery = z.strictObject({
  type: z.literal('environment_query'), id: z.uuid(), name: commandName, sessionId: z.uuid().optional(),
  cwd: z.string().min(1).max(4096), dev: z.string().min(1), ino: z.string().min(1),
});
export type EnvironmentQuery = z.infer<typeof environmentQuery>;
export const commandCategory = z.enum(['file', 'command', 'function', 'alias', 'builtin', 'reserved', 'keyword', 'not-found', 'unknown']);
const source = z.string().min(1).max(4096).refine(value => !value.startsWith('/'));
const candidates = z.array(z.strictObject({ source, executable: z.boolean(), product: z.boolean() })).max(32);
export const environmentResult = z.strictObject({
  type: z.literal('environment_result'), id: z.uuid(),
  result: z.strictObject({
    cwd: source, login_shell: source, shell: source, command_prefix: z.boolean(),
    login_category: commandCategory.optional(), bash_path: candidates, extension_path: candidates,
  }),
});
export type EnvironmentReport = z.infer<typeof environmentResult>['result'];
