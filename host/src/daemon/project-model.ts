import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ProjectModelChoice, ProviderSelection, ProviderSnapshot } from '@pi-deck/protocol/control';
import type { StartRequest } from './supervisor-journal.js';
import { DeckError, type Project } from './store.js';

type Saved = NonNullable<Project['modelDefault']>;
export type LaunchSelection = { modelChoice?: ProjectModelChoice; providerSelection?: ProviderSelection };

const routeHash = (identity?: string[]) => identity && createHash('sha256').update(JSON.stringify(identity)).digest('hex');

// 冷查询不能调用 readProviders：其独立 SDK 凭据运行时会创建 auth 文件并加锁。
export async function inspectPreviewRoute(dir: string, choice: ProjectModelChoice) {
  const [{ readStoredCredential }, { credentialId, loadProviderConfig, NATIVE_OAUTH_KIND }, { checkRevision }] = await Promise.all([
    import('@earendil-works/pi-coding-agent'), import('@yefengr/pi-provider-manager/storage'), import('@yefengr/pi-provider-manager/managed'),
  ]);
  const path = join(dir, 'provider-manager.json');
  // 锁定版本只公开校验函数，不公开 revision 生成。预览需要拿到非激活组的版本，
  // 用同一输入生成后交由 Provider Manager 校验；原子替换期间不拼接旧配置和新 inode。
  const version = () => {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    return `${stat?.ino}:${stat?.mtimeNs}`;
  };
  const before = version();
  const config = await loadProviderConfig(path);
  if (before !== version()) throw new DeckError('stale');
  const revision = createHash('sha256').update(`${before}:${JSON.stringify(config)}`).digest('hex');
  try { checkRevision(config, revision, dir); } catch { throw new DeckError('stale'); }
  const group = config.groups?.find((item) => item.id === choice.groupId);
  const selection = group?.routes.length ? { groupId: group.id, revision } : undefined;
  let identity: string[] | undefined;
  if (choice.provider === 'pm') {
    const route = group?.routes.find(({ modelId }) => modelId === choice.modelId);
    const slot = (id: string) => readStoredCredential(credentialId(id), join(dir, 'auth.json'));
    if (route?.kind === NATIVE_OAUTH_KIND) {
      const credential = config.codexAccounts.some(({ id }) => id === route.accountId) ? slot(route.accountId) : undefined;
      if (credential?.type === 'oauth' && typeof credential.accountId === 'string' && credential.accountId) {
        identity = [route.provider, route.accountId, credential.accountId];
      }
    } else if (route) {
      const supplier = config.providers.find(({ id }) => id === route.providerId);
      if (supplier && slot(supplier.id)?.type === 'api_key') identity = [supplier.id, supplier.provider, supplier.baseUrl];
    }
  } else if (selection || (!choice.groupId && !config.activeGroupId)) {
    identity = [choice.provider, choice.modelId];
  }
  return { route: routeHash(identity), selection };
}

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
  return { route: routeHash(identity), selection, revision: snapshot.revision };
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
