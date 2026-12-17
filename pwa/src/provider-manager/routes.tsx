import type { ProviderSnapshot } from '@pi-deck/protocol/control';
import { ChevronRight, Check, Image, Layers, Server, Square, SquareCheck, Trash2, UserRound, type LucideIcon } from 'lucide-react';
import { UnstyledButton } from '@mantine/core';
import { useState } from 'react';
import { useI18n } from '@/lib/i18n';

export type Group = ProviderSnapshot['groups'][number];
export type Route = Group['routes'][number];
export type Api = ProviderSnapshot['providers'][number];
export type Person = Api | ProviderSnapshot['codexAccounts'][number];
export type Source = { accountId: string; providerId?: never } | { providerId: string; accountId?: never };
const MAX_BATCH = 100;
export const codex = 'openai-codex';
export const apiType = (provider: string) => ({ openai: 'OpenAI', anthropic: 'Anthropic' })[provider] ?? provider;
export function useLabels() {
  const { locale } = useI18n();
  const text = (zh: string, en: string) => (locale === 'en' ? en : zh);
  return {
    text,
    subscription: text('Codex 订阅', 'Codex subscription'),
    groups: (n: number) => text(`${n} 个分组`, n === 1 ? '1 group' : `${n} groups`),
    models: (n: number) => text(`${n} 个模型`, n === 1 ? '1 model' : `${n} models`),
    missing: text('未绑定', 'Unbound'),
    current: text('当前会话', 'Current'),
    defaultGroup: text('默认分组', 'Default'),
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
  pressed,
  disabled,
}: {
  title: string;
  sub?: string;
  note?: string;
  click?: () => void;
  icon?: LucideIcon;
  danger?: boolean;
  checked?: boolean;
  pressed?: boolean;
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
      {checked ? <Check size={18} aria-hidden /> : click && pressed === undefined && <ChevronRight size={16} aria-hidden />}
    </>
  );
  return click ? (
    <UnstyledButton type="button" className="pm-row" data-danger={danger} aria-pressed={pressed} onClick={click} disabled={disabled}>
      {children}
    </UnstyledButton>
  ) : (
    <div className="pm-row">{children}</div>
  );
}

export function sourceOf(p: Person): Source & { provider: string } {
  return 'provider' in p ? { provider: p.provider, providerId: p.id } : { provider: codex, accountId: p.id };
}

export function usesSource(route: Route, source: Source) {
  return source.accountId !== undefined ? route.accountId === source.accountId : route.providerId === source.providerId;
}

export function findSource(snapshot: ProviderSnapshot | undefined, source: Source): Person | undefined {
  return source.accountId !== undefined
    ? snapshot?.codexAccounts.find((p) => p.id === source.accountId)
    : snapshot?.providers.find((p) => p.id === source.providerId);
}

export function routeName(snapshot: ProviderSnapshot | undefined, route: Route) {
  return snapshot?.catalog.find((entry) => entry.provider === route.provider && entry.modelId === route.modelId)?.name || route.modelId;
}

export function useSourceLabels() {
  const { text, subscription, missing } = useLabels();
  const type = (p: Person) => ('provider' in p ? `${apiType(p.provider)} · API Key` : subscription);
  const configured = (p: Person) => 'provider' in p
    ? (p.configured ? text('已保存密钥', 'Key saved') : text('未保存密钥', 'No key'))
    : (p.configured ? text('已授权', 'Authorized') : text('未授权', 'Unauthorized'));
  const channel = (snapshot: ProviderSnapshot | undefined, route: Route) => {
    const name = findSource(snapshot, route.accountId ? { accountId: route.accountId } : { providerId: route.providerId! })?.name;
    return `${name ?? missing} · ${route.accountId ? subscription : 'API'}`;
  };
  return { type, configured, channel };
}

export function ImageAccounts({ snapshot, group, saving, choose }: {
  snapshot: ProviderSnapshot; group: Group; saving: boolean; choose: (p: Person | null) => void;
}) {
  const { text, subscription } = useLabels();
  const { configured } = useSourceLabels();
  return (
    <>
      <section>
        {snapshot.codexAccounts.map((p) => (
          <Row key={p.id} icon={UserRound} title={p.name} sub={`${subscription} · ${configured(p)}`}
            checked={p.id === group.imageAccountId} pressed={p.id === group.imageAccountId}
            disabled={saving || !p.configured} click={() => choose(p)} />
        ))}
        <Row icon={Image} title={text('不绑定', 'Unbound')} sub={text('此分组不使用生图', 'No image account for this group')}
          checked={!group.imageAccountId} pressed={!group.imageAccountId} disabled={saving} click={() => choose(null)} />
      </section>
      <p>{text('切换聊天模型时，生图账号保持不变。', 'Changing the chat model keeps the image account unchanged.')}</p>
    </>
  );
}

