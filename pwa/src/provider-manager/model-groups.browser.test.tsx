import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { providerOperationSchema, type ProviderOperation, type ProviderResult, type ProviderSnapshot } from '@pi-deck/protocol/control';
import { setLanguagePreference } from '@/lib/i18n/locale';
import { renderPwa } from '@/test/browser/render';
import { ProviderManager, type Page } from './index';
import { useScrollIndicator } from '@/lib/ui/scroll-indicator';

function ScrollIndicator() {
  useScrollIndicator();
  return null;
}

const codex = 'openai-codex';
const [daily, imageOnly, personal, team, expired, gateway, deepseek] = Array.from({ length: 7 }, () => crypto.randomUUID());
const alpha = { modelId: 'alpha', name: 'Alpha Model' };
const beta = { modelId: 'beta', name: 'Beta Model' };
const gamma = { modelId: 'gamma', name: 'Gamma Model' };
const codexOnly = { modelId: 'private', name: 'Subscription Only' };
const api = { id: gateway, name: 'Gateway', provider: 'openai', baseUrl: 'https://gateway.invalid/v1', configured: true };
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const locked = () => document.body.hasAttribute('data-scroll-locked') || document.documentElement.hasAttribute('data-scroll-locked');

function initial(): ProviderSnapshot {
  return {
    revision: 'a'.repeat(64), activeGroupId: daily,
    groups: [
      { id: daily, name: 'Daily', imageAccountId: personal, routes: [{ provider: codex, accountId: personal, modelId: alpha.modelId }] },
      { id: imageOnly, name: 'API and images', imageAccountId: personal, routes: [{ provider: 'openai', providerId: gateway, modelId: beta.modelId }] },
    ],
    providers: [api, { id: deepseek, name: 'DeepSeek', provider: 'anthropic', baseUrl: 'https://api.invalid', configured: true }],
    codexAccounts: [
      { id: personal, name: 'Personal', configured: true }, { id: team, name: 'Team', configured: true }, { id: expired, name: 'Expired', configured: false },
    ],
    catalog: [
      ...[alpha, codexOnly].map((entry) => ({ ...entry, provider: codex })),
      ...[alpha, beta, gamma, beta].map((entry) => ({ ...entry, provider: 'openai' })),
      { ...gamma, provider: 'anthropic' },
    ],
  };
}

async function ready(title: string) {
  const heading = page.getByRole('heading', { name: title, exact: true });
  await expect.element(heading).toBeVisible();
  await expect.poll(() => document.querySelector('.pm-leaving > *')).toBeNull();
}

async function drill(action: string | RegExp, title: string, from: string, to: string) {
  const stages: { from?: string | null; to?: string | null; fade: number; dim: number }[] = [];
  let frame = 0;
  const sample = () => {
    const outgoing = document.querySelector('.pm-leaving > *');
    const incoming = document.querySelector('.pm-stage > .mantine-Drawer-body');
    const overlay = document.querySelector('.mantine-Drawer-overlay');
    if (outgoing && incoming && overlay) stages.push({
      from: outgoing.textContent, to: incoming.textContent, fade: Number(getComputedStyle(outgoing).opacity), dim: Number(getComputedStyle(overlay).opacity),
    });
    frame = requestAnimationFrame(sample);
  };
  sample();
  try {
    await button(action).click();
    await ready(title);
    await expect.element(page.getByRole('heading', { name: title, exact: true })).toHaveFocus();
    expect(stages.some((entry) => entry.fade > 0 && entry.fade < 1)).toBe(true);
    expect(stages.every((entry) => entry.from?.includes(from) && entry.to?.includes(to) && entry.dim === 1)).toBe(true);
  } finally {
    cancelAnimationFrame(frame);
  }
}

