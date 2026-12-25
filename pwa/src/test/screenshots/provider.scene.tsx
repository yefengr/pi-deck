import { page as browser, userEvent } from 'vitest/browser';
import { expect } from 'vitest';
import type { ProviderOperation, ProviderQuota, ProviderSnapshot } from '@pi-deck/protocol/control';
import { ProviderManager } from '@/provider-manager';
import { captureScene, prepareScene, sceneTest, renderScene } from './scenes';
import { defaultSession, loginConversation, mountSessionWorkspace, ready } from './session-fixtures';

const id = (n: number) => `10000000-0000-4000-8000-00000000000${n}`;
const model = {
  provider: 'pm',
  id: 'gpt-6.3-astra',
  name: 'GPT-6.3 Astra',
  reasoning: true,
  context_window: 200000,
  vision: true,
};
const binding = { groupId: id(1), groupName: '日常开发', channel: '个人账号', imageAccount: '个人账号', stale: false };
const codex = 'openai-codex';
const route = { provider: codex, accountId: id(5), modelId: model.id };
const api = { provider: 'openai', providerId: id(6), modelId: model.id };
const snapshot: ProviderSnapshot = {
  revision: 'a'.repeat(64),
  activeGroupId: id(1),
  groups: [
    {
      id: id(1),
      name: '日常开发',
      imageAccountId: id(5),
      routes: [route, { ...route, accountId: id(7), modelId: 'gpt-6.2-sol' }, { ...api, modelId: 'gpt-5-mini' }, { provider: 'deepseek', providerId: id(9), modelId: 'deepseek-flash' }],
    },
    { id: id(2), name: '按量计费', routes: [api] },
    { id: id(3), name: '团队订阅', imageAccountId: id(7), routes: [{ ...route, accountId: id(7) }] },
    { id: id(4), name: '文档润色', routes: [{ ...api, modelId: 'gpt-5-mini' }] },
  ],
  codexAccounts: [
    { id: id(5), name: '个人账号', configured: true },
    { id: id(7), name: '团队账号', configured: true },
    { id: id(8), name: '备用账号', configured: false },
  ],
  providers: [
    { id: id(6), provider: 'openai', name: '北辰 API', baseUrl: 'https://example.invalid/v1', configured: true, quotaTemplate: 'sub2api' },
    { id: id(9), provider: 'deepseek', name: 'DeepSeek 官方', baseUrl: 'https://deepseek.invalid', configured: true, quotaTemplate: 'deepseek' },
  ],
  catalog: [
    { provider: codex, modelId: 'gpt-6.1', name: 'GPT-6.1' },
    { provider: codex, modelId: model.id, name: model.name },
    { provider: codex, modelId: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
    { provider: codex, modelId: 'gpt-6-luna', name: 'GPT-6 Luna' },
    { provider: 'openai', modelId: 'gpt-5-mini', name: 'GPT-5 Mini' },
    { provider: 'openai', modelId: model.id, name: model.name },
    { provider: 'deepseek', modelId: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' },
  ],
};
const button = (name: string | RegExp) => browser.getByRole('button', { name, exact: typeof name === 'string' });
const click = (name: string | RegExp) => button(name).click({ timeout: 3000 });
const panel = () => browser.getByRole('region', { name: '模型与思考', exact: true });
for (const layout of ['desktop', 'mobile'] as const) sceneTest(layout, `${layout} 三组共享结构可逐项收起且保留模型、低额度和分支`, async () => {
  const account: ProviderQuota = { id: id(5), name: '个人账号', value: { kind: 'codex', plan: 'pro', windows: [
    { windowSeconds: 604_800, remainingPercent: 16, resetAt: new Date(new Date().getFullYear(), 11, 27, 10, 29).getTime() },
  ] } };
  await mountSessionWorkspace(layout, { dark: layout === 'mobile', providers: { snapshot, model, binding, quotaUpdates: (_group, _action, emit) => {
    emit({ kind: 'reset', ids: [account.id] });
    emit({ kind: 'item', entry: account, refreshing: false });
  } } });
  await ready(await defaultSession(), loginConversation());
  if (layout === 'mobile') await click('会话状态');
  const card = browser.getByRole(layout === 'mobile' ? 'dialog' : 'complementary', { name: '会话状态' });
  const usage = card.getByRole('button', { name: /^用量/ });
  await expect.element(usage).toHaveAttribute('aria-expanded', 'false');
  await expect.element(card.getByText('Codex · pro')).toBeVisible();
  await usage.click();
  await userEvent.unhover(usage);
  await expect.element(card.getByText('上次命中率')).toBeVisible();
  if (layout === 'desktop') await captureScene('desktop-status-expanded');
  else await captureScene('mobile-status-expanded', { settleSelector: '.pwa-session-status-drawer' });
  await usage.click();
  if (layout === 'desktop') await captureScene('desktop-status-mixed');
  else await captureScene('mobile-status-mixed', { settleSelector: '.pwa-session-status-drawer' });
  await card.getByRole('button', { name: /^上下文/ }).click();
  const group = card.getByRole('button', { name: /^模型/ });
  await group.click();
  await userEvent.unhover(group);
  await expect.element(card.getByText('个人账号 · 每周剩余 16%')).toBeVisible();
  await expect.element(card.getByText(model.name, { exact: true })).toBeVisible();
  await expect.element(card.getByText('fix/session-timeout')).toBeVisible();
  if (layout === 'desktop') await captureScene('desktop-status-collapsed');
  else await captureScene('mobile-status-collapsed', { settleSelector: '.pwa-session-status-drawer' });
});

sceneTest('desktop', '绑定失效时收起模型组也能看到提示', async () => {
  await mountSessionWorkspace('desktop', { dark: true, providers: { snapshot, model, binding: { ...binding, stale: true } } });
  await ready(await defaultSession(), loginConversation());
  const group = browser.getByRole('complementary', { name: '会话状态' }).getByRole('button', { name: /^模型/ });
  await group.click();
  await userEvent.unhover(group);
  await expect.element(browser.getByText('绑定失效，请重选分组')).toBeVisible();
  await captureScene('desktop-status-expired');
});

for (const layout of ['desktop', 'mobile'] as const) {
  const dark = layout === 'mobile';
  sceneTest(layout, '模型面板和分组始终留在会话中', async () => {
    await mountSessionWorkspace(layout, { dark, largeText: dark, providers: { snapshot, model, binding } });
    const channel = await defaultSession();
    await ready(channel, loginConversation());
    await click(/^模型与思考设置/);
    await expect.element(button(/切换分组.*日常开发/)).toBeVisible();
    await expect.element(panel().getByRole('slider', { name: '思考级别', exact: true })).toHaveAttribute('aria-valuetext', 'medium');
    await expect.element(button(/^模型与思考设置/)).toHaveTextContent(model.name);
    if (dark) await captureScene('mobile-provider-panel');
    else await captureScene('desktop-provider-panel');
    const manage = browser.getByRole('button', { name: '管理', exact: true });
    await expect.element(manage).toBeVisible();
    expect(panel().element().contains(manage.element())).toBe(true);
    await click(/^切换分组/);
    await expect.element(browser.getByRole('button', { name: /按量计费.*北辰 API/ })).toBeVisible();
    expect(document.querySelector('[role=dialog]')).toBeNull();
    if (dark) await captureScene('mobile-provider-switch');
    else await captureScene('desktop-provider-switch');
    await click(/^文档润色/);
    await click('选择模型');
    const current = button(/GPT-6.3 Astra.*个人账号 · Codex 订阅/);
    await expect.element(current).toHaveAttribute('aria-pressed', 'true');
    expect(channel.frames.some((frame) => frame.type === 'provider_select')).toBe(false);
    await panel().getByRole('button', { name: '返回', exact: true }).click();
    await expect.element(panel()).toBeVisible();
    await click(/^切换分组/);
    await click(/^按量计费/);
    expect(document.querySelector('[role=dialog]')).toBeNull();
    expect(channel.frames.filter((frame) => frame.type === 'provider_select')).toMatchObject([
      { provider_selection: { groupId: id(2), revision: snapshot.revision } },
    ]);
  });
  sceneTest(layout, '分组详情、按来源多选、只读关联与共享修改保护', async () => {
    await prepareScene(layout, { appearance: dark ? 'dark' : 'light' });
    const data = structuredClone(snapshot);
    const writes: ProviderOperation[] = [];
    await renderScene(
      <div className="pwa-root">
        <ProviderManager
          page="groups"
          computer="开发电脑"
          model={model}
          binding={binding}
          busy={false}
          close={() => {}}
          select={async () => {}}
          execute={async (op) => {
            if (op.kind !== 'read') writes.push(op);
            if (op.kind === 'update' && op.mutation.kind === 'add_routes') {
              const { id, provider, accountId, providerId, modelIds } = op.mutation;
              data.groups.find(group => group.id === id)?.routes.push(...modelIds.map(modelId => ({ provider, accountId, providerId, modelId })));
            }
            return { snapshot: structuredClone(data) };
          }}
        />
      </div>,
    );
    await expect.element(browser.getByRole('button', { name: /^按量计费/ })).toBeVisible();
    if (dark) await captureScene('mobile-provider-manager');
    else await captureScene('desktop-provider-manager');
    await click(/^日常开发/);
    await expect.element(button(/^生图账号.*个人账号/)).toBeVisible();
    await expect.element(button(/^GPT-6.2 Sol.*团队账号/)).toBeVisible();
    if (dark) await captureScene('mobile-provider-detail');
    else await captureScene('desktop-provider-detail');
    await click('删除分组');
    await expect.element(browser.getByText('无法完成操作')).toBeVisible();
    await click('取消');
    expect(writes).toEqual([]);
    await click('返回');
    await click(/^按量计费/);
    await click(/^GPT-6.3 Astra/);
    await expect.element(button(/^北辰 API/)).toHaveAttribute('aria-pressed', 'true');
    if (dark) await captureScene('mobile-provider-route');
    else await captureScene('desktop-provider-route');
    await click(/^个人账号/);
    await expect.element(browser.getByRole('dialog', { name: '更换模型线路' })).toBeVisible();
    await click('取消');
    await expect.element(button(/^个人账号/)).toHaveFocus();
    expect(writes).toEqual([]);
    await click('返回');
    await click('添加模型');
    await expect.element(button(/^备用账号/)).toBeDisabled();
    if (dark) await captureScene('mobile-provider-source');
    else await captureScene('desktop-provider-source');
    await click(/^个人账号/);
    const search = browser.getByRole('searchbox');
    await search.fill('不存在');
    await expect.element(browser.getByText('没有匹配的模型')).toBeVisible();
    await search.fill('astra');
    await expect.element(button(/^GPT-6.3 Astra.*已在组内.*北辰 API/)).toBeDisabled();
    await search.fill('');
    await expect.element(button(/^GPT-5 Mini/)).not.toBeInTheDocument();
    await click('GPT-6.1');
    await click('返回');
    expect(writes).toEqual([]);
    await click(/^团队账号/);
    await expect.element(button('添加已选模型（0）')).toBeDisabled();
    await click('GPT-6.1');
    await click('GPT-6 Luna');
    if (dark) await captureScene('mobile-provider-search');
    else await captureScene('desktop-provider-search');
    await click('添加已选模型（2）');
    expect(writes).toEqual([
      {
        kind: 'update', revision: snapshot.revision,
        mutation: { kind: 'add_routes', id: id(2), provider: codex, modelIds: ['gpt-6.1', 'gpt-6-luna'], accountId: id(7) },
      },
    ]);
    await expect.element(button(/^GPT-6 Luna.*团队账号/)).toBeVisible();
    await click('返回');
    await click('供应商与账号');
    if (dark) await captureScene('mobile-provider-accounts');
    else await captureScene('desktop-provider-accounts');
    await click(/^个人账号/);
    const linked = browser.getByRole('region', { name: '关联分组' });
    await expect.element(linked.getByText('GPT-6.3 Astra · 生图', { exact: true })).toBeVisible();
    await expect.element(linked.getByRole('button', { name: /^日常开发/ })).not.toBeInTheDocument();
    if (dark) await captureScene('mobile-provider-linked');
    else await captureScene('desktop-provider-linked');
    await click('返回');
    await click(/^北辰 API/);
    await expect.element(linked).toHaveTextContent('按量计费');
    await expect.element(linked.getByText('GPT-6.3 Astra', { exact: true })).toBeVisible();
    await expect.element(linked.getByRole('button', { name: /^按量计费/ })).not.toBeInTheDocument();
    await click('删除供应商');
    await expect.element(browser.getByText(/请先解除以下分组的引用/)).toBeVisible();
    await click('取消');
    await click(/^编辑供应商/);
    await expect.element(browser.getByText('修改共享供应商')).toBeVisible();
    await click('继续');
    await browser.getByRole('textbox', { name: 'Base URL' }).fill('http://fixture.invalid/v1');
    await click('确认');
    await expect.element(browser.getByRole('alert')).toHaveTextContent('未使用 HTTPS');
    expect(writes).toHaveLength(1);
    await click('仍然保存');
    expect(writes[1]).toMatchObject({ mutation: { kind: 'edit_provider', baseUrl: 'http://fixture.invalid/v1', quotaTemplate: 'sub2api' } });
  });
  sceneTest(layout, '会话额度逐项显示，同批刷新失败保留成功金额和失败提示', async () => {
    const calls: { groupId: string; action: string }[] = [];
    const slowQuota = Promise.withResolvers<void>();
    let closeQuota: (() => void) | undefined;
    const demoQuotas: ProviderQuota[] = [
      { id: id(5), name: '个人账号', value: { kind: 'codex', plan: 'Plus', windows: [{ windowSeconds: 18_000, remainingPercent: 92 }, { windowSeconds: 604_800, remainingPercent: 68 }] } },
      { id: id(7), name: '团队账号', value: { kind: 'codex', plan: 'Team', windows: [{ windowSeconds: 604_800, remainingPercent: 17 }] } },
      { id: id(9), name: 'DeepSeek 官方', value: { kind: 'deepseek', balances: [{ currency: 'CNY', balance: 36.5 }] } },
      { id: id(6), name: '北辰 API', value: { kind: 'sub2api', plan: '开发套餐', currency: 'USD', balance: 21.5 } },
    ];
    await mountSessionWorkspace(layout, { dark, providers: { snapshot, model, binding, quotaUpdates: (groupId, action, emit) => {
      calls.push({ groupId, action });
      const update = (entry: ProviderQuota, refreshing = false) => emit({ kind: 'item', entry, refreshing });
      if (action === 'subscribe') {
        closeQuota = () => emit({ kind: 'closed' });
        emit({ kind: 'reset', ids: demoQuotas.map(({ id }) => id) });
        for (const entry of demoQuotas) {
          if (entry.id === id(6)) {
            update({ ...entry, value: { kind: 'pending' } });
            void slowQuota.promise.then(() => update(entry));
          } else update(entry);
        }
      } else {
        for (const entry of demoQuotas) update(entry, true);
        queueMicrotask(() => {
          for (const entry of demoQuotas) update(entry.id === id(6) ? { ...entry, value: { kind: 'failed', reason: 'timeout' } } : entry);
        });
      }
    } } });
    await ready(await defaultSession(), loginConversation());
    if (dark) {
      expect(calls).toEqual([]);
      await click('会话状态');
    }
    const quotas = browser.getByRole('region', { name: '供应商额度', exact: true });
    await expect.poll(() => calls, { timeout: 3000 }).toEqual([{ groupId: id(1), action: 'subscribe' }]);
    await expect.element(quotas.getByText('36.50 CNY', { exact: true })).toBeVisible();
    await expect.element(quotas.getByText('正在查询…', { exact: true })).toBeVisible();
    if (dark) {
      quotas.element().scrollIntoView({ block: 'end', behavior: 'instant' });
      await captureScene('mobile-provider-quota-partial', { settleSelector: '.pwa-session-status-drawer' });
    } else await captureScene('desktop-provider-quota-partial');
    slowQuota.resolve();
    // 钱包金额还包含给读屏器的「钱包余额」前缀。
    await expect.element(quotas.getByText(/21\.50 USD$/), { timeout: 3000 }).toBeVisible();
    expect(quotas.getByText('个人账号', { exact: true }).elements()).toHaveLength(1);
    if (dark) {
      quotas.element().scrollIntoView({ block: 'end', behavior: 'instant' });
      await captureScene('mobile-provider-quota', { settleSelector: '.pwa-session-status-drawer' });
    } else await captureScene('desktop-provider-quota');
    await quotas.getByRole('button', { name: '刷新额度', exact: true }).click();
    await expect.element(quotas.getByText('查询超时', { exact: true })).toBeVisible();
    await expect.element(quotas.getByText(/21\.50 USD$/)).toBeVisible();
    await expect.element(quotas.getByText('36.50 CNY', { exact: true })).toBeVisible();
    expect(calls).toEqual([{ groupId: id(1), action: 'subscribe' }, { groupId: id(1), action: 'refresh' }]);
    if (dark) await captureScene('mobile-provider-quota-failed', { settleSelector: '.pwa-session-status-drawer' });
    else await captureScene('desktop-provider-quota-failed');
    closeQuota?.();
    const retry = quotas.getByRole('button', { name: '重试额度', exact: true });
    await expect.element(retry).not.toBeDisabled();
    await expect.element(quotas.getByText('查询失败', { exact: true })).toBeVisible();
    if (dark) await captureScene('mobile-provider-quota-subscription-failed', { settleSelector: '.pwa-session-status-drawer' });
    else await captureScene('desktop-provider-quota-subscription-failed');
    await retry.click();
    await expect.element(quotas.getByText(/21\.50 USD$/)).toBeVisible();
    expect(calls.map(({ action }) => action)).toEqual(['subscribe', 'refresh', 'subscribe']);
  });
  sceneTest(layout, '设备码返回前关闭或卸载会取消原请求', async () => {
    await prepareScene(layout);
    const cancelled: string[] = [],
      started: string[] = [];
    const pending = Promise.withResolvers<{ error: string }>();
    const screen = await renderScene(
      <div className="pwa-root">
        <ProviderManager
          page="providers"
          computer="测试电脑"
          busy={false}
          close={() => {}}
          select={async () => {}}
          execute={async (op) => {
            if (op.kind === 'authorize') {
              started.push(op.flowId);
              return pending.promise;
            }
            if (op.kind === 'cancel') cancelled.push(op.flowId);
            return { snapshot };
          }}
        />
      </div>,
    );
    await click('添加');
    await click(/^Codex 订阅账号/);
    await browser.getByRole('textbox', { name: '名称' }).fill('测试');
    await click('确认');
    expect(started).toHaveLength(1);
    if (!dark) await userEvent.keyboard('{Escape}');
    await screen.unmount();
    expect(cancelled).toEqual(started);
    pending.resolve({ error: '已取消授权' });
  });
  sceneTest(layout, 'Codex 仅引导至官方授权页，取消后清除临时码', async () => {
    await prepareScene(layout, { appearance: dark ? 'dark' : 'light' });
    const cancelled: string[] = [];
    const url = 'https://auth.openai.com/codex/device';
    await renderScene(
      <div className="pwa-root">
        <ProviderManager
          page="providers"
          computer="开发电脑"
          busy={false}
          close={() => {}}
          select={async () => {}}
          execute={async (op) => {
            if (op.kind === 'authorize' || op.kind === 'poll') return { authorization: { flowId: op.flowId, userCode: 'DEMO-0000', url } };
            if (op.kind === 'cancel') cancelled.push(op.flowId);
            return { snapshot };
          }}
        />
      </div>,
    );
    await click('添加');
    await click(/^Codex 订阅账号/);
    await browser.getByRole('textbox', { name: '名称' }).fill('开发账号');
    await click('确认');
    await expect.element(browser.getByText('登录并授权 Codex')).toBeVisible();
    const link = browser.getByRole('link', { name: /打开 OpenAI 授权页/ });
    await expect.element(link).toHaveAttribute('href', url);
    await expect.element(link).toHaveAttribute('rel', 'noreferrer');
    if (dark) await captureScene('mobile-provider-auth');
    else await captureScene('desktop-provider-auth');
    await click('取消');
    await expect.element(browser.getByText('DEMO-0000')).not.toBeInTheDocument();
    expect(cancelled).toHaveLength(1);
  });
  sceneTest(layout, '首次管理与连接失败', async () => {
    await prepareScene(layout, { appearance: dark ? 'dark' : 'light' });
    const render = (error?: string) =>
      renderScene(
        <div className="pwa-root">
          <ProviderManager
            page="groups"
            computer="开发电脑"
            busy={false}
            close={() => {}}
            select={async () => {}}
            execute={async () =>
              error ? { error } : { snapshot: { revision: 'demo', groups: [], providers: [], codexAccounts: [], catalog: [] } }
            }
          />
        </div>,
      );
    const screen = await render();
    await expect.element(browser.getByText(/暂无可用分组.*供应商与账号/)).toBeVisible();
    if (dark) await captureScene('mobile-provider-empty');
    else await captureScene('desktop-provider-empty');
    await screen.unmount();
    await render('连接已中断，请重新加载');
    await expect.element(browser.getByRole('alert')).toHaveTextContent('连接已中断');
    if (dark) await captureScene('mobile-provider-error');
    else await captureScene('desktop-provider-error');
  });
}
