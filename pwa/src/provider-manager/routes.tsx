import type { ProviderSnapshot } from '@pi-deck/protocol/control';
import { ChevronRight, Check, Cpu, Layers, Server, type LucideIcon } from 'lucide-react';
import { UnstyledButton } from '@mantine/core';
import { useI18n } from '@/lib/i18n';

export type Group = ProviderSnapshot['groups'][number];
export type Route = Group['routes'][number];
export const codex = 'openai-codex';
export const apiType = (provider: string) => ({ openai: 'OpenAI', anthropic: 'Anthropic' })[provider] ?? provider;
export function useLabels() {
  const { locale } = useI18n();
  const text = (zh: string, en: string) => (locale === 'en' ? en : zh);
  return {
    text,
    subscription: text('Codex 订阅', 'Codex subscription'),
    groups: (n: number) => text(`${n} 个分组`, `${n} groups`),
    models: (n: number) => text(`${n} 个模型`, `${n} models`),
    missing: text('未绑定', 'Unbound'),
    current: text('当前会话', 'Current'),
    defaultGroup: text('新会话默认', 'Default'),
  };
}
export function Row({
  title,
  sub,
  note,
  click,
  icon: Icon = Layers,
  danger,
  checked,
  disabled,
}: {
  title: string;
  sub?: string;
  note?: string;
  click?: () => void;
  icon?: LucideIcon;
  danger?: boolean;
  checked?: boolean;
  disabled?: boolean;
}) {
  const children = (
    <>
      <Icon size={18} aria-hidden />
      <span className="pm-copy">
        {title}
        {sub && <small>{sub}</small>}
      </span>
      {note && <small>{note}</small>}
      {checked ? <Check size={18} /> : click && <ChevronRight size={16} />}
    </>
  );
  return click ? (
    <UnstyledButton type="button" className="pm-row" data-danger={danger} onClick={click} disabled={disabled}>
      {children}
    </UnstyledButton>
  ) : (
    <div className="pm-row">{children}</div>
  );
}

export function candidates(snapshot: ProviderSnapshot, group: Group, subscription: string, edit?: string) {
  const taken = new Set(group.routes.map((r) => r.modelId));
  const sources = new Map<string, { title: string; route: Route }[]>();
  for (const { provider, modelId } of snapshot.catalog) {
    if (edit ? modelId !== edit : taken.has(modelId)) continue;
    const list = sources.get(modelId) ?? [];
    if (provider === codex) {
      if (snapshot.codexAccounts.some((account) => account.configured))
        list.push({ title: subscription, route: { modelId, provider } });
    } else {
      for (const api of snapshot.providers.filter((item) => item.provider === provider && item.configured)) {
        list.push({ title: `${api.name} · ${apiType(provider)}`, route: { modelId, provider, providerId: api.id } });
      }
    }
    if (list.length) sources.set(modelId, list);
  }
  return sources;
}

export function Routes({
  snapshot,
  group,
  model,
  query,
  search,
  open,
  choose,
  remove,
}: {
  snapshot: ProviderSnapshot;
  group: Group;
  model?: string;
  query: string;
  search: (s: string) => void;
  open: (s: string) => void;
  choose: (r: Route, name: string) => void;
  remove: () => void;
}) {
  const { text, subscription, missing } = useLabels();
  const old = group.routes.find((item) => item.modelId === model);
  const sources = candidates(snapshot, group, subscription, old?.modelId);
  if (!model) {
    const label = text('搜索模型或供应商', 'Search models or providers');
    const results = [...sources].filter(([id, items]) =>
      [id, ...items.map((item) => item.title)].some((value) =>
        value.toLowerCase().includes(query.trim().toLowerCase()),
      ),
    );
    return (
      <>
        <input
          type="search"
          aria-label={label}
          placeholder={label}
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <section>
          {results.map(([id, items]) => (
            <Row
              key={id}
              icon={Cpu}
              title={id}
              sub={items.map((item) => item.title).join(' · ')}
              click={() => open(id)}
            />
          ))}
        </section>
        {!results.length && (
          <p>
            {query
              ? text('没有匹配的模型', 'No matching models')
              : text('暂无可添加的模型，请先添加供应商或账号。', 'No models to add. Add a provider or account first.')}
          </p>
        )}
        <p>
          {text(
            '只显示已有供应商支持且未加入本组的模型。',
            'Only supported models not already in this group are shown.',
          )}
        </p>
      </>
    );
  }
  const account = snapshot.codexAccounts.find((a) => a.id === group.codexAccountId);
  return (
    <>
      <h3>{model}</h3>
      <p>pm/{model}</p>
      <section>
        {sources.get(model)?.map(({ title, route }) => (
          <Row
            key={route.providerId ?? codex}
            icon={Server}
            title={title}
            sub={route.providerId ? 'API Key' : (account?.name ?? missing)}
            checked={old && old.providerId === route.providerId}
            click={() => choose(route, title)}
          />
        ))}
      </section>
      <p>
        {text(
          '每个模型在组内只使用一条线路。确认后对共享此组的会话生效。',
          'One route per model. Changes affect all sessions sharing this group.',
        )}
      </p>
      {old && (
        <section>
          <Row danger title={text('移除模型', 'Remove model')} click={remove} />
        </section>
      )}
    </>
  );
}
