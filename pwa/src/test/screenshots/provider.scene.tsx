import { page as browser, userEvent } from 'vitest/browser';
import { expect } from 'vitest';
import { ProviderManager } from '@/provider-manager';
import { captureScene, prepareScene, sceneTest, renderScene } from './scenes';
import { defaultSession, loginConversation, mountSessionWorkspace, ready } from './session-fixtures';

const id = (n: number) => `10000000-0000-4000-8000-00000000000${n}`;
const model = {
  provider: 'pm',
  id: 'gpt-6.3-astra',
  name: 'gpt-6.3-astra',
  reasoning: true,
  context_window: 200000,
  vision: true,
};
const binding = { groupId: id(1), groupName: '日常开发', channel: '个人账号', imageAccount: '个人账号', stale: false };
const codex = 'openai-codex';
const route = { provider: codex, modelId: model.id };
const api = { provider: 'openai', providerId: id(6), modelId: model.id };
const snapshot = {
  revision: 'a'.repeat(64),
  activeGroupId: id(1),
  groups: [
    {
      id: id(1),
      name: '日常开发',
      codexAccountId: id(5),
      routes: [route, { ...route, modelId: 'gpt-6-luna' }, { ...api, modelId: 'gpt-5-mini' }],
    },
    { id: id(2), name: '按量计费', routes: [api] },
    { id: id(3), name: '团队订阅', codexAccountId: id(7), routes: [route] },
    { id: id(4), name: '文档润色', routes: [{ ...api, modelId: 'gpt-5-mini' }] },
  ],
  codexAccounts: [
    { id: id(5), name: '个人账号', configured: true },
    { id: id(7), name: '团队账号', configured: true },
    { id: id(8), name: '备用账号', configured: false },
  ],
  providers: [{ id: id(6), provider: 'openai', name: '北辰 API', baseUrl: 'https://example.invalid/v1', configured: true }],
  catalog: [
    { provider: codex, modelId: 'gpt-6.1' },
    { provider: 'openai', modelId: 'gpt-6.1' },
    route,
    { provider: codex, modelId: 'gpt-6-luna' },
    { provider: 'openai', modelId: 'gpt-5-mini' },
    { provider: 'openai', modelId: model.id },
  ],
};
const click = (name: string | RegExp) => browser.getByRole('button', { name, exact: typeof name === 'string' }).click({ timeout: 3000 });
for (const layout of ['desktop', 'mobile'] as const) {
  const dark = layout === 'mobile';
  sceneTest(layout, '模型面板和分组始终留在会话中', async () => {
    await mountSessionWorkspace(layout, { dark, providers: { snapshot, model, binding } });
    const channel = await defaultSession();
    await ready(channel, loginConversation());
    await click(/^模型与思考设置/);
    await expect.element(browser.getByRole('button', { name: /切换分组.*个人账号/ })).toBeVisible();
    if (dark) await captureScene('mobile-provider-panel');
    else await captureScene('desktop-provider-panel');
    const manage = browser.getByRole('button', { name: '管理', exact: true });
    expect((await manage.findElement()).closest('.pm-heading')?.textContent).toContain('模型与思考');
    await click(/^切换分组/);
    await expect.element(browser.getByRole('button', { name: /按量计费.*北辰 API/ })).toBeVisible();
    expect(document.querySelector('[role=dialog]')).toBeNull();
    if (dark) await captureScene('mobile-provider-switch');
    else await captureScene('desktop-provider-switch');
    await click(/^文档润色/);
    await click('选择模型');
    await expect.element(browser.getByRole('button', { name: /gpt-6.3-astra.*个人账号/ })).toBeVisible();
    expect(channel.frames.some((frame) => frame.type === 'provider_select')).toBe(false);
    await click('返回');
    await click(/^切换分组/);
    await click(/^按量计费/);
    expect(document.querySelector('[role=dialog]')).toBeNull();
    expect(channel.frames.filter((frame) => frame.type === 'provider_select')).toMatchObject([
      { provider_selection: { groupId: id(2), revision: snapshot.revision } },
    ]);
  });
  sceneTest(layout, '分组详情、搜索和选择线路，取消绑定不写入', async () => {
    await prepareScene(layout, { appearance: dark ? 'dark' : 'light' });
    const writes: unknown[] = [];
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
            return { snapshot };
          }}
        />
      </div>,
    );
    await expect.element(browser.getByRole('button', { name: /^按量计费/ })).toBeVisible();
    if (dark) await captureScene('mobile-provider-manager');
    else await captureScene('desktop-provider-manager');
    await click(/^日常开发/);
    if (dark) await captureScene('mobile-provider-detail');
    else await captureScene('desktop-provider-detail');
    await click('删除分组');
    await expect.element(browser.getByText('无法完成操作')).toBeVisible();
    await click('取消');
    expect(writes).toEqual([]);
    await click('返回');
    await click(/^按量计费/);
    await click('添加模型');
    const search = browser.getByRole('searchbox');
    await search.fill('不存在');
    await expect.element(browser.getByText('没有匹配的模型')).toBeVisible();
    await search.fill('北辰');
    await expect.element(browser.getByRole('button', { name: /gpt-6.3-astra/ })).not.toBeInTheDocument();
    await search.fill('');
    if (dark) await captureScene('mobile-provider-search');
    else await captureScene('desktop-provider-search');
    await click(/^gpt-6.1/);
    if (dark) await captureScene('mobile-provider-route');
    else await captureScene('desktop-provider-route');
    await click(/^Codex 订阅/);
    await browser.getByRole('combobox', { name: 'Codex 账号' }).selectOptions(id(5));
    await click('取消');
    expect(writes).toEqual([]);
    await click(/^Codex 订阅/);
    await click('确认');
    expect(writes).toEqual([
      {
        kind: 'update',
        revision: snapshot.revision,
        mutation: { kind: 'set_route', id: id(2), provider: codex, modelId: 'gpt-6.1', accountId: id(5) },
      },
    ]);
    await click('返回');
    await click('供应商与账号');
    if (dark) await captureScene('mobile-provider-accounts');
    else await captureScene('desktop-provider-accounts');
    await click(/^北辰 API/);
    await click(/^按量计费/);
    await click('返回');
    await click('删除供应商');
    await expect.element(browser.getByText(/请先解除以下分组的引用/)).toBeVisible();
    await click('取消');
    await click('编辑供应商');
    await expect.element(browser.getByText('修改共享供应商')).toBeVisible();
    await click('继续');
    await browser.getByRole('textbox', { name: 'Base URL' }).fill('http://fixture.invalid/v1');
    await click('确认');
    await expect.element(browser.getByRole('alert')).toHaveTextContent('未使用 HTTPS');
    expect(writes).toHaveLength(1);
    await click('仍然保存');
    expect(writes[1]).toMatchObject({ mutation: { kind: 'edit_provider', baseUrl: 'http://fixture.invalid/v1' } });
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
