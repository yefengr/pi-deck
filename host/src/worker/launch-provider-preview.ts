import { join } from 'node:path';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { launchWireModelSchema, projectLaunchSchema, type LaunchWireModel, type ProviderSelection } from '@pi-deck/protocol/control';

const previewSchema = projectLaunchSchema.shape.provider_preview.unwrap();
const channelSchema = launchWireModelSchema.shape.channel.unwrap();
const controls = /[\x7f-\x9f]/;

export async function launchProviderPreview(agentDir: string, runtime: ModelRuntime, selection: ProviderSelection) {
  const [{ checkRevision }, { credentialId, loadProviderConfig, NATIVE_OAUTH_KIND }] = await Promise.all([
    import('@yefengr/pi-provider-manager/managed'), import('@yefengr/pi-provider-manager/storage'),
  ]);
  const channels = new Map<string, NonNullable<LaunchWireModel['channel']>>();
  try {
    const [config, credentials] = await Promise.all([
      loadProviderConfig(join(agentDir, 'provider-manager.json')), runtime.listCredentials(),
    ]);
    checkRevision(config, selection.revision, agentDir);
    const group = config.groups?.find(({ id }) => id === selection.groupId);
    if (!group) return;
    const types = new Map(credentials.map(({ providerId, type }) => [providerId, type]));
    const configured = (id: string | undefined, type: string) => !!id && types.get(credentialId(id)) === type;
    const account = (id: string | undefined) => configured(id, 'oauth')
      ? config.codexAccounts.find((candidate) => candidate.id === id)?.name : undefined;
    for (const route of group.routes) {
      const codex = route.kind === NATIVE_OAUTH_KIND;
      const name = codex ? account(route.accountId) : configured(route.providerId, 'api_key')
        ? config.providers.find(({ id, provider }) => id === route.providerId && provider === route.provider)?.name : undefined;
      if (!name || controls.test(name)) continue;
      const channel = channelSchema.safeParse({ kind: codex ? 'codex' : 'api_key', name }).data;
      if (channel) channels.set(route.modelId, channel);
    }
    const imageAccount = account(group.imageAccountId);
    const imageName = imageAccount && !controls.test(imageAccount) ? previewSchema.shape.imageAccount.safeParse(imageAccount).data : undefined;
    const preview = controls.test(group.name) ? undefined : previewSchema.safeParse({
      groupName: group.name, ...(imageName ? { imageAccount: imageName } : {}),
    }).data;
    return { preview, channels };
  } catch { /* 版本不一致或无法只读核验：省略展示信息，不影响已有模型检查。 */ }
}
