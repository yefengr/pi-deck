import { expect, test } from 'playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  composer,
  firstMessageSend,
  reply,
  firstMessageInput,
  inner,
  observeWire,
  pairPage,
  prepareContext,
  startWorld,
} from './fixture';
for (const width of [1280, 390])
  test(`首次供应商管理与草稿保留 ${width}`, async ({ browser }) => {
    const world = await startWorld();
    const context = await browser.newContext({ viewport: { width, height: 840 }, serviceWorkers: 'block' });
    try {
      const first = await world.cli('project', 'add', world.project);
      const otherPath = join(world.scratch, 'second-target');
      mkdirSync(otherPath);
      const other = await world.cli('project', 'add', otherPath);
      const url = JSON.parse(readFileSync(join(world.agentDir, 'models.json'), 'utf8')).providers.fixture.baseUrl;
      writeFileSync(
        join(world.agentDir, 'settings.json'),
        JSON.stringify({ defaultProvider: 'pm', defaultModel: 'synthetic-1', enabledModels: ['pm/*'] }),
      );
      await world.host();
      await world.online();
      await prepareContext(context, world);
      const page = await context.newPage();
      const wire = await observeWire(page, world);
      await pairPage(page, world, wire);
      const chooseProject = async (name: string) => {
        await page.getByTestId('chat-target-project').click();
        await page.getByTestId('chat-project').filter({ hasText: name }).click();
        await expect(page.getByTestId('chat-target-project')).toContainText(name);
      };
      await chooseProject(first.name);
      const draft = firstMessageInput(page);
      await expect(draft).toBeEnabled();
      await draft.fill('保留草稿');
      if (width === 390) await page.getByRole('button', { name: '打开导航' }).click();
      await page.getByRole('button', { name: '供应商管理', exact: true }).click();
      await expect(page.getByRole('button', { name: '新建分组' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toBeHidden();
      await expect(draft).toHaveValue('保留草稿');
      await page.getByRole('button', { name: /^模型与思考设置/ }).click();
      await page.getByRole('button', { name: '管理', exact: true }).click();
      const drawer = page.getByRole('dialog');
      await drawer.getByRole('button', { name: '新建分组' }).click();
      await drawer.getByLabel('名称').fill('测试分组');
      await drawer.getByRole('button', { name: '确认' }).click();
      await expect(drawer.getByText('测试分组')).toBeVisible();
      const button = (name: string) => drawer.getByRole('button', { name, exact: true });
      await button('供应商与账号').click();
      await button('添加供应商').click();
      await drawer.getByLabel('名称').fill('测试线路');
      await drawer.getByLabel('接口类型').selectOption('fixture');
      await drawer.getByLabel('Base URL').fill(url);
      const marker = 'pm-isolated-key-only';
      await drawer.getByLabel('API Key').fill(marker);
      await button('确认').click();
      await expect(drawer.getByText('测试线路')).toBeVisible();
      await button('分组').click();
      await drawer.getByText('测试分组').click();
      await button('添加模型').click();
      await drawer.getByLabel('渠道').selectOption({ label: '测试线路' });
      await drawer.getByRole('combobox', { name: /^模型/ }).selectOption('synthetic-1');
      await button('确认').click();
      await button('设为新会话默认').click();
      await expect(button('设为新会话默认')).toBeDisabled();
      await expect
        .poll(() =>
          wire.received
            .map(inner)
            .some(
              (frame) =>
                frame?.type === 'inspect_project_launch_result' && JSON.stringify(frame).includes('provider_selection'),
            ),
        )
        .toBe(true);
      await button('复制分组').click();
      await drawer.getByLabel('名称').fill('本次首发');
      await button('确认').click();
      await button('返回分组').click();
      await drawer.getByText('本次首发').click();
      await button('应用到当前会话').click();
      await expect(drawer).toBeHidden();
      const selected = JSON.parse(readFileSync(join(world.agentDir, 'provider-manager.json'), 'utf8'));
      const groupId = selected.groups.find((g: { name: string }) => g.name === '本次首发').id;
      expect(groupId).not.toBe(selected.activeGroupId);
      await expect.poll(() => wire.received.map(inner).filter(frame => frame?.type === 'inspect_project_launch_result')
        .map(frame => frame?.result)).toContainEqual(expect.objectContaining({ provider_selection: expect.objectContaining({ groupId }) }));
      await expect(draft).toHaveValue('保留草稿');
      await chooseProject(other.name);
      await expect.poll(() => wire.sent.map(inner).find(frame => frame?.type === 'inspect_project_launch'
        && frame.project_id === other.project_id)).toBeTruthy();
      expect(wire.sent.map(inner).filter(frame => frame?.project_id === other.project_id && frame?.provider_selection)).toEqual([]);
      await chooseProject(first.name);
      await expect(draft).toHaveValue('保留草稿');
      expect(wire.sent.map(inner).some((f) => f?.type === 'start_slot')).toBe(false);
      await firstMessageSend(page).click();
      await expect(reply(page)).toBeVisible();
      expect(wire.sent.map(inner).find((f) => f?.type === 'start_slot')?.provider_selection).toMatchObject({ groupId });
      const command = async (text: string) => {
        await composer(page).fill(text);
        await page.getByRole('button', { name: '发送消息', exact: true }).click();
        await expect(drawer).toBeVisible();
      };
      await command('/provider list');
      await expect(drawer.getByText('测试线路')).toBeVisible();
      await page.keyboard.press('Escape');
      await command('/provider group');
      await drawer.getByText('测试分组').click();
      await button('复制分组').click();
      await drawer.getByLabel('名称').fill('临时分组');
      await button('确认').click();
      await expect(button('返回分组')).toBeVisible();
      await page.keyboard.press('Escape');
      await command('/provider');
      await drawer.getByText('临时分组').click();
      await expect(drawer).toBeHidden();
      await expect.poll(() => wire.received.map(inner).some(frame => frame?.action === 'provider_select'
        && frame.type === 'action_ok' && JSON.stringify(frame.provider_binding).includes('临时分组'))).toBe(true);
      expect(world.inputs).toHaveLength(1);
      await composer(page).fill('切换后再次发送');
      await page.getByRole('button', { name: '发送消息', exact: true }).click();
      await expect.poll(() => world.inputs.length).toBe(2);
      expect(JSON.stringify(wire.received.map(inner))).not.toContain(marker);
      expect(JSON.stringify(wire.sent.map(inner).filter((f) => f?.type !== 'provider_manage'))).not.toContain(marker);
      expect(JSON.stringify(await context.storageState({ indexedDB: true }))).not.toContain(marker);
      expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(marker);
    } finally {
      await context.close();
      await world.cleanup();
    }
  });