async function mount(tab: Page, execute: (op: ProviderOperation) => ProviderResult | Promise<ProviderResult>, width = 1280, active = false) {
  setLanguagePreference('en');
  await page.viewport(width, 850);
  const calls: ProviderOperation[] = [];
  await renderPwa(<><ScrollIndicator /><ProviderManager page={tab} computer="Demo" busy={false} close={() => {}} select={async () => {}}
    model={active ? { id: alpha.modelId, provider: 'pm' } : undefined}
    execute={async (op) => { calls.push(providerOperationSchema.parse(op)); return execute(op); }} /></>);
  await ready('Provider management');
  await expect.poll(() => document.querySelector('.pm-drawer')?.getBoundingClientRect().right).toBeCloseTo(width, 0);
  return calls;
}

test('顶栏滚动线只读取当前正文，不读取离场克隆的滚动标记', async () => {
  const snapshot = initial();
  snapshot.providers.push(...Array.from({ length: 24 }, (_, index) => ({ ...api, id: crypto.randomUUID(), name: `Extra ${index}` })));
  await mount('providers', () => ({ snapshot }));
  const body = document.querySelector<HTMLElement>('.pm-stage > .mantine-Drawer-body')!;
  const header = document.querySelector('.pm-drawer > header')!;
  const line = () => getComputedStyle(header, '::after').opacity;
  expect(line()).toBe('0');
  body.scrollTop = 120;
  await expect.poll(() => body.hasAttribute('data-scroll-edge')).toBe(true);
  await expect.poll(line).toBe('1');
  const clone = body.cloneNode(true) as HTMLElement;
  document.querySelector('.pm-leaving')!.append(clone);
  body.scrollTop = 0;
  await expect.poll(() => body.hasAttribute('data-scroll-edge')).toBe(false);
  expect(clone.hasAttribute('data-scroll-edge')).toBe(true);
  await expect.poll(line).toBe('0');
  clone.remove();
});

