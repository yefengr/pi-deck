import { expect, test, type Page } from 'playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { composer, firstMessageSend, reply, firstMessageInput, inner, observeWire, pairPage, prepareContext, startWorld } from './fixture';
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
      const chooseProject = async (name: string, target: Page = page) => {
        await target.getByTestId('chat-target-project').click();
        await target.getByTestId('chat-project').filter({ hasText: name }).click();
        await expect(target.getByTestId('chat-target-project')).toContainText(name);
      };
      await chooseProject(first.name);
      const draft = firstMessageInput(page);
      await expect(draft).toBeEnabled();
      await draft.fill('保留草稿');
      const motion = await page.evaluateHandle(() => {
        const samples: number[] = [];
        const record = (event: TransitionEvent) => {
          const target = event.target;
          if (event.propertyName !== 'transform' || !(target instanceof HTMLElement) || !target.matches('.pm-drawer')) return;
          const sample = () => {
            if (!target.isConnected) return;
            samples.push(target.getBoundingClientRect().x);
            if (target.getAnimations().length) requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        };
        document.addEventListener('transitionrun', record);
        return { samples, stop: () => document.removeEventListener('transitionrun', record) };
      });
      if (width === 390) await page.getByRole('button', { name: '打开导航' }).click();
      await expect(page.getByRole('button', { name: '打开设置' }).first()).toBeVisible();
      await expect(page.getByRole('button', { name: '供应商管理', exact: true })).toHaveCount(0);
      if (width === 390) {
        await page.locator('.mantine-Drawer-overlay').click({ position: { x: width - 8, y: 120 } });
        await expect(page.getByRole('dialog')).toBeHidden();
      }
      const openModels = () => page.getByRole('button', { name: /^模型与思考设置/ }).click();
      const manage = async () => {
        await openModels();
        await page.getByRole('button', { name: '管理', exact: true }).click();
      };
      await manage();
      await expect(page.getByRole('button', { name: '新建分组' })).toBeVisible();
      const panel = page.locator('.pm-drawer');
      const drawerWidth = width === 390 ? width : 720;
      await expect.poll(async () => Math.round((await panel.boundingBox())?.x ?? -1)).toBe(width - drawerWidth);
      await expect(panel).toHaveCSS('width', `${drawerWidth}px`);
      await expect(page.getByRole('dialog')).toHaveCount(1);
      const locked = () => page.evaluate(() => document.body.hasAttribute('data-scroll-locked'));
      await expect.poll(locked).toBe(true);
      const entry = await motion.evaluate(({ samples }) => samples.splice(0));
      const duringSlide = (x: number) => x > width - drawerWidth + 1 && x < width - 1;
      expect(entry.some(duringSlide)).toBe(true);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toBeHidden();
      await expect.poll(locked).toBe(false);
      const exit = await motion.evaluate(({ samples, stop }) => {
        stop();
        return samples;
      });
      expect(exit.some(duringSlide)).toBe(true);
      await motion.dispose();
      await expect(draft).toHaveValue('保留草稿');
      await manage();
      const drawer = page.locator('.pm-drawer');
      const checkTransition = async (direction: -1 | 0 | 1) => {
        const frame = await drawer.evaluate(async (root) => {
          const live = root.querySelector('.pm-stage > .mantine-Drawer-body')!;
          const old = root.querySelector('.pm-leaving > *')!;
          const [enter] = live.getAnimations();
          const [exit] = old.getAnimations();
          for (const animation of [enter, exit]) {
            animation.pause();
            animation.currentTime = Number(animation.effect!.getTiming().duration) / 2;
          }
          const sample = [live, old].map((node) => {
            const style = getComputedStyle(node);
            return { x: new DOMMatrix(style.transform).m41, opacity: Number(style.opacity) };
          });
          for (const animation of [enter, exit]) animation.finish();
          return sample;
        });
        for (const { opacity } of frame) expect(opacity > 0 && opacity < 1).toBe(true);
        expect(frame.map(({ x }) => Math.sign(x) || 0)).toEqual(direction ? [direction, -direction] : [0, 0]);
        await expect(drawer.locator('.pm-leaving > *')).toHaveCount(0);
        await expect(drawer.locator('.pm-stage > .mantine-Drawer-body')).toHaveCSS('transform', 'none');
      };
      const modal = page.locator('.mantine-Modal-content');
      const confirm = () => modal.getByRole('button', { name: '确认', exact: true }).click();
      await drawer.getByRole('button', { name: '新建分组' }).click();
      await expect(modal.getByLabel('名称')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(modal).toBeHidden();
      await expect(drawer).toBeVisible();
      await expect(drawer.getByRole('button', { name: '新建分组' })).toBeFocused();
      await drawer.getByRole('button', { name: '新建分组' }).click();
      await modal.getByLabel('名称').fill('测试分组');
      await confirm();
      await expect(drawer.getByRole('button', { name: /^测试分组/ })).toBeVisible();
      const button = (name: string) => drawer.getByRole('button', { name, exact: true });
      await button('供应商与账号').click();
      await checkTransition(0);
      await button('添加').click();
      await modal.getByRole('button', { name: /^API 供应商/ }).click();
      await modal.getByLabel('名称').fill('测试线路');
      await modal.getByLabel('接口类型').selectOption('fixture');
      await modal.getByLabel('Base URL').fill(url);
      const marker = 'pm-isolated-key-only';
      await modal.getByLabel('API Key').fill(marker);
      await confirm();
      await expect(drawer.getByText('测试线路')).toBeVisible();
      await button('分组').click();
      await drawer.getByText('测试分组').click();
      await checkTransition(1);
      await button('添加模型').click();
      await drawer.getByRole('button', { name: /^测试线路/ }).click();
      await drawer.getByRole('searchbox').fill('synthetic-1');
      await button('Synthetic 1').click();
      await drawer.getByRole('searchbox').fill('synthetic-thinking');
      await button('Synthetic reasoning').click();
      await button('添加已选模型（2）').click();
      await expect(drawer.getByRole('button', { name: /^Synthetic reasoning/ })).toContainText('测试线路 · API');
      await button('设为默认分组').click();
      await confirm();
      await expect(button('默认分组')).toBeDisabled();
      await expect
        .poll(() =>
          wire.received
            .map(inner)
            .some((frame) => frame?.type === 'inspect_project_launch_result' && JSON.stringify(frame).includes('provider_selection')),
        )
        .toBe(true);
      await button('复制分组').click();
      await modal.getByLabel('名称').fill('本次首发');
      await confirm();
      await button('返回').click();
      await checkTransition(-1);
      await drawer.getByText('本次首发').click();
      await drawer.getByRole('button', { name: /^应用到当前会话/ }).click();
      await expect(drawer).toBeHidden();
      const selected = JSON.parse(readFileSync(join(world.agentDir, 'provider-manager.json'), 'utf8'));
      const groupId = selected.groups.find((g: { name: string }) => g.name === '本次首发').id;
      expect(groupId).not.toBe(selected.activeGroupId);
      await expect
        .poll(() =>
          wire.received
            .map(inner)
            .filter((frame) => frame?.type === 'inspect_project_launch_result')
            .map((frame) => frame?.result),
        )
        .toContainEqual(expect.objectContaining({ provider_selection: expect.objectContaining({ groupId }) }));
      await expect(draft).toHaveValue('保留草稿');
      await openModels();
      await page.getByRole('button', { name: '设为项目默认', exact: true }).click();
      await expect(page.getByRole('button', { name: '已设为项目默认', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await page.keyboard.press('Escape');
      if (width === 1280) {
        // 另一台设备独立配对，不能靠复制浏览器存储来获得项目默认。
        const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
        try {
          await prepareContext(phone, world);
          const peer = await phone.newPage();
          const remote = await observeWire(peer, world);
          await pairPage(peer, world, remote);
          expect(await world.cli('owners')).toHaveLength(2);
          await chooseProject(first.name, peer);
          await expect.poll(() => remote.received.map(inner).filter(f => f?.type === 'inspect_project_launch_result').map(f => f?.result))
            .toContainEqual(expect.objectContaining({ project_default: { groupId, provider: 'pm', modelId: 'synthetic-1', thinkingLevel: 'off' } }));
          await expect(firstMessageInput(peer)).toHaveValue('');
          await peer.getByRole('button', { name: /^模型与思考设置/ }).click();
          await expect(peer.getByRole('button', { name: '已设为项目默认', exact: true })).toHaveAttribute('aria-pressed', 'true');
          await expect(peer.getByRole('button', { name: /^切换分组/ })).toContainText('本次首发');
          expect(remote.sent.map(inner).some(f => f?.type === 'start_slot')).toBe(false);
          expect(JSON.stringify(remote.received.map(inner))).not.toContain(marker);
        } finally {
          await phone.close();
        }
      }
      await chooseProject(other.name);
      await expect
        .poll(() => wire.sent.map(inner).find((frame) => frame?.type === 'inspect_project_launch' && frame.project_id === other.project_id))
        .toBeTruthy();
      expect(wire.sent.map(inner).filter((frame) => frame?.project_id === other.project_id && frame?.provider_selection)).toEqual([]);
      await chooseProject(first.name);
      await expect.poll(() => wire.received.map(inner).filter(f => f?.type === 'inspect_project_launch_result').map(f => f?.result))
        .toContainEqual(expect.objectContaining({ project_default: expect.objectContaining({ groupId }) }));
      await expect(draft).toHaveValue('保留草稿');
      expect(wire.sent.map(inner).some((f) => f?.type === 'start_slot')).toBe(false);
      await firstMessageSend(page).click();
      await expect(reply(page)).toBeVisible();
      expect(wire.sent.map(inner).find((f) => f?.type === 'start_slot')).toMatchObject({
        provider_selection: { groupId }, expected_default: { groupId, provider: 'pm', modelId: 'synthetic-1', thinkingLevel: 'off' },
      });
      await composer(page).pressSequentially('/provider');
      await expect(page.getByText('没有匹配的命令。')).toBeVisible();
      await expect(page.getByRole('button', { name: /^\/provider/ })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await composer(page).fill('保留在线草稿');
      await manage();
      await button('供应商与账号').click();
      await expect(drawer.getByText('测试线路')).toBeVisible();
      await button('分组').click();
      await drawer.getByText('测试分组').click();
      await button('复制分组').click();
      await modal.getByLabel('名称').fill('临时分组');
      await confirm();
      await expect(modal).toBeHidden();
      await button('返回').click();
      await page.keyboard.press('Escape');
      await expect(drawer).toBeHidden();
      await expect(composer(page)).toHaveValue('保留在线草稿');
      await openModels();
      await page.getByRole('button', { name: /^切换分组/ }).click();
      await expect(page.getByRole('button', { name: /^临时分组/ })).toContainText('测试线路 · API');
      await page.keyboard.press('Escape');
      await expect(composer(page)).toHaveValue('保留在线草稿');
      await openModels();
      await page.getByRole('button', { name: /^切换分组/ }).click();
      await expect(drawer).toBeHidden();
      await page.getByRole('button', { name: /^临时分组/ }).click();
      await expect(page.getByText('已应用「临时分组」 · API Key · 测试线路', { exact: true }).first()).toBeVisible();
      await expect(drawer).toBeHidden();
      await expect
        .poll(() =>
          wire.received
            .map(inner)
            .some(
              (frame) =>
                frame?.action === 'provider_select' && frame.type === 'action_ok' && JSON.stringify(frame.provider_binding).includes('临时分组'),
            ),
        )
        .toBe(true);
      expect(world.inputs).toHaveLength(1);
      expect(JSON.stringify(wire.sent.map(inner).filter((frame) => frame?.type === 'user_message'))).not.toContain('/provider');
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
