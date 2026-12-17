import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ProjectModelChoice,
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
  version: number;
  saved: (choice: ProjectModelChoice, revision: string) => void;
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
    : snapshot?.codexAccounts.find((item) => item.id === route?.accountId)?.name;
  if (!route || !name || (binding && name !== binding.channel)) return binding?.channel;
  return `${route.providerId ? 'API Key' : en ? 'Codex subscription' : 'Codex 订阅'} · ${name}`;
}

export function useProviderControls({ scope, project, client, model, binding, live, version, saved, updated, apply, notify }: Options) {
  const { locale } = useI18n();
  const en = locale === 'en';
  const unavailable = en ? 'Select an online computer and project' : '请选择在线电脑与项目';
  const [last, setLast] = useState<{ scope: string; snapshot: ProviderSnapshot }>();
  const snapshot = last?.scope === scope ? last.snapshot : undefined;
  const target = useMemo(() => ({ scope, client, project }), [scope, client, project]);
  const active = useRef<typeof target | null>(target);
  useLayoutEffect(() => {
    active.current = target;
    return () => { active.current = null; };
  }, [target]);
  const request = useCallback(
    async (op: ProviderOperation) => {
      if (!project || !client) return { error: unavailable };
      const result = await client.providers(project, op);
      if (active.current !== target) throw new Error(unavailable);
      if ('snapshot' in result) setLast({ scope, snapshot: result.snapshot });
      return result;
    },
    [client, project, scope, unavailable, target],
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
  const quotaSource = useMemo(() => live && project && client ? {
    scope: JSON.stringify([scope, version, client.channelId]),
    async read(groupId: string, refresh: boolean) {
      const response = await request({ kind: 'quotas', groupId, refresh });
      if (!('quotas' in response) || response.groupId !== groupId) throw new Error(unavailable);
      return response.quotas;
    },
  } : undefined, [scope, live, version, project, client, request, unavailable]);
  async function saveDefault(choice: ProjectModelChoice, revision: string) {
    try {
      const result = await request({ kind: 'save_default', choice, revision });
      if (!('projectDefault' in result)) throw new Error(unavailable);
      const actual = result.projectDefault;
      if (actual.groupId !== choice.groupId || actual.provider !== choice.provider || actual.modelId !== choice.modelId ||
        actual.thinkingLevel !== choice.thinkingLevel) throw new Error(unavailable);
      saved(actual, revision);
      notify(en ? 'Project default saved' : '已设为项目默认');
    } catch {
      if (active.current === target) notify(en ? 'Could not save. Check the model and try again.' : '保存失败，请检查模型并重试');
      throw new Error(unavailable);
    }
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
  return { scope, read, select, execute, unavailable, binding, channel, saveDefault, quotaSource };
}
