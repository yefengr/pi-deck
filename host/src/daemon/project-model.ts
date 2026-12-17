import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ProjectModelChoice, ProviderSelection, ProviderSnapshot } from '@pi-deck/protocol/control';
import type { StartRequest } from './supervisor-journal.js';
import { DeckError, type Project } from './store.js';

type Saved = NonNullable<Project['modelDefault']>;
export type LaunchSelection = { modelChoice?: ProjectModelChoice; providerSelection?: ProviderSelection };

// 别名、其他线路或余额模板变更不废弃默认；相同模型换了付费目标则必须重新选择。
export async function inspectRoute(dir: string, choice: ProjectModelChoice) {
  const { readProviders } = await import('@yefengr/pi-provider-manager/managed');
  const snapshot: ProviderSnapshot = await readProviders(dir);
  const group = snapshot.groups.find((g) => g.id === choice.groupId);
  const selection = group?.routes.length ? { groupId: group.id, revision: snapshot.revision } : undefined;
  let identity: string[] | undefined;
  if (choice.provider === 'pm') {
    const route = group?.routes.find((r) => r.modelId === choice.modelId);
    const supplier = snapshot.providers.find((p) => p.id === route?.providerId);
    if (supplier?.configured) identity = [supplier.id, supplier.provider, supplier.baseUrl];
    if (route?.accountId && snapshot.codexAccounts.some((a) => a.id === route.accountId && a.configured)) {
      const { readStoredCredential } = await import('@earendil-works/pi-coding-agent');
      const { credentialId } = await import('@yefengr/pi-provider-manager/storage');
      const slot = readStoredCredential(credentialId(route.accountId), join(dir, 'auth.json'));
      if (slot?.type === 'oauth' && typeof slot.accountId === 'string' && slot.accountId) {
        identity = [route.provider, route.accountId, slot.accountId];
      }
    }
  } else if (selection || (!choice.groupId && !snapshot.activeGroupId)) {
    identity = [choice.provider, choice.modelId];
  }
  const route = identity && createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return { route, selection, revision: snapshot.revision };
}

export async function resolveLaunch(
  dir: string, request: Extract<StartRequest, { type: 'start_slot' }>, saved?: Saved,
): Promise<LaunchSelection> {
  const { provider_selection: selection, model_choice: manual, expected_default: expected } = request;
  if (manual || (!expected && selection)) return { providerSelection: selection, modelChoice: manual };
  if (expected && !isDeepStrictEqual(expected, saved?.choice)) throw new DeckError('stale');
  if (!saved) return {};
  const actual = await inspectRoute(dir, saved.choice);
  if (actual.route !== saved.route) throw new DeckError('missing_credentials');
  if (selection && !isDeepStrictEqual(actual.selection, selection)) throw new DeckError('stale');
  return { providerSelection: actual.selection, modelChoice: saved.choice };
}
