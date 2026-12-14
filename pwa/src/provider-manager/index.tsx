import { Button, Drawer, NativeSelect, Stack, TextInput, Text, Group, Paper, UnstyledButton } from '@mantine/core';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { ChevronRight, Layers, Server, Check } from 'lucide-react';
import type {
  ProviderBinding,
  ProviderSnapshot,
  ProviderOperation,
  ProviderSelection,
  ProviderMutation,
  ProviderResult,
} from '@pi-deck/protocol/control';
export type Page = 'switch' | 'groups' | 'providers';
type Props = {
  page: Page;
  computer: string;
  close: () => void;
  execute: (op: ProviderOperation) => Promise<ProviderResult>;
  select: (s: ProviderSelection) => Promise<void>;
  model?: { id: string; provider: string } | null;
  binding?: ProviderBinding;
  busy: boolean;
};
type Auth = Extract<ProviderResult, { authorization: unknown }>['authorization'];
export function ProviderManager({ page, computer, close, execute, select, model, binding, busy }: Props) {
  const [tab, setTab] = useState(page),
    [snapshot, setSnapshot] = useState<ProviderSnapshot>(),
    [error, setError] = useState(''),
    [saving, setSaving] = useState(false),
    [auth, setAuth] = useState<Auth>();
  const [httpWarning, setHttpWarning] = useState('');
  const [detail, setDetail] = useState(''),
    [search, setSearch] = useState(''),
    [form, setForm] = useState(''),
    [line, setLine] = useState(''),
    [route, setRoute] = useState('');
  const s = snapshot,
    groups = s?.groups ?? [],
    people = [...(s?.providers ?? []), ...(s?.codexAccounts ?? [])];
  const g = groups.find((x) => x.id === detail),
    p = people.find((x) => x.id === detail),
    api = p && 'provider' in p ? s?.providers.find((x) => x.id === detail) : undefined;
  const used = groups.filter((x) => x.codexAccountId === detail || x.routes.some((r) => r.providerId === detail));
  const current = binding === undefined ? s?.activeGroupId : binding.groupId;
  const channel = (r: NonNullable<typeof g>['routes'][number], account?: string) =>
    people.find((x) => x.id === (r.providerId ?? account))?.name ?? '未绑定';
  const selected = s?.providers.find((x) => x.id === line);
  function reset(next: Page, id = '') {
    setHttpWarning('');
    setTab(next);
    setDetail(id);
    setSearch('');
    setForm('');
    setError('');
    setRoute('');
    setLine('');
  }
  // 保留发起时的控制客户端和项目，设备码返回前卸载也能取消。
  const pendingAuth = useRef<{ id: string; cancel: () => void } | null>(null);
  function cancelPendingAuth() {
    const pending = pendingAuth.current;
    pendingAuth.current = null;
    pending?.cancel();
  }
  useEffect(() => cancelPendingAuth, []);
  async function run(op: ProviderOperation) {
    if (op.kind === 'authorize') {
      if (pendingAuth.current) return;
      pendingAuth.current = {
        id: op.flowId,
        cancel: () => { void execute({ kind: 'cancel', flowId: op.flowId }).catch(() => {}); },
      };
    }
    const flowId = 'flowId' in op ? op.flowId : undefined;
    if (flowId && pendingAuth.current?.id !== flowId) return;
    setSaving(true);
    setError('');
    try {
      const result = await execute(op);
      if (flowId && pendingAuth.current?.id !== flowId) return;
      if (flowId && !('authorization' in result)) pendingAuth.current = null;
      if ('error' in result) {
        setAuth(undefined);
        setError(result.error);
        return;
      }
      if ('authorization' in result) {
        setAuth(result.authorization);
        return;
      }
      setSnapshot(result.snapshot);
      setAuth(undefined);
      if (op.kind !== 'read') reset(tab, op.kind === 'update' && op.mutation.kind.startsWith('delete_') ? '' : detail);
    } catch {
      if (flowId && pendingAuth.current?.id !== flowId) return;
      if (flowId) {
        cancelPendingAuth();
        setAuth(undefined);
      }
      setError('操作失败，请检查配置与连接后重试');
    } finally {
      if (!flowId || !pendingAuth.current || pendingAuth.current.id === flowId) setSaving(false);
    }
  }
  const load = useEffectEvent(run);
  useEffect(() => {
    const timer = setTimeout(() => void load({ kind: 'read' }), 0);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!auth) return;
    const timer = setTimeout(() => void load({ kind: 'poll', flowId: auth.flowId }), 2000);
    return () => clearTimeout(timer);
  }, [auth]);
  function dismiss() {
    cancelPendingAuth();
    close();
  }
  function update(mutation: ProviderMutation) {
    if (!s || saving) return;
    void run({ kind: 'update', revision: s.revision, mutation });
  }
  function apply(group: NonNullable<typeof g>) {
    if (!s || saving) return;
    setSaving(true);
    void select({ groupId: group.id, revision: s.revision })
      .then(close, () => setError('切换失败，请刷新后重新选择'))
      .finally(() => setSaving(false));
  }
  const compatible = (group: NonNullable<typeof g>) =>
    model?.provider !== 'pm' || group.routes.some((r) => r.modelId === model.id);
  const row = (title: string, sub: string, go: () => void, key = title, disabled = false, checked = false) => (
    <UnstyledButton
      key={key}
      disabled={disabled || saving}
      onClick={go}
      w="100%"
      style={{ opacity: disabled ? 0.55 : 1, minHeight: 52 }}
    >
      <Group wrap="nowrap" gap="sm">
        {tab === 'providers' ? <Server size={18} /> : <Layers size={18} />}
        <div style={{ flex: 1, overflowWrap: 'anywhere' }}>
          <Text fw={500}>{title}</Text>
          <Text size="sm" c="dimmed">
            {sub}
          </Text>
        </div>
        {checked ? <Check size={18} /> : <ChevronRight size={16} />}
      </Group>
    </UnstyledButton>
  );
  const accounts = s?.codexAccounts.map((a) => ({ label: a.name, value: a.id })) ?? [];
  const accountRequired = form === '模型线路' || g?.routes.some(r => r.provider === 'openai-codex');
  const accountSelect = (
    <NativeSelect
      required={accountRequired}
      label="Codex 账号"
      name="accountId"
      defaultValue={g?.codexAccountId ?? ''}
      data={[{ label: accountRequired ? '请选择已授权账号' : '不绑定', value: '' }, ...accounts]}
    />
  );
  const find = (
    <TextInput
      placeholder={tab === 'providers' ? '搜索名称、类型或状态' : '搜索模型或供应商'}
      value={search}
      onChange={(e) => setSearch(e.currentTarget.value)}
    />
  );
  function submit(data: FormData) {
    if (!s) return;
    const field = (k: string) => String(data.get(k) ?? '');
    const name = field('name'),
      id = detail,
      baseUrl = field('baseUrl'),
      accountId = field('accountId');
    const destination = (form === '更新密钥' ? api?.baseUrl : baseUrl)?.trim();
    if (destination && destination !== httpWarning && URL.canParse(destination)) {
      const url = new URL(destination);
      if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
        setHttpWarning(destination);
        return;
      }
    }
    if (form === '新建分组' || form === '复制分组') return update({ kind: 'add_group', name, copyId: g?.id });
    if (form === '重命名') return update({ kind: g ? 'rename_group' : 'rename_account', id, name });
    if (form === '添加账号' || form === '重新授权')
      return void run({ kind: 'authorize', flowId: crypto.randomUUID(), revision: s.revision, name: p?.name ?? name, id: p?.id });
    if (form === '添加供应商')
      return update({ kind: 'add_provider', name, baseUrl, provider: field('provider'), apiKey: field('key') });
    if (form === '编辑供应商') return update({ kind: 'edit_provider', id, name, baseUrl });
    if (form === '更新密钥') return update({ kind: 'set_key', id, apiKey: field('key') });
    if (form === '绑定账号') return update({ kind: 'bind_account', id, accountId: accountId || null });
    if (form === '删除') return update({ kind: g ? 'delete_group' : api ? 'delete_provider' : 'delete_account', id });
    if (form === '移除线路') return update({ kind: 'remove_route', id, modelId: route });
    if (form === '模型线路')
      return update({
        kind: 'set_route',
        id,
        modelId: route || field('model'),
        provider: selected?.provider ?? 'openai-codex',
        providerId: selected?.id,
        accountId: selected ? undefined : accountId || undefined,
      });
  }
  const choices =
    s?.catalog.filter(
      (x) =>
        x.provider === (selected?.provider ?? 'openai-codex') &&
        (route ? x.modelId === route : !g?.routes.some((r) => r.modelId === x.modelId)) &&
        `${x.modelId} ${x.provider} ${selected?.name ?? 'Codex 订阅'}`.toLowerCase().includes(search.toLowerCase()),
    ) ?? [];
  return (
    <Drawer
      portalProps={{ target: '.pwa-root' }}
      opened
      onClose={dismiss}
      position="right"
      size="min(100vw, 480px)"
      zIndex="var(--pwa-z-modal)"
      title={form || g?.name || p?.name || (tab === 'switch' ? '切换分组' : '供应商管理')}
    >
      <Stack gap="md">
        <Text size="sm" c="dimmed">
          {computer}
        </Text>
        {error && (
          <Text role="alert" c="red">
            {error}
          </Text>
        )}
        {!s ? (
          <Button loading={saving} onClick={() => void run({ kind: 'read' })}>
            重新加载
          </Button>
        ) : auth ? (
          <>
            <Text>在浏览器确认设备码，完成后自动更新。</Text>
            <Text size="xl" fw={600}>
              {auth.userCode}
            </Text>
            <a href={auth.url} target="_blank" rel="noreferrer">
              打开 Codex 授权页
            </a>
            <Button onClick={() => { cancelPendingAuth(); setAuth(undefined); setSaving(false); }}>取消授权</Button>
          </>
        ) : form ? (
          <form
            key={form}
            autoComplete="off"
            onSubmit={(e) => {
              e.preventDefault();
              submit(new FormData(e.currentTarget));
            }}
          >
            <Stack>
              {used.length > 0 && <Text>影响分组 · {used.map((x) => x.name).join('、')}</Text>}
              {['添加账号', '添加供应商', '编辑供应商', '新建分组', '重命名', '复制分组'].includes(form) && (
                <TextInput
                  required
                  label="名称"
                  name="name"
                  defaultValue={form === '复制分组' ? `${g?.name} 副本` : (g?.name ?? p?.name)}
                />
              )}
              {form === '添加供应商' && (
                <NativeSelect
                  label="接口类型"
                  name="provider"
                  data={[...new Set(s.catalog.map((x) => x.provider))].filter((x) => x !== 'openai-codex')}
                />
              )}
              {['添加供应商', '编辑供应商'].includes(form) && (
                <>
                  <TextInput label="Base URL" type="url" required name="baseUrl" defaultValue={api?.baseUrl}
                    onChange={() => setHttpWarning('')} />
                  <Text size="sm">已有密钥将发送至该地址。远程 HTTP 会明文传输，请优先使用 HTTPS。</Text>
                </>
              )}
              {['添加供应商', '更新密钥'].includes(form) && (
                <TextInput
                  required
                  name="key"
                  type="password"
                  autoComplete="new-password"
                  label="API Key"
                  description="经可信中继提交，仅保存在电脑上"
                />
              )}
              {form === '绑定账号' && accountSelect}
              {form === '模型线路' && (
                <>
                  <NativeSelect
                    label="渠道"
                    value={line}
                    onChange={(e) => setLine(e.currentTarget.value)}
                    data={[
                      { label: 'Codex 订阅', value: '' },
                      ...s.providers.map((x) => ({ label: x.name, value: x.id })),
                    ]}
                  />
                  {!selected && accountSelect}
                  {!route && find}
                  <NativeSelect label="模型" required name="model" data={choices.map((x) => x.modelId)} />
                  {route && (
                    <Button
                      variant="subtle"
                      className="pwa-danger"
                      disabled={
                        (current === detail && model?.provider === 'pm' && model.id === route) ||
                        (s.activeGroupId === detail && g?.routes.length === 1)
                      }
                      onClick={() => setForm('移除线路')}
                    >
                      移除线路
                    </Button>
                  )}
                </>
              )}
              {httpWarning && <Text role="alert" c="red">未使用 HTTPS，发送给 {new URL(httpWarning).host} 的 API Key 可能被明文传输。</Text>}
              {form === '删除' && <Text>{g ? '删除分组，保留供应商和凭据。' : '删除供应商或账号及本地凭据。'}</Text>}
              {form === '移除线路' && <Text>确认移除 {route}？</Text>}
              <Group>
                <Button variant="default" onClick={() => { cancelPendingAuth(); setSaving(false); reset(tab, detail); }}>
                  取消
                </Button>
                <Button type="submit" loading={saving} disabled={form === '模型线路' && !choices.length}>
                  {httpWarning ? '仍然保存' : form === '删除' ? '确认删除' : '确认'}
                </Button>
              </Group>
            </Stack>
          </form>
        ) : g ? (
          <>
            <Button variant="subtle" onClick={() => reset('groups')}>
              返回分组
            </Button>
            <Group>
              <Button disabled={busy || !g.routes.length || !compatible(g)} onClick={() => apply(g)}>
                应用到当前会话
              </Button>
              <Button
                variant="default"
                disabled={!g.routes.length || s.activeGroupId === detail}
                onClick={() => update({ kind: 'default_group', id: detail })}
              >
                设为新会话默认
              </Button>
            </Group>
            {row(
              'Codex 账号',
              accounts.find((a) => a.value === g.codexAccountId)?.label ?? '未绑定 · 可单独用于生图',
              () => setForm('绑定账号'),
            )}
            <Group justify="space-between">
              模型线路
              <Button
                variant="subtle"
                onClick={() => {
                  setSearch('');
                  setForm('模型线路');
                }}
              >
                添加模型
              </Button>
            </Group>
            {find}
            {g.routes
              .filter((r) => (r.modelId + channel(r, g.codexAccountId)).includes(search))
              .map((r) =>
                row(r.modelId, channel(r, g.codexAccountId), () => {
                  setSearch('');
                  setLine(r.providerId ?? '');
                  setRoute(r.modelId);
                  setForm('模型线路');
                }),
              )}
            <Group>
              {['重命名', '复制分组', '删除'].map((x) => (
                <Button
                  variant="default"
                  key={x}
                  disabled={
                    x === '删除' && (s.activeGroupId === detail || (current === detail && model?.provider === 'pm'))
                  }
                  onClick={() => setForm(x)}
                >
                  {x}
                </Button>
              ))}
            </Group>
          </>
        ) : p ? (
          <>
            <Button variant="subtle" onClick={() => reset('providers')}>
              返回供应商与账号
            </Button>
            <Text>
              {api?.baseUrl ?? 'Codex 订阅'} · {p.configured ? '凭据已保存' : '未配置'}
            </Text>
            {used.map((x) =>
              row(
                x.name,
                [
                  ...x.routes.filter((r) => (r.providerId ?? x.codexAccountId) === detail).map((r) => r.modelId),
                  ...(x.codexAccountId === detail ? ['生图'] : []),
                ].join(' · '),
                () => reset('groups', x.id),
              ),
            )}
            {used.length > 0 && <Text>先解除所有关联再删除</Text>}
            {[api ? '编辑供应商' : '重命名', api ? '更新密钥' : '重新授权', '删除'].map((x) => (
              <Button variant="default" key={x} disabled={x === '删除' && !!used.length} onClick={() => setForm(x)}>
                {x}
              </Button>
            ))}
          </>
        ) : (
          <>
            {tab !== 'switch' ? (
              <Group grow>
                <Button variant={tab === 'groups' ? 'filled' : 'default'} onClick={() => reset('groups')}>
                  分组
                </Button>
                <Button variant={tab === 'providers' ? 'filled' : 'default'} onClick={() => reset('providers')}>
                  供应商与账号
                </Button>
              </Group>
            ) : (
              <>
                <Text>{model?.provider === 'pm' ? `pm/${model.id}` : '非受管模型不走分组'}</Text>
                <Button variant="subtle" onClick={() => reset('groups')}>
                  管理
                </Button>
              </>
            )}
            {tab === 'providers' ? (
              <>
                <Group>
                  <Button onClick={() => setForm('添加供应商')}>添加供应商</Button>
                  <Button variant="default" onClick={() => setForm('添加账号')}>
                    添加账号
                  </Button>
                </Group>
                {find}
                {people.map((x) => {
                  const info = `${s.providers.find((a) => a.id === x.id)?.provider ?? 'Codex'} · ${x.configured ? '凭据已保存' : '未配置'}`;
                  return (
                    (x.name + info).toLowerCase().includes(search.toLowerCase()) &&
                    row(x.name, info, () => reset(tab, x.id), x.id)
                  );
                })}
              </>
            ) : (
              <>
                {tab === 'groups' && <Button onClick={() => setForm('新建分组')}>新建分组</Button>}
                {!groups.some((x) => tab === 'groups' || x.routes.length > 0) && (
                  <Text>暂无可用分组，请先添加供应商和模型线路。</Text>
                )}
                <Paper p="sm" radius="lg" bg="var(--pwa-panel)">
                  {groups
                    .filter((x) => tab === 'groups' || x.routes.length)
                    .map((x) => {
                      const r = x.routes.find((r) => r.modelId === model?.id);
                      return row(
                        x.name,
                        [
                          `${x.routes.length} 个模型`,
                          current === x.id ? '当前选择' : '',
                          s.activeGroupId === x.id ? '新会话默认' : '',
                          model?.provider === 'pm' ? (r ? channel(r, x.codexAccountId) : '请先切换到共有模型') : '',
                        ]
                          .filter(Boolean)
                          .join(' · '),
                        () => (tab === 'switch' ? apply(x) : reset(tab, x.id)),
                        x.id,
                        tab === 'switch' && (busy || !compatible(x)),
                        current === x.id,
                      );
                    })}
                </Paper>
              </>
            )}
          </>
        )}
      </Stack>
    </Drawer>
  );
}
