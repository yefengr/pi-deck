import { useEffect, useState } from 'react';
import type { ProjectModelChoice, ProviderBinding, ProviderSelection, ProviderSnapshot } from '@pi-deck/protocol/control';
import { Check, Layers } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import { ComposerPanelItem } from './composer-menu-state';

export type ProviderContext = {
  scope: string;
  binding?: ProviderBinding;
  read: () => Promise<ProviderSnapshot>;
  select: (selection: ProviderSelection) => Promise<void>;
  chooseModelRequest?: number;
  invalidDefault?: ProjectModelChoice;
  unavailableDefault?: ProjectModelChoice;
  saveDefault?: (choice: ProjectModelChoice, revision: string) => Promise<void>;
};
type Model = { provider: string; id: string } | null;
export type Group = ProviderSnapshot['groups'][number];
export function useProviderGroups(context: ProviderContext | undefined, model: Model, frozen: boolean) {
  const { locale, t } = useI18n();
  const en = locale === 'en';
  const [retry, refresh] = useState(0);
  const scope = context?.scope;
  const [result, setResult] = useState<{ scope: string | undefined; data?: ProviderSnapshot }>();
  const data = result?.scope === scope ? result?.data : undefined;
  const failed = result !== undefined && result.scope === scope && !data;
  const read = context?.read;
  useEffect(() => {
    if (!read || frozen) return;
    let active = true;
    read().then(
      (s) => {
        if (active) setResult({ scope, data: s });
      },
      () => {
        if (active) setResult({ scope });
      },
    );
    return () => {
      active = false;
    };
  }, [read, scope, retry, frozen]);
  function confirmDefault(choice: ProjectModelChoice) {
    setResult(current => current?.scope === scope && current?.data
      ? { scope, data: { ...current.data, projectDefault: choice } } : current);
  }
  const current = context?.binding === undefined ? data?.activeGroupId : context.binding.groupId;
  const group = data?.groups.find((g) => g.id === current);
  const title = en ? 'Switch group' : '切换分组';
  const stale = context?.binding?.stale;
  function routeInfo(g: Group | undefined, m: NonNullable<Model>) {
    const route = g?.routes.find((line) => line.modelId === m.id);
    if (!route) return { text: en ? 'Current model unavailable' : '未包含当前模型', unavailable: true };
    const source = route.providerId
      ? data?.providers.find((p) => p.id === route.providerId)
      : data?.codexAccounts.find((a) => a.id === route.accountId);
    const type = route.providerId ? 'API' : en ? 'Codex subscription' : 'Codex 订阅';
    return {
      text: [source?.name ?? (en ? 'Unbound' : '未绑定'), type,
        source && !source.configured && (en ? 'Missing credentials' : '缺少凭据')].filter(Boolean).join(' · '),
      unavailable: !source?.configured,
    };
  }
  function channel(g: Group | undefined, m: Model) {
    if (!m) return '—';
    if (m.provider !== 'pm') return en ? 'Model outside group' : '当前模型不走分组';
    const binding = context?.binding;
    if (g?.id === binding?.groupId && m.id === model?.id && binding?.channel && binding.stale) return binding.channel;
    return routeInfo(g, m).text;
  }
  const name = context?.binding?.groupName ?? group?.name ?? (en ? 'Not selected' : '未选择');
  const status = failed ? (
    <ComposerPanelItem
      className="pwa-command-row"
      onClick={() => {
        setResult(undefined);
        refresh((n) => n + 1);
      }}
    >
      {en ? 'Cannot load groups' : '分组读取失败'} · {t.common.retry}
    </ComposerPanelItem>
  ) : !data ? (
    <p className="pwa-command-empty" role="status">
      {en ? 'Loading groups…' : '正在读取分组…'}
    </p>
  ) : null;
  return {
    data,
    group,
    current,
    channel,
    routeInfo,
    confirmDefault,
    title,
    name,
    stale,
    status,
  };
}

export function ProviderChoices({
  groups,
  model,
  select,
  disabled,
  chooseModel,
  done,
}: {
  groups: ReturnType<typeof useProviderGroups>;
  model: Model;
  select: ProviderContext['select'];
  disabled: boolean;
  chooseModel: () => void;
  done: () => void;
}) {
  const { locale, t } = useI18n();
  const en = locale === 'en';
  const [saving, save] = useState(false);
  const [missing, setMissing] = useState<Group>();
  const [error, fail] = useState(false);
  const { data, current, channel, status } = groups;
  if (!data || status) return status;
  const available = data.groups.filter((g) => g.routes.length);
  if (!available.length)
    return <p className="pwa-command-empty">{en ? 'No groups with models. Open Manage to add a model.' : '暂无可用分组，请在「管理」中为分组添加模型。'}</p>;
  if (missing)
    return (
      <>
        <p className="pwa-command-empty" role="alert">
          {en
            ? `${missing.name} has no ${model?.id}. Choose a shared or native model first.`
            : `「${missing.name}」没有 ${model?.id}。请先切到两组共有的模型或原生模型。`}
        </p>
        <ComposerPanelItem className="pwa-command-row" onClick={chooseModel}>
          {en ? 'Choose model' : '选择模型'}
        </ComposerPanelItem>
        <ComposerPanelItem className="pwa-command-row" onClick={() => setMissing(undefined)}>
          {t.common.cancel}
        </ComposerPanelItem>
      </>
    );
  return (
    <>
      {error && (
        <p className="pwa-command-empty" role="alert">
          {en ? 'Could not switch groups. Reopen Switch group and try again.' : '切换失败，请重新打开「切换分组」后重试。'}
        </p>
      )}
      {available.map((g) => {
        const active = current === g.id && !groups.stale;
        return (
          <ComposerPanelItem
            key={g.id}
            className="pwa-command-row pwa-command-choice"
            data-selected={active || undefined}
            aria-pressed={active}
            disabled={disabled || saving}
            leftSection={<Layers size={16} />}
            rightSection={active ? <Check className="pwa-command-check" size={16} /> : null}
            onClick={() => {
              if (model?.provider === 'pm' && !g.routes.some((r) => r.modelId === model.id)) return setMissing(g);
              save(true);
              void select({ groupId: g.id, revision: data.revision }).then(done, () => {
                save(false);
                fail(true);
              });
            }}
          >
            <span className="pwa-command-copy">
              <span>
                {g.name}
                {g.id === data.activeGroupId && <small className="pm-default">{en ? 'Default' : '默认'}</small>}
              </span>
              <small>
                {g.id === current && groups.stale ? (en ? 'Expired · ' : '已失效 · ') : ''}
                {channel(g, model)}
              </small>
            </span>
            <small>
              {g.routes.length}
              {en ? ' models' : ' 个模型'}
            </small>
          </ComposerPanelItem>
        );
      })}
    </>
  );
}
