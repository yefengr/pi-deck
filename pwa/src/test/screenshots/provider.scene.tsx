import { page as browser } from 'vitest/browser';
import { expect } from 'vitest';
import { ProviderManager } from '@/provider-manager';
import { captureScene, prepareScene, sceneTest, renderScene } from './scenes';
for (const layout of ['desktop', 'mobile'] as const)
  for (const page of ['groups', 'switch'] as const) {
    sceneTest(layout, `供应商 ${page}`, async () => {
      await prepareScene(layout, { appearance: layout === 'mobile' ? 'dark' : 'light' });
      let selected = '';
      const writes: unknown[] = [];
      renderScene(
        <div className="pwa-root">
          <ProviderManager
            page={page}
            busy={false}
            computer="开发电脑"
            close={() => {}}
            model={{ provider: 'pm', id: 'gpt-6.3-astra' }}
            binding={{ groupId: 'a', stale: false }}
            execute={async (op) => {
              if (op.kind !== 'read') writes.push(op);
              return {
              snapshot: {
                revision: 'demo',
                activeGroupId: 'a',
                providers: [
                  {
                    id: 'api',
                    name: '开发 API',
                    baseUrl: 'https://example.invalid',
                    configured: true,
                    provider: 'openai',
                  },
                ],
                codexAccounts: [{ id: 'account', name: 'Codex 订阅', configured: true }],
                catalog: [{ provider: 'openai-codex', modelId: 'gpt-6.1' }],
                groups: [
                  {
                    id: 'a',
                    name: '日常开发',
                    codexAccountId: 'account',
                    routes: [{ provider: 'openai-codex', modelId: 'gpt-6.3-astra' }],
                  },
                  {
                    id: 'b',
                    name: '按量计费',
                    routes: [{ provider: 'openai', providerId: 'api', modelId: 'gpt-6.3-astra' }],
                  },
                ],
              },
            }; }}
            select={async (s) => {
              selected = s.groupId;
            }}
          />
        </div>,
      );
      await expect.poll(() => document.body.innerText).toContain('按量计费');
      if (layout === 'desktop') {
        if (page === 'groups') await captureScene('desktop-provider-manager');
        else await captureScene('desktop-provider-switch');
      } else if (page === 'groups') await captureScene('mobile-provider-manager');
      else await captureScene('mobile-provider-switch');
      if (page === 'switch') {
        document.querySelectorAll('button').forEach((el) => {
          if (el.textContent?.includes('按量计费')) el.click();
        });
        expect(selected).toBe('b');
      } else {
        const click = (name: string) => browser.getByRole('button', { name }).click();
        await click('按量计费');
        await click('添加模型');
        await browser.getByRole('combobox', { name: 'Codex 账号' }).selectOptions('account');
        await click('取消');
        await expect.element(browser.getByText('未绑定 · 可单独用于生图')).toBeVisible();
        expect(writes).toEqual([]);
        await click('添加模型');
        await browser.getByRole('combobox', { name: 'Codex 账号' }).selectOptions('account');
        await click('确认');
        expect(writes).toEqual([{kind: 'update', revision: 'demo', mutation: {
          kind: 'set_route', id: 'b', provider: 'openai-codex', modelId: 'gpt-6.1', accountId: 'account',
        }}]);
        await click('返回分组');
        await click('供应商与账号');
        await click('开发 API');
        await click('编辑供应商');
        await browser.getByRole('textbox', { name: 'Base URL' }).fill('http://fixture.invalid/v1');
        await click('确认');
        await expect.element(browser.getByRole('alert')).toHaveTextContent('未使用 HTTPS');
        expect(writes).toHaveLength(1);
        await click('仍然保存');
        expect(writes[1]).toMatchObject({ mutation: { kind: 'edit_provider', baseUrl: 'http://fixture.invalid/v1' } });
      }
    });
  }

for (const layout of ['desktop', 'mobile'] as const)
  sceneTest(layout, '首次管理与连接失败', async () => {
    await prepareScene(layout, { appearance: layout === 'mobile' ? 'dark' : 'light' });
    const empty = { revision: 'demo', groups: [], providers: [], codexAccounts: [], catalog: [] };
    const screen = await renderScene(
      <div className="pwa-root">
        <ProviderManager
          page="groups"
          busy={false}
          computer="开发电脑"
          close={() => {}}
          select={async () => {}}
          execute={async () => ({ snapshot: empty })}
        />
      </div>,
    );
    await expect.poll(() => document.body.innerText).toContain('暂无可用分组');
    if (layout === 'desktop') await captureScene('desktop-provider-empty');
    else await captureScene('mobile-provider-empty');
    await screen.unmount();
    renderScene(
      <div className="pwa-root">
        <ProviderManager
          page="groups"
          busy={false}
          computer="开发电脑"
          close={() => {}}
          select={async () => {}}
          execute={async () => ({ error: '连接已中断，请重新加载' })}
        />
      </div>,
    );
    await expect.poll(() => document.body.innerText).toContain('连接已中断');
    if (layout === 'desktop') await captureScene('desktop-provider-error');
    else await captureScene('mobile-provider-error');
  });
