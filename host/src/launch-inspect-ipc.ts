import { z } from 'zod';
import { projectLaunchSchema, providerSelectionSchema, launchWireCommandSchema, launchWireModelSchema, MAX_LAUNCH_COMMANDS } from '@pi-deck/protocol/control';
import { thinkingLevelSchema } from '@pi-deck/protocol/session';

export const LAUNCH_INSPECT_ARG = '--launch-inspect';
const path = z.string().min(1).max(4096);
const identity = z.string().regex(/^\d{1,32}$/);

export const launchInspectRequestSchema = z.strictObject({
  type: z.literal('launch_inspect'), providerSelection:providerSelectionSchema.optional(), cwd: path, agentDir: path, dev: identity, ino: identity,
});
export type LaunchInspectRequest = z.infer<typeof launchInspectRequestSchema>;

export const launchCatalogSchema = z.strictObject({
  provider_selection: providerSelectionSchema.optional(), provider_preview: projectLaunchSchema.shape.provider_preview,
  models: z.array(launchWireModelSchema), default_model: launchWireModelSchema.optional(),
  thinking_level: thinkingLevelSchema.optional(), commands: z.array(launchWireCommandSchema).max(MAX_LAUNCH_COMMANDS),
  truncated: z.boolean(),
});
export type LaunchCatalog = z.infer<typeof launchCatalogSchema>;
