import { expect, type Page } from 'playwright/test';
import { composer, desktopNavigation, inner, observeWire, pairPage, prepareContext, selectSession, sessionRows, startWorld, submitFirstMessage, test, type Wire } from './fixture';

const sent = (wire: Wire[], type: string) => wire.map(inner).filter(frame => frame?.type === type);
const drawer = (tab: Page) => tab.getByRole('region', { name: '排队的消息' });
async function send(tab: Page, text: string) {
  await composer(tab).fill(text);
  await tab.getByRole('button', { name: '发送消息', exact: true }).click();
}

test('同一配对两窗口：共享队列仅操作窗回填，关闭旧窗口不覆盖最后一次编辑或清空', async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const a = await context.newPage();
    await pairPage(a, world, await observeWire(a, world));
    await submitFirstMessage(a, 'fixture-hold 多窗口');
    await expect.poll(() => typeof world.inputs[0]?.release).toBe('function');
    const open = async () => {
      const tab = await context.newPage();
      const wire = await observeWire(tab, world);
      await tab.goto(`${world.baseURL}/app`);
      await selectSession(sessionRows(desktopNavigation(tab), 'online'));
      await expect.poll(() => sent(wire.received, 'session_ready').length).toBeGreaterThan(0);
      await expect(composer(tab)).toBeEditable();
      return tab;
    };
    const b = await open();
    await send(a, '可撤回的内容');
    await expect(drawer(b).getByText('可撤回的内容')).toBeVisible();
    await composer(a).fill('窗口 A 继续输入');
    await drawer(b).getByRole('button', { name: /撤回编辑/ }).click();
    await expect(composer(b)).toHaveValue('可撤回的内容');
    await expect(composer(a)).toHaveValue('窗口 A 继续输入');
    await composer(b).fill('窗口 B 最后编辑');
    await a.close();
    const c = await open();
    await expect(composer(c)).toHaveValue('窗口 B 最后编辑');
    await composer(c).fill('不要复活这份草稿');
    await composer(b).fill('');
    await c.close();
    await expect(composer(await open())).toHaveValue('');
    expect(world.inputs).toHaveLength(1);
    world.inputs[0].release();
  } finally { await context.close(); await world.cleanup(); }
});

test('三端共享：跨端撤回附件不重新上传，另一条插入原轮，只有原端结算投递', async ({ browser }) => {
  const world = await startWorld();
  const contexts = await Promise.all([1, 2, 3].map(() => browser.newContext({ serviceWorkers: 'block' })));
  try {
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online();
    const tabs = await Promise.all(contexts.map(async context => {
      await prepareContext(context, world);
      const page = await context.newPage();
      return { page, wire: await observeWire(page, world) };
    }));
    for (const { page, wire } of tabs) await pairPage(page, world, wire);
    const [a, b, c] = tabs;
    await submitFirstMessage(a.page, 'fixture-hold 三端共享');
    await expect.poll(() => typeof world.inputs[0]?.release).toBe('function');
    for (const tab of [b, c]) {
      await selectSession(sessionRows(desktopNavigation(tab.page), 'online'));
      await expect.poll(() => sent(tab.wire.received, 'attachment_capabilities').length).toBeGreaterThan(0);
    }
    await c.page.setViewportSize({ width: 390, height: 844 });
    const name = 'shared-queue.txt';
    const [picker] = await Promise.all([b.page.waitForEvent('filechooser'), b.page.getByRole('button', { name: '添加附件', exact: true }).click()]);
    await picker.setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('waiting for cross-device restore') });
    await send(b.page, '请阅读这个文件');
    for (const { page } of tabs) await expect(drawer(page).getByText('请阅读这个文件')).toBeVisible();
    await expect(drawer(c.page).getByRole('button', { name: /插入到会话/ })).toHaveCount(0);
    const original = sent(b.wire.sent, 'user_message')[0]!;
    await drawer(c.page).getByRole('button', { name: /撤回编辑/ }).click();
    await expect(composer(c.page)).toHaveValue('请阅读这个文件');
    await expect(composer(b.page)).toHaveValue('');
    await expect(composer(a.page)).toHaveValue('');
    await expect.poll(() => sent(b.wire.received, 'user_message_status')).toContainEqual(expect.objectContaining({
      status: 'cancelled', client_request_id: original.client_request_id, in_reply_to: original.id,
    }));
    await send(c.page, '编辑后重发附件');
    await expect(drawer(a.page).getByText('编辑后重发附件')).toBeVisible();
    expect(sent(c.wire.sent, 'attachment_begin')).toHaveLength(0);
    expect(sent(c.wire.sent, 'user_message')[0]?.attachment_ids).toHaveLength(1);
    await send(b.page, '先插入当前轮');
    await drawer(c.page).getByRole('button', { name: /插入到会话.*先插入当前轮/ }).click();
    await expect.poll(() => sent(c.wire.received, 'queued_message_result').at(-1)?.status).toBe('accepted');
    const steer = sent(c.wire.sent, 'queued_message_steer')[0]!;
    const inserted = sent(b.wire.sent, 'user_message').at(-1)!;
    expect(steer.target_id).not.toBe(inserted.client_request_id);
    world.inputs[0].release();
    await expect.poll(() => sent(b.wire.received, 'user_message_status')).toContainEqual(expect.objectContaining({
      status: 'committed', in_reply_to: inserted.id, group_id: steer.group_id, client_request_id: inserted.client_request_id,
    }));
    await expect.poll(() => world.inputs.length).toBe(3);
    expect(world.inputs[1].text).toContain('先插入当前轮');
    expect(world.inputs[2].text).toContain('编辑后重发附件');
    const preview = '.pwa-message-list .pwa-attachment-card button.pwa-attachment-open';
    for (const { page } of tabs) await expect(page.locator(preview).filter({ hasText: name })).toBeVisible();
    await a.page.locator(preview).filter({ hasText: name }).click();
    await expect(a.page.getByRole('region', { name, exact: true })).toContainText('waiting for cross-device restore');
    expect(sent(c.wire.received, 'user_message_status').some(frame => frame?.client_request_id === inserted.client_request_id)).toBe(false);
  } finally {
    await Promise.all(contexts.map(context => context.close()));
    await world.cleanup();
  }
});
