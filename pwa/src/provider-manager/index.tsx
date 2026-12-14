import { Drawer } from '@mantine/core';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useManagerTransition } from './use-manager-transition';
import { useProviderOperations } from './use-provider-operations';
import { ChevronLeft, Copy, Cpu, KeyRound, Pencil, Plus, Server, Trash2, UserRound, X } from 'lucide-react';
import type { ProviderBinding, ProviderOperation, ProviderSelection, ProviderMutation, ProviderResult } from '@pi-deck/protocol/control';
import { useI18n } from '@/lib/i18n';
import { PWA_DRAWER_EASE, pwaDrawerTransitions, usePwaMotionDuration } from '@/components/pwa/use-pwa-motion';
import { ProviderDialog, SharedGroups, type Prompt } from './dialog';
import { Row, Routes, codex, apiType, useLabels, type Group, type Route } from './routes';
import './manager.css';

export type Page = 'groups' | 'providers';
type Props = {
  page: Page;
  computer: string;
  close: () => void;
  execute: (op: ProviderOperation) => Promise<ProviderResult>;
  select: (s: ProviderSelection) => Promise<void>;
  model?: { id: string; provider: string } | null;
  binding?: ProviderBinding;
  busy: boolean;
  onChooseModel?: () => void;
};
type View = { group?: string; person?: string; search?: boolean; model?: string; query?: string };