test('供应商先选、单来源去重批量添加；并发冲突后保留选项和搜索，复核后用新版本提交', async () => {
  const snapshot = initial();
  snapshot.catalog.push(...Array.from({ length: 24 }, (_, i) => ({ provider: 'openai', modelId: `extra-${i}`, name: `Extra Model ${i}` })));
  const pending = Promise.withResolvers<void>();
  let conflicted = false;
  const calls = await mount('groups', async (op) => {
    if (op.kind === 'update' && op.mutation.kind === 'add_routes') {
      if (!conflicted) {
        await pending.promise;
        snapshot.revision = 'b'.repeat(64);
        snapshot.groups[0].routes.push({ provider: 'anthropic', providerId: deepseek, modelId: gamma.modelId });
        conflicted = true;
        return { error: 'Configuration changed' };
      }
      const { provider, providerId, accountId, modelIds } = op.mutation;
      snapshot.groups[0].routes.push(...modelIds.map((modelId) => ({ provider, providerId, accountId, modelId })));
    }
    return { snapshot: structuredClone(snapshot) };
  }, 390);
  await button(/^Daily /).click();
  await ready('Daily');
  await drill('Add model', 'Choose provider or account', 'Alpha Model', 'Gateway');
  await expect.element(button(/^Expired /)).toBeDisabled();
  await drill(/^Gateway /, 'Choose models', 'Gateway', 'Beta Model');
  const scroller = document.querySelector('.pm-stage > .mantine-Drawer-body')!;
  expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
  expect(document.querySelector('.pm-batch-action button')?.getBoundingClientRect().bottom).toBeLessThan(window.innerHeight);
  await expect.element(button(/^Alpha Model /)).toBeDisabled();
  await expect.element(button('Subscription Only')).not.toBeInTheDocument();
  await button('Gamma Model').click();
  await drill('Back', 'Choose provider or account', 'Gamma Model', 'Gateway');
  await button(/^Gateway /).click();
  await ready('Choose models');
  await expect.element(button('Add selected models (0)')).toBeDisabled();
  expect(calls.map((op) => op.kind)).toEqual(['read']);

  const search = page.getByRole('searchbox', { name: 'Search models' });
  await search.fill('beta');
  await button('Beta Model').click();
  await search.fill('gamma');
  await button('Gamma Model').click();
  await button('Add selected models (2)').click();
  try {
    await expect.element(button('Back')).toBeDisabled();
    await expect.element(button('Gamma Model')).toBeDisabled();
  } finally {
    pending.resolve();
  }
  await expect.element(page.getByText('Configuration changed')).toBeVisible();
  await expect.element(button('Gamma Model')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(button('Add selected models (2)')).toBeDisabled();
  await button('Retry').click();
  await expect.element(button(/^Gamma Model Already in group/)).toHaveAttribute('aria-pressed', 'true');
  await expect.element(search).toHaveValue('gamma');
  await expect.element(button('Add selected models (2)')).toBeDisabled();
  await button(/^Gamma Model Already in group/).click();
  await expect.element(button(/^Gamma Model Already in group/)).toBeDisabled();
  await button('Add selected models (1)').click();
  await ready('Daily');
  await expect.element(button(/^Beta Model Gateway · API/)).toBeVisible();
  await expect.element(button(/^Gamma Model DeepSeek · API/)).toBeVisible();
  expect(calls).toEqual([
    { kind: 'read' },
    { kind: 'update', revision: 'a'.repeat(64), mutation: { kind: 'add_routes', id: daily, provider: 'openai', providerId: gateway, modelIds: ['beta', 'gamma'] } },
    { kind: 'read' },
    { kind: 'update', revision: 'b'.repeat(64), mutation: { kind: 'add_routes', id: daily, provider: 'openai', providerId: gateway, modelIds: ['beta'] } },
  ]);
});

test('模型只替换所选线路；生图可独立解除；取消保留设置、返回焦点及正在使用保护', async () => {
  const snapshot = initial();
  snapshot.groups[0].routes.push({ provider: 'anthropic', providerId: deepseek, modelId: gamma.modelId });
  const calls = await mount('groups', (op) => {
    if (op.kind === 'update' && op.mutation.kind === 'set_route') {
      const { modelId, provider, accountId, providerId } = op.mutation;
      snapshot.groups[0].routes = snapshot.groups[0].routes.map((r) =>
        r.modelId === modelId ? { modelId, provider, accountId, providerId } : r,
      );
    } else if (op.kind === 'update' && op.mutation.kind === 'bind_image') {
      snapshot.groups[0].imageAccountId = op.mutation.accountId ?? undefined;
    }
    return { snapshot: structuredClone(snapshot) };
  }, 1280, true);
  await button(/^Daily /).click();
  await ready('Daily');
  await button(/^Alpha Model Personal/).click();
  await ready('Alpha Model');
  await expect.element(button(/^Personal Codex/)).toHaveAttribute('aria-pressed', 'true');
  await expect.element(button(/^Expired Codex/)).toBeDisabled();
  await expect.element(button(/^DeepSeek API/)).not.toBeInTheDocument();
  await button('Remove model').click();
  await expect.element(page.getByText('Switch away from the current model and keep a route in the default group.')).toBeVisible();
  await button('Cancel').click();
  await expect.element(button('Remove model')).toHaveFocus();
  const teamRow = button(/^Team Codex/);
  await teamRow.click();
  await expect.element(page.getByRole('dialog', { name: 'Change model route' })).toBeVisible();
  expect(document.querySelector('.pwa-root .mantine-Modal-content')).not.toBeNull();
  expect(locked()).toBe(true);
  await userEvent.keyboard('{Escape}');
  await expect.element(teamRow).toHaveFocus();
  await ready('Alpha Model');
  expect(calls).toEqual([{ kind: 'read' }]);
  await teamRow.click();
  await button('Change route').click();
  await ready('Daily');
  await expect.element(button(/^Alpha Model Team/)).toBeVisible();
  await button(/^Image account Independent/).click();
  await ready('Image account');
  await expect.element(button(/^Personal Codex/)).toHaveAttribute('aria-pressed', 'true');
  await button(/^Unbound No image account/).click();
  await expect.element(page.getByRole('dialog', { name: 'Change image account' })).toBeVisible();
  await button('Confirm').click();
  await ready('Daily');
  await expect.element(button(/^Image account Independent.*Unbound/)).toBeVisible();
  await expect.element(button(/^Alpha Model Team/)).toBeVisible();
  await expect.element(button(/^Gamma Model DeepSeek/)).toBeVisible();
  expect(calls.slice(1).map((op) => op.kind === 'update' && op.mutation)).toEqual([
    { kind: 'set_route', id: daily, provider: codex, accountId: team, modelId: alpha.modelId },
    { kind: 'bind_image', id: daily, accountId: null },
  ]);
  await userEvent.keyboard('{Escape}');
  await ready('Provider management');
  expect(locked()).toBe(true);
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => locked()).toBe(false);
});

