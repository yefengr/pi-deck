import { useCallback, useState } from 'react';
import type {
  ProviderBinding,
  ProviderOperation,
  ProviderSelection,
  ProviderSnapshot,
} from '@pi-deck/protocol/control';
import type { ControlClient } from '@/lib/control/control-client';
import { useI18n } from '@/lib/i18n';

type Model = { provider: string; id: string };
type Options = {
  scope: string;
  project?: string | null;
  client?: ControlClient | null;
  model?: Model | null;
  binding?: ProviderBinding;
  live: boolean;
  updated: (snapshot: ProviderSnapshot) => void;
  apply: (selection: ProviderSelection) => Promise<ProviderBinding | undefined>;
  notify: (text: string) => void;
};

// 配置只用来补充与实际绑定一致的渠道类型，不能覆盖 Worker 返回的账号、失效状态或未选择状态。
function routeLabel(
  group: ProviderSnapshot['groups'][number] | undefined,
  snapshot: ProviderSnapshot | undefined,
  model: Model | null | undefined,
  en: boolean,
  binding?: ProviderBinding,
) {
  if (binding?.stale) return en ? 'Binding expired' : '绑定已失效';
  if (model && model.provider !== 'pm') return en ? 'Unmanaged model' : '非受管模型';
  const route = group?.routes.find((item) => item.modelId === model?.id);
  const name = route?.providerId
    ? snapshot?.providers.find((item) => item.id === route.providerId)?.name
    : snapshot?.codexAccounts.find((item) => item.id === group?.codexAccountId)?.name;
  if (!route || !name || (binding && name !== binding.channel)) return binding?.channel;
  return `${route.providerId ? 'API Key' : en ? 'Codex subscription' : 'Codex 订阅'} · ${name}`;
}

export function useProviderControls({ scope, project, client, model, binding, live, updated, apply, notify }: Options) {
  const { locale } = useI18n();
  const en = locale === 'en';
  const unavailable = en ? 'Select an online computer and project' : '请选择在线电脑与项目';
  const [last, setLast] = useState<{ scope: string; snapshot: ProviderSnapshot }>();
  const snapshot = last?.scope === scope ? last.snapshot : undefined;
  const request = useCallback(
    async (op: ProviderOperation) => {
      if (!project || !client) return { error: unavailable };
      const result = await client.providers(project, op);
      if ('snapshot' in result) setLast({ scope, snapshot: result.snapshot });
      return result;
    },
    [client, project, scope, unavailable],
  );
  const read = useCallback(async () => {
    const result = await request({ kind: 'read' });
    if (!('snapshot' in result)) throw new Error(unavailable);
    return result.snapshot;
  }, [request, unavailable]);
  async function execute(op: ProviderOperation) {
    const result = await request(op);
    if (op.kind !== 'read' && 'snapshot' in result) updated(result.snapshot);
    return result;
  }
  async function select(selection: ProviderSelection) {
    const actual = await apply(selection);
    const group = snapshot?.groups.find((item) => item.id === selection.groupId);
    const name = actual?.groupName ?? group?.name;
    const channel = routeLabel(group, snapshot, model, en, actual);
    notify(
      [en ? `Applied ${name ?? 'group'}` : name ? `已应用「${name}」` : '已应用分组', channel]
        .filter(Boolean)
        .join(' · '),
    );
  }
  const current = snapshot?.groups.find((item) => item.id === binding?.groupId);
  const channel = live && binding ? routeLabel(current, snapshot, model, en, binding) : undefined;
  return { scope, read, select, execute, unavailable, binding, channel };
}
