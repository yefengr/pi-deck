import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ProviderQuotas } from '../dist/daemon/provider-quota.js';
import { ProviderQuotaSubscriptions } from '../dist/daemon/provider-quota-subscriptions.js';

export const id = (n) => `48368e3a-cee8-4526-a687-${n.toString().padStart(12, '0')}`;
export const api = (id, quotaTemplate = 'deepseek', baseUrl = 'https://api.deepseek.com/v1') => ({
  id, name: '同名线路', provider: 'deepseek', configured: true, baseUrl, ...(quotaTemplate ? { quotaTemplate } : {}),
});
export const apiRoute = (providerId, modelId = `test-${providerId}`) => ({ providerId, provider: 'deepseek', modelId });
export const codexRoute = (accountId) => ({ accountId, provider: 'openai-codex', modelId: `codex-${accountId}` });
export const group = (id, routes, imageAccountId) => ({ id, name: '测试分组', routes, ...(imageAccountId ? { imageAccountId } : {}) });
export const balance = (value) => ({ balance_infos: [{ currency: 'USD', total_balance: String(value) }] });
export const deepValue = (balance) => ({ kind: 'deepseek', balances: [{ currency: 'USD', balance }] });
export const fakeCodex = (accountId, nonce) => {
  const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId }, nonce })).toString('base64url');
  return { type: 'oauth', accountId, access: `fake.${payload}.local-only`, refresh: `fake-${nonce}`, expires: 2_000_000_000_000 };
};
export const apiKey = (key) => ({ type: 'api_key', key });

export async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() >= end) throw new Error('等待额度测试状态超时');
    await delay(5);
  }
}

export function setup(t, { providers = [], groups = [], codexAccounts = [], auth = {}, leaseMs, ...options } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'provider-quota-business-'));
  const write = (filename, value) => writeFileSync(join(dir, filename), JSON.stringify(value), { mode: 0o600 });
  const writeConfig = (overrides = {}) => write('provider-manager.json', {
    version: 4, providers, codexAccounts,
    groups: groups.map((group) => ({ ...group, routes: group.routes.map((route) => route.accountId ? { ...route, kind: 'native-oauth' } : route) })),
    ...overrides,
  });
  const authPath = 'auth.json';
  const writeAuth = (value) => write(authPath, Object.fromEntries(Object.entries(value).map(([key, entry]) => [`pm-${key}`, entry])));
  writeConfig();
  writeAuth(auth);
  const load = options.load ?? (async (id) => {
    const current = JSON.parse(readFileSync(join(dir, authPath), 'utf8'))[`pm-${id}`];
    return current?.type === 'oauth' ? { token: current.access, accountId: current.accountId } : current?.key ? { token: current.key } : undefined;
  });
  const changes = [];
  const quotas = new ProviderQuotas(dir, (change) => { changes.push(change); subscriptions.changed(change); }, {
    transport: async () => { throw new Error('业务测试必须使用替身'); }, ...options, load,
  });
  const subscriptions = new ProviderQuotaSubscriptions(quotas, leaseMs);
  t.after(() => { subscriptions.close(); quotas.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, quotas, subscriptions, writeConfig, writeAuth, write, load, changes };
}

let subscription = 1000;
export function page(subscriptions, groupId, options = {}) {
  const { owner = 'owner', channel = 'channel', project = id(999), generation = new AbortController(), check = () => {}, push } = options;
  const subscriptionId = options.subscriptionId ?? id(subscription++);
  const events = [];
  const output = (event) => {
    events.push(event);
    return push?.(event) ?? Promise.resolve(true);
  };
  const send = (action, metadata = {}) => subscriptions.run(owner, channel, project,
    { kind: 'quotas', action, groupId, subscriptionId, ...metadata }, generation.signal, check, output);
  const updates = () => events.map((event) => event.update);
  return { subscriptionId, send, events, updates, generation };
}