export function AddSources({ snapshot, group, choose }: { snapshot: ProviderSnapshot; group: Group; choose: (source: Source) => void }) {
  const { text, subscription, models } = useLabels();
  const { type, configured } = useSourceLabels();
  const taken = new Set(group.routes.map((r) => r.modelId));
  const available = new Map<string, Set<string>>();
  for (const { provider, modelId } of snapshot.catalog) {
    if (taken.has(modelId)) continue;
    if (!available.has(provider)) available.set(provider, new Set());
    available.get(provider)?.add(modelId);
  }
  return (
    <>
      {([[subscription, snapshot.codexAccounts], [text('API 供应商', 'API providers'), snapshot.providers]] as const).map(([label, people]) => {
        if (!people.length) return null;
        return <div key={label}>
          <h3>{label}</h3>
          <section>
            {people.map((p) => {
              const source = sourceOf(p);
              const count = available.get(source.provider)?.size ?? 0;
              return <Row key={p.id} icon={'provider' in p ? Server : UserRound} title={p.name}
                sub={'provider' in p ? `${type(p)} · ${configured(p)}` : configured(p)}
                note={models(count)} disabled={!p.configured || !count} click={() => choose(source)} />;
            })}
          </section>
        </div>;
      })}
      {!snapshot.codexAccounts.length && !snapshot.providers.length && <p>{text('请先添加供应商或账号。', 'Add a provider or account first.')}</p>}
      <p>{text('只列出 Pi 本地目录中的候选模型，不联网查询供应商。', 'Candidates come from the local Pi catalog, not the provider.')}</p>
    </>
  );
}

export function AddModels({ snapshot, group, source, saving, needsReview, add }: {
  snapshot: ProviderSnapshot; group: Group; source: Source; saving: boolean; needsReview: boolean;
  add: (source: Source & { provider: string }, modelIds: string[]) => void;
}) {
  const { text } = useLabels();
  const { channel } = useSourceLabels();
  const [selected, setSelected] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const person = findSource(snapshot, source);
  const binding = person && sourceOf(person);
  const taken = new Map(group.routes.map((r) => [r.modelId, r]));
  const catalog = new Map(snapshot.catalog.filter((r) => r.provider === binding?.provider).map((r) => [r.modelId, r.name || r.modelId]));
  const conflicts = selected.some((id) => taken.has(id) || !catalog.has(id));
  const search = text('搜索模型', 'Search models');
  const matches = [...new Set([...catalog.keys(), ...selected])].filter((id) =>
    `${catalog.get(id) ?? ''} ${id}`.toLowerCase().includes(query.trim().toLowerCase()) || (selected.includes(id) && (taken.has(id) || !catalog.has(id))),
  );
  const canSubmit = person?.configured && binding && !saving && !needsReview && selected.length > 0 && !conflicts;
  return (
    <>
      <input type="search" aria-label={search} placeholder={search} value={query} onChange={(e) => setQuery(e.target.value)} />
      <section>
        {matches.map((id) => {
          const route = taken.get(id);
          const checked = selected.includes(id);
          return (
            <Row key={id} icon={checked || route ? SquareCheck : Square} title={catalog.get(id) ?? id} pressed={checked}
              sub={route ? text(`已在组内 · ${channel(snapshot, route)}`, `Already in group · ${channel(snapshot, route)}`)
                : !catalog.has(id) ? text('已不在目录中', 'No longer in the catalog') : undefined}
              disabled={saving || (!checked && (!!route || !person?.configured || selected.length >= MAX_BATCH))}
              click={() => setSelected(checked ? selected.filter((item) => item !== id) : [...selected, id])} />
          );
        })}
      </section>
      {!matches.length && <p>{text('没有匹配的模型', 'No matching models')}</p>}
      {!person?.configured && <p role="alert">{text('此供应商或账号已不可用。', 'This provider or account is no longer available.')}</p>}
      {conflicts && <p role="alert">{text('部分已选模型不可添加，请取消选择后重试。', 'Some selected models cannot be added. Deselect them to retry.')}</p>}
      <p>{text(`每次最多选 ${MAX_BATCH} 个模型。更换现有线路请回到分组详情。`, `Select up to ${MAX_BATCH} models. To change an existing route, return to the group.`)}</p>
      <div className="pm-batch-action">
        <button type="button" disabled={!canSubmit} onClick={() => canSubmit && add(binding, selected)}>
          {text(`添加已选模型（${selected.length}）`, `Add selected models (${selected.length})`)}
        </button>
      </div>
    </>
  );
}

export function EditRoute({ snapshot, route, saving, choose, remove }: {
  snapshot: ProviderSnapshot; route?: Route; saving: boolean; choose: (route: Route, name: string) => void; remove: () => void;
}) {
  const { text, subscription } = useLabels();
  const { configured } = useSourceLabels();
  if (!route) return <p>{text('这条模型线路已不存在。', 'This model route no longer exists.')}</p>;
  const supported = new Set(snapshot.catalog.filter((r) => r.modelId === route.modelId).map((r) => r.provider));
  return (
    <>
      <section>
        {[...snapshot.codexAccounts, ...snapshot.providers].map((p) => {
          const source = sourceOf(p);
          const checked = usesSource(route, source);
          if (!checked && !supported.has(source.provider)) return null;
          const type = 'provider' in p ? 'API' : subscription;
          return <Row key={`${source.provider}:${p.id}`} icon={'provider' in p ? Server : UserRound} title={p.name}
            sub={`${type} · ${configured(p)}`} checked={checked} pressed={checked}
            disabled={saving || checked || !p.configured} click={() => choose({ ...source, modelId: route.modelId }, `${p.name} · ${type}`)} />;
        })}
      </section>
      <p>{text('只修改这一个模型，不改变其他线路或生图账号。', 'Only this model changes. Other routes and the image account stay as they are.')}</p>
      <section><Row icon={Trash2} danger title={text('移除模型', 'Remove model')} disabled={saving} click={remove} /></section>
    </>
  );
}