test('关联分组是静态用途说明；新增和编辑只提交模板选择，不查询余额', async () => {
  const snapshot = initial();
  snapshot.providers[0].quotaTemplate = 'sub2api';
  const calls = await mount('providers', (op) => {
    if (op.kind === 'update' && op.mutation.kind === 'edit_provider') snapshot.providers[0].quotaTemplate = op.mutation.quotaTemplate;
    return { snapshot: structuredClone(snapshot) };
  });
  await button(/^Personal Codex/).click();
  await ready('Personal');
  await expect.element(page.getByText('Alpha Model · Images')).toBeVisible();
  await expect.element(page.getByRole('region', { name: 'Linked groups' })).toHaveTextContent('API and images');
  await expect.element(button(/Daily|API and images/)).not.toBeInTheDocument();
  await button('Delete account').click();
  await expect.element(page.getByText(/Remove references first: Daily · API and images/)).toBeVisible();
  await button('Cancel').click();
  await expect.element(button('Delete account')).toHaveFocus();
  await button('Back').click();
  await ready('Provider management');
  await button(/^Gateway /).click();
  await ready('Gateway');
  await expect.element(page.getByText('Beta Model', { exact: true })).toBeVisible();
  await expect.element(button(/API and images/)).not.toBeInTheDocument();
  await button(/^Edit provider Quota lookup: Sub2API/).click();
  await expect.element(page.getByText('Changes affect these groups')).toBeVisible();
  await button('Continue').click();
  const template = page.getByLabelText('Quota lookup template');
  await expect.element(template).toHaveValue('sub2api');
  await template.selectOptions('');
  await button('Confirm').click();
  await expect.poll(() => document.querySelector('.mantine-Modal-content')).toBeNull();
  await expect.element(button(/^Edit provider Quota lookup: Disabled/)).toHaveFocus();
  await button('Back').click();
  await ready('Provider management');
  await button('Add').click();
  await button(/^API provider OpenAI compatible or Anthropic/).click();
  await expect.element(template).toHaveValue('');
  await template.selectOptions('deepseek');
  const create = page.getByRole('dialog', { name: 'Add provider' });
  await create.getByLabelText(/^Name/).fill('Official');
  await create.getByLabelText(/^Base URL/).fill('https://deepseek.invalid');
  await create.getByLabelText(/^API Key/).fill('fake-only');
  await button('Confirm').click();
  await expect.element(button('Add')).toHaveFocus();
  expect(calls).toEqual([
    { kind: 'read' },
    { kind: 'update', revision: snapshot.revision, mutation: { kind: 'edit_provider', id: gateway, name: api.name, baseUrl: api.baseUrl } },
    { kind: 'update', revision: snapshot.revision, mutation: {
      kind: 'add_provider', provider: 'openai', name: 'Official', baseUrl: 'https://deepseek.invalid', apiKey: 'fake-only', quotaTemplate: 'deepseek',
    } },
  ]);
});