export function ProviderManager({ page, computer, close, execute, select, model, binding, busy, onChooseModel }: Props) {
  const { t } = useI18n();
  const { text, subscription, missing, models, groups: count, current: currentLabel, defaultGroup } = useLabels();
  const [tab, setTab] = useState(page);
  const [stack, setStack] = useState<View[]>([{}]);
  const { body, leaving, capture } = useManagerTransition(stack.length, tab);
  const [prompt, setPrompt] = useState<Prompt>();
  const [notice, setNotice] = useState('');
  const { snapshot, error, setError, saving, setSaving, auth, run, cancelAuthorization } = useProviderOperations(execute, onSaved);
  const [opened, setOpened] = useState(false);
  // 管理器按需挂载。Mantine 在首次渲染为 opened 时会直接跳到进场终点。
  useEffect(() => {
    const frame = requestAnimationFrame(() => setOpened(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const [chooseAfterExit, setChooseAfterExit] = useState(false);
  const duration = usePwaMotionDuration('--pwa-duration-drawer');
  const exitDuration = usePwaMotionDuration('--pwa-duration-drawer-out');
  const view = stack[stack.length - 1];
  const groups = snapshot?.groups ?? [];
  const people = [...(snapshot?.providers ?? []), ...(snapshot?.codexAccounts ?? [])];
  const person = people.find((p) => p.id === view.person);
  const api = snapshot?.providers.find((p) => p.id === view.person);
  const group = groups.find((g) => g.id === view.group);
  const account = snapshot?.codexAccounts.find((a) => a.id === group?.codexAccountId);
  const current = binding === undefined ? snapshot?.activeGroupId : binding.groupId;
  const active = !!group && current === group.id;
  const isDefault = !!group && snapshot?.activeGroupId === group.id;
  const managed = active && model?.provider === 'pm';
  const refs = (id: string) => groups.filter((g) => g.codexAccountId === id || g.routes.some((r) => r.providerId === id));
  const used = person ? refs(person.id) : [];
  const channel = (r: Route) =>
    r.providerId ? `API Key · ${people.find((p) => p.id === r.providerId)?.name ?? missing}` : `${subscription} · ${account?.name ?? missing}`;
  const query = view.query ?? '';
  const search = (value: string) => setStack([...stack.slice(0, -1), { ...view, query: value }]);
  function reset() {
    setError('');
    setNotice('');
    setPrompt(undefined);
  }
  function navigate(next: View[]) {
    capture();
    reset();
    setStack(next);
  }
  const push = (v: View) => navigate([...stack, v]);
  const back = () => navigate(stack.slice(0, -1));
  const [origin, setOrigin] = useState<HTMLElement | null>(null);
  function ask(p: Prompt) {
    if (!prompt && document.activeElement instanceof HTMLElement) setOrigin(document.activeElement);
    reset();
    setPrompt(p);
  }
  function restorePromptFocus() {
    if (!opened || prompt) return;
    const target = origin?.isConnected ? origin : heading.current;
    target?.focus({ preventScroll: true });
    setOrigin(null);
  }
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [stack.length]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 2600);
    return () => clearTimeout(timer);
  }, [notice]);
  function dismiss() {
    cancelAuthorization();
    setOpened(false);
  }
  function cancel() {
    if (!cancelAuthorization() && saving) return;
    reset();
  }
  function onSaved(op: ProviderOperation) {
    reset();
    if (op.kind === 'read') return;
    setNotice(text('已保存', 'Saved'));
    if (op.kind !== 'update') return;
    const mutation = op.mutation;
    if (mutation.kind.startsWith('delete_')) {
      capture();
      setStack([stack[0]]);
    }
    if (mutation.kind === 'set_route' || mutation.kind === 'remove_route') {
      capture();
      setStack(stack.slice(0, stack.findLastIndex((v) => v.group === mutation.id && !v.search && !v.model) + 1));
    }
  }
  function update(mutation: ProviderMutation) {
    if (snapshot) void run({ kind: 'update', revision: snapshot.revision, mutation });
  }
  function block(body: string) {
    ask({ title: text('无法完成操作', 'Action unavailable'), body });
  }
  function apply(g: Group) {
    if (!snapshot || saving) return;
    if (model?.provider === 'pm' && !g.routes.some((r) => r.modelId === model.id)) {
      return ask({
        title: text('目标分组缺少当前模型', 'Model missing'),
        body: text(`请先从 ${model.id} 切到两组共有的模型或原生模型。`, `Switch from ${model.id} to a shared or native model first.`),
        action: text('选择模型', 'Choose model'),
        confirm:
          onChooseModel &&
          (() => {
            setChooseAfterExit(true);
            dismiss();
          }),
      });
    }
    setSaving(true);
    void select({ groupId: g.id, revision: snapshot.revision })
      .then(dismiss, () => setError(text('切换失败，请刷新后重新选择', 'Switch failed. Refresh and retry.')))
      .finally(() => setSaving(false));
  }
  const create = text('新建分组', 'New group');
  const copy = text('复制分组', 'Copy group');
  const rename = text('重命名分组', 'Rename group');
  function groupForm(source?: Group, edit = false) {
    ask({
      title: edit ? rename : source ? copy : create,
      name: source ? source.name + (edit ? '' : text(' 副本', ' copy')) : '',
      body: source && !edit && text('复制模型线路和账号绑定，不复制凭据。', 'Copy routes and account bindings without duplicating credentials.'),
      confirm: ({ name }) => update(edit && source ? { kind: 'rename_group', id: source.id, name } : { kind: 'add_group', name, copyId: source?.id }),
    });
  }
  function chooseAccount(g: Group, route?: Route) {
    const mandatory = !!route || g.routes.some((r) => r.provider === codex);
    const options = snapshot?.codexAccounts.filter((a) => a.configured).map((a) => ({ value: a.id, label: a.name })) ?? [];
    if (mandatory && !options.length)
      return block(text('请先在「供应商与账号」中添加或重新授权 Codex 账号。', 'Add or reauthorize a Codex account under Providers and accounts.'));
    ask({
      title: route ? text('绑定并保存线路', 'Bind and save route') : text('绑定账号', 'Bind account'),
      body: `${g.name} · ${route?.modelId ?? ''} ${mandatory ? text('订阅与生图共用账号。移除订阅线路后才能解除绑定。', 'Chat and images share this account. Remove subscription routes before unbinding.') : text('可单独用于生图。', 'Can be used for images alone.')}`,
      options: mandatory ? options : [{ value: '', label: missing }, ...options],
      value: account?.id,
      label: text('Codex 账号', 'Codex account'),
      required: mandatory,
      confirm: ({ choice }) =>
        update(route ? { kind: 'set_route', id: g.id, ...route, accountId: choice } : { kind: 'bind_account', id: g.id, accountId: choice || null }),
    });
  }
  function groupDetail(g: Group) {
    const id = g.id;
    const sub = g.routes.some((r) => !r.providerId);
    const remove = text('删除分组', 'Delete group');
    const makeDefault = text('设为新会话默认', 'Set as default');
    const route = g.routes.find((r) => r.modelId === model?.id);
    return (
      <>
        <section>
          <Row
            title={active ? text('重新应用到当前会话', 'Reapply to session') : text('应用到当前会话', 'Apply to session')}
            sub={
              active && binding?.stale
                ? text('绑定已失效', 'Binding expired')
                : active && route
                  ? channel(route)
                  : text('不改变其他会话', 'Other sessions are unaffected')
            }
            disabled={busy || !g.routes.length}
            click={() => apply(g)}
          />
          <Row
            icon={UserRound}
            title={text('Codex 账号', 'Codex account')}
            note={account?.name ?? missing}
            sub={sub ? text('订阅模型和生图共用', 'Shared by subscription models and images') : text('可单独用于生图', 'Optional for images')}
            click={() => chooseAccount(g)}
          />
        </section>
        <h3>
          {text('模型线路', 'Model routes')} · {g.routes.length}
          <button onClick={() => push({ group: id, search: true })}>
            <Plus />
            {addModel}
          </button>
        </h3>
        <section>
          {g.routes.map((r) => (
            <Row key={r.modelId} icon={Cpu} title={r.modelId} sub={channel(r)} click={() => push({ group: id, model: r.modelId })} />
          ))}
        </section>
        <h3>{text('分组设置', 'Group settings')}</h3>
        <section>
          <Row
            title={isDefault ? text('新会话默认组', 'Default group') : makeDefault}
            checked={isDefault}
            disabled={isDefault || !g.routes.length}
            click={() =>
              ask({
                title: makeDefault,
                body: text(`以后新会话默认使用「${g.name}」，不改变已有会话。`, `Use ${g.name} for new sessions only.`),
                confirm: () => update({ kind: 'default_group', id }),
              })
            }
          />
          <Row icon={Pencil} title={rename} click={() => groupForm(g, true)} />
          <Row icon={Copy} title={copy} click={() => groupForm(g)} />
          <Row
            icon={Trash2}
            danger
            title={remove}
            click={() =>
              isDefault || managed
                ? block(text('请先更换默认组或切换正在使用的分组。', 'Change the default or active group first.'))
                : ask({
                    title: remove,
                    danger: true,
                    body: g.name + text(' · 保留供应商和凭据', ' · Providers and credentials are kept'),
                    confirm: () => update({ kind: 'delete_group', id }),
                  })
            }
          />
        </section>
      </>
    );
  }
  const configured = (p: (typeof people)[number]) =>
    'provider' in p
      ? p.configured
        ? text('已保存密钥', 'Key saved')
        : text('未保存密钥', 'No key')
      : p.configured
        ? text('已授权', 'Authorized')
        : text('未授权', 'Unauthorized');
  const type = (p: (typeof people)[number]) => ('provider' in p ? `${apiType(String(p.provider))} · API Key` : subscription);
  const editApi = text('编辑供应商', 'Edit provider');
  const keyTitle = text('更新 API Key', 'Update API Key');
  function apiForm(edit = false, key = false) {
    const options = [...new Set(snapshot?.catalog.map((c) => c.provider))].filter((p) => p !== codex).map((value) => ({ value, label: apiType(value) }));
    if (!edit && !options.length) return block(text('暂无可用接口类型', 'No API types available'));
    ask({
      title: key ? keyTitle : edit ? editApi : text('添加供应商', 'Add provider'),
      options: edit ? undefined : options,
      label: text('接口类型', 'API type'),
      name: key ? undefined : edit ? api?.name : '',
      url: key ? undefined : edit ? api?.baseUrl : '',
      keyInput: !edit || key,
      destination: key ? api?.baseUrl : undefined,
      body:
        edit && !key
          ? text('修改地址后，已有密钥将发送至新地址。', 'Existing keys will be sent to the new address.')
          : text('新密钥经 Relay 提交到电脑。请确认信任此 Relay。', 'Only submit keys through a trusted Relay.'),
      confirm: ({ name, url, choice, key: apiKey }) =>
        update(
          edit && api
            ? key
              ? { kind: 'set_key', id: api.id, apiKey }
              : { kind: 'edit_provider', id: api.id, name, baseUrl: url }
            : { kind: 'add_provider', name, baseUrl: url, provider: choice, apiKey },
        ),
    });
  }
  const authorize = text('重新授权', 'Reauthorize');
  function authForm(edit = false) {
    ask({
      title: edit ? authorize : text('添加账号', 'Add account'),
      name: edit ? undefined : '',
      body: text(
        '下一步将在 OpenAI 官网登录 ChatGPT 并授权 Codex。授权成功后才会保存账号。',
        'Sign in to ChatGPT on OpenAI’s website to authorize Codex. The account is saved only after authorization.',
      ),
      confirm: ({ name }) =>
        snapshot &&
        void run({
          kind: 'authorize',
          flowId: crypto.randomUUID(),
          revision: snapshot.revision,
          name: edit && person ? person.name : name,
          id: edit ? person?.id : undefined,
        }),
    });
  }
  function shared(action: 'edit' | 'key') {
    function go() {
      if (api) return apiForm(true, action === 'key');
      if (!person) return;
      if (action === 'key') return authForm(true);
      ask({
        title: text('重命名账号', 'Rename account'),
        name: person.name,
        confirm: ({ name }) => update({ kind: 'rename_account', id: person.id, name }),
      });
    }
    if (!used.length) return go();
    ask({ title: text('修改共享供应商', 'Edit shared provider'), body: <SharedGroups groups={used} />, action: text('继续', 'Continue'), confirm: go });
  }
  function detail(p: (typeof people)[number]) {
    const renameAccount = text('重命名账号', 'Rename account');
    const remove = api ? text('删除供应商', 'Delete provider') : text('删除账号', 'Delete account');
    return (
      <>
        <section>
          <Row icon={Server} title={type(p)} sub={api?.baseUrl} note={configured(p)} />
        </section>
        <h3>{text('管理', 'Manage')}</h3>
        <section>
          <Row icon={Pencil} title={api ? editApi : renameAccount} click={() => shared('edit')} />
          <Row icon={KeyRound} title={api ? keyTitle : authorize} click={() => shared('key')} />
        </section>
        <h3>
          {text('关联分组及模型', 'Linked groups and models')} · {used.length}
        </h3>
        <section>
          {used.map((g) => (
            <Row
              key={g.id}
              title={g.name}
              sub={[...g.routes.filter((r) => (r.providerId ?? g.codexAccountId) === p.id).map((r) => r.modelId), g.codexAccountId === p.id && text('生图绑定', 'Images')]
                .filter(Boolean)
                .join(' · ')}
              click={() => push({ group: g.id })}
            />
          ))}
        </section>
        <section>
          <Row
            icon={Trash2}
            title={remove}
            danger
            click={() =>
              used.length
                ? block(text('请先解除以下分组的引用：', 'Remove references first: ') + used.map((g) => g.name).join(' · '))
                : ask({
                    title: remove,
                    danger: true,
                    body: p.name + text(' · 同时删除本地凭据', ' · Also delete local credentials'),
                    confirm: () => update({ kind: api ? 'delete_provider' : 'delete_account', id: p.id }),
                  })
            }
          />
        </section>
      </>
    );
  }
  const addModel = text('添加模型', 'Add model');
  const manager = text('供应商管理', 'Provider management');
  const title = view.model ? text('选择线路', 'Choose route') : view.search ? addModel : (group?.name ?? person?.name ?? manager);
  const find = text('搜索名称、类型或凭据状态', 'Search name, type or credential status');
  const matches = people.filter((p) => [p.name, type(p), configured(p)].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  function list() {
    return (
      <>
        <div className="pm-tabs">
          {(['groups', 'providers'] as const).map((key) => (
            <button
              key={key}
              aria-pressed={tab === key}
              onClick={() => {
                if (tab === key) return;
                navigate([{}]);
                setTab(key);
              }}
            >
              {key === 'groups' ? text('分组', 'Groups') : text('供应商与账号', 'Providers and accounts')}
            </button>
          ))}
        </div>
        {tab === 'groups' ? (
          <>
            <h3>
              {count(groups.length)}
              <button onClick={() => groupForm()}>
                <Plus />
                {create}
              </button>
            </h3>
            <section>
              {groups.map((g) => {
                const a = people.find((p) => p.id === g.codexAccountId);
                const summary = g.routes.some((r) => !r.providerId)
                  ? `Codex · ${a?.name ?? missing}`
                  : [g.routes.length ? 'API Key' : '', a && text(`生图用${a.name}`, `Images: ${a.name}`)].filter(Boolean).join(' · ');
                return (
                  <Row
                    key={g.id}
                    title={g.name}
                    sub={[models(g.routes.length), summary].filter(Boolean).join(' · ')}
                    note={[current === g.id && currentLabel, snapshot?.activeGroupId === g.id && defaultGroup].filter(Boolean).join('\n')}
                    click={() => push({ group: g.id })}
                  />
                );
              })}
            </section>
            {!groups.length && (
              <p>
                {text('暂无可用分组', 'No groups yet')} ·{' '}
                {people.length
                  ? text('请新建分组并添加模型。', 'Create a group and add a model.')
                  : text(
                      '请先在「供应商与账号」中添加供应商或账号，再新建分组并添加模型。',
                      'Add a provider or account under Providers and accounts, then create a group and add a model.',
                    )}
              </p>
            )}
            <p>
              {text(
                '分组和线路由这台电脑上的会话共享。设为默认只影响新会话。',
                'Sessions on this computer share groups and routes. The default only affects new sessions.',
              )}
            </p>
            {!!groups.length && (
              <button
                onClick={() =>
                  ask({
                    title: copy,
                    label: text('选择要复制的分组', 'Source group'),
                    options: groups.map((g) => ({ label: g.name, value: g.id })),
                    action: text('下一步', 'Next'),
                    confirm: ({ choice }) => groupForm(groups.find((g) => g.id === choice)),
                  })
                }
              >
                <Copy />
                {text('复制已有分组', 'Copy existing group')}
              </button>
            )}
          </>
        ) : (
          <>
            <h3>
              {text(`${people.length} 个供应商与账号`, `${people.length} providers and accounts`)}
              <button
                onClick={() =>
                  ask({
                    title: text('添加', 'Add'),
                    body: (
                      <>
                        <Row
                          icon={Server}
                          title={text('API 供应商', 'API provider')}
                          sub={text('OpenAI 兼容或 Anthropic', 'OpenAI compatible or Anthropic')}
                          click={() => apiForm()}
                        />
                        <Row
                          icon={UserRound}
                          title={text('Codex 订阅账号', 'Codex account')}
                          sub={text('使用浏览器授权', 'Authorize in browser')}
                          click={() => authForm()}
                        />
                      </>
                    ),
                  })
                }
              >
                <Plus />
                {text('添加', 'Add')}
              </button>
            </h3>
            <input type="search" aria-label={find} placeholder={find} value={query} onChange={(e) => search(e.target.value)} />
            <section>
              {matches.map((p) => (
                <Row
                  key={p.id}
                  icon={'provider' in p ? Server : UserRound}
                  title={p.name}
                  sub={`${type(p)} · ${configured(p)}`}
                  note={count(refs(p.id).length)}
                  click={() => push({ person: p.id })}
                />
              ))}
            </section>
            {!matches.length && <p>{text('暂无匹配的供应商或账号', 'No matching providers or accounts')}</p>}
            <p>{text('状态仅表示本地是否保存凭据，未联网验证可用性。', 'Credential status reflects local storage only, not online verification.')}</p>
          </>
        )}
      </>
    );
  }
  const closeLayer = () => (prompt || auth ? cancel() : stack.length > 1 ? back() : dismiss());
  return (
    <Drawer.Root
      opened={opened}
      position="right"
      size="var(--pwa-reader-drawer-width)"
      onClose={closeLayer}
      onExitTransitionEnd={chooseAfterExit ? onChooseModel : close}
      classNames={{ content: 'pm-drawer' }}
      portalProps={{ target: '.pwa-root' }}
      zIndex="var(--pwa-z-modal)"
      padding={0}
      trapFocus={!prompt && !auth}
      closeOnEscape={!prompt && !auth}
      transitionProps={{ transition: pwaDrawerTransitions.right, duration, exitDuration, timingFunction: PWA_DRAWER_EASE }}
    >
      <Drawer.Overlay className="pwa-scrim" style={prompt || auth ? { visibility: 'hidden' } : undefined} />
      <Drawer.Content>
        <header className="pwa-topbar">
          {stack.length > 1 && (
            <button aria-label={t.common.back} onClick={back}>
              <ChevronLeft />
            </button>
          )}
          <div>
            <Drawer.Title ref={heading} tabIndex={-1}>
              {title}
            </Drawer.Title>
            <small>{view.search || view.model ? group?.name : computer}</small>
          </div>
          <button aria-label={t.common.close} onClick={dismiss}>
            <X />
          </button>
        </header>
        <div className="pm-stage">
          <Drawer.Body ref={body} key={stack.length + tab}>
            {notice && <p role="status">{notice}</p>}
            {!prompt && !auth && error && (
              <div role="alert">
                {error}
                <button onClick={() => void run({ kind: 'read' })}>{t.common.retry}</button>
              </div>
            )}
            {!snapshot ? (
              !error && text('正在加载…', 'Loading…')
            ) : group && (view.search || view.model) ? (
              <Routes
                snapshot={snapshot}
                group={group}
                model={view.model}
                query={query}
                search={search}
                open={(model) => push({ group: group.id, model })}
                choose={(route, name) =>
                  !route.providerId && !account?.configured
                    ? chooseAccount(group, route)
                    : ask({
                        title: text('保存线路', 'Save route'),
                        body: `${group.name} · ${route.modelId} → ${name}${route.providerId ? '' : ' · ' + account?.name}`,
                        action: text('保存线路', 'Save route'),
                        confirm: () => update({ kind: 'set_route', id: group.id, ...route }),
                      })
                }
                remove={() =>
                  (managed && model?.id === view.model) || (isDefault && group.routes.length === 1)
                    ? block(text('请先切换正在使用的模型，默认组需保留至少一条线路。', 'Switch away from the current model and keep a route in the default group.'))
                    : ask({
                        title: text('移除模型', 'Remove model'),
                        danger: true,
                        body: `${group.name} · ${view.model}`,
                        confirm: () => update({ kind: 'remove_route', id: group.id, modelId: view.model! }),
                      })
                }
              />
            ) : group ? (
              groupDetail(group)
            ) : person ? (
              detail(person)
            ) : (
              list()
            )}
          </Drawer.Body>
          <div className="pm-leaving" ref={leaving} inert aria-hidden="true" />
        </div>
      </Drawer.Content>
      <ProviderDialog onExit={restorePromptFocus} auth={auth} prompt={prompt} close={cancel} saving={saving} error={error} />
    </Drawer.Root>
  );
}
