import { expect, test } from 'vitest';
import { controlRequestSchema, providerResultSchema, providerSelectionSchema } from './index.js';

const id = '10000000-0000-4000-8000-000000000001';
const revision = 'a'.repeat(64);
const head = { type: 'provider_manage', control_version: 1, request_id: 'request', channel_id: 'page', project_id: id };

test('分组按模型唯一，订阅和 API 来源互斥，不接受旧组账号或重复批次', () => {
  const accepts = (mutation: object) => controlRequestSchema.safeParse({ ...head, operation: { kind: 'update', revision, mutation } }).success;
  const batch = { kind: 'add_routes', id, provider: 'openai-codex', accountId: id, modelIds: ['a', 'b'] };
  expect(accepts(batch)).toBe(true);
  expect(accepts({ ...batch, provider: 'openai' })).toBe(false);
  expect(accepts({ ...batch, providerId: id })).toBe(false);
  expect(accepts({ ...batch, modelIds: ['a', 'a'] })).toBe(false);
  expect(accepts({ ...batch, modelIds: [] })).toBe(false);
  expect(accepts({ kind: 'bind_image', id, accountId: null })).toBe(true);
  expect(accepts({ kind: 'bind_account', id, accountId: id })).toBe(false);
});

test('启动手选和项目默认互斥，必须与选定分组匹配', () => {
  const choice = { provider: 'pm', modelId: 'sample', groupId: id, thinkingLevel: 'high' };
  const start = { ...head, type: 'start_slot', provider_selection: { groupId: id, revision } };
  const accepts = (extra: object) => controlRequestSchema.safeParse({ ...start, ...extra }).success;
  expect(accepts({ model_choice: choice })).toBe(true);
  expect(accepts({ expected_default: choice })).toBe(true);
  expect(accepts({ model_choice: choice, expected_default: choice })).toBe(false);
  expect(accepts({ model_choice: choice, provider_selection: undefined })).toBe(false);
  expect(accepts({ model_choice: { ...choice, provider: 'pm-line-internal' } })).toBe(false);
  expect(accepts({ model_choice: { ...choice, groupId: null }, provider_selection: undefined })).toBe(false);
});

test('额度请求禁止自带目标，失败不能夹带上次数值或原始回包', () => {
  const operation = { kind: 'quotas', groupId: id, refresh: true };
  expect(controlRequestSchema.safeParse({ ...head, operation }).success).toBe(true);
  expect(controlRequestSchema.safeParse({ ...head, operation: { ...operation, url: 'https://example.invalid' } }).success).toBe(false);
  const accepts = (value: object) => providerResultSchema.safeParse({ groupId: id, quotas: [{ id, name: '测试', value }] }).success;
  expect(accepts({ kind: 'failed' })).toBe(true);
  expect(accepts({ kind: 'failed', balance: 5 })).toBe(false);
  expect(accepts({ kind: 'sub2api', plan: '不限量' })).toBe(true);
  expect(accepts({ kind: 'sub2api', raw: 'payload' })).toBe(false);
  expect(accepts({ kind: 'deepseek', balances: [{ balance: 0, currency: 'CNY' }] })).toBe(true);
  expect(accepts({ kind: 'codex', windows: [{ period: '5h', remainingPercent: 101 }] })).toBe(false);
});

test('供应商密钥仅允许出现在专用写请求，读取与授权不接受额外字段', () => {
  const mutation = { kind: 'set_key', id, apiKey: 'fixture-only' };
  const accepts = (operation: unknown) => controlRequestSchema.safeParse({ ...head, operation }).success;
  expect(accepts({ kind: 'update', revision, mutation })).toBe(true);
  expect(accepts({ kind: 'update', mutation })).toBe(false);
  expect(accepts({ kind: 'read', apiKey: 'fixture-only' })).toBe(false);
  const authorize = { kind: 'authorize', revision, name: '个人' };
  expect(accepts(authorize)).toBe(false);
  expect(accepts({ ...authorize, flowId: id })).toBe(true);
  expect(accepts({ ...authorize, flowId: id, token: 'fixture-only' })).toBe(false);
  expect(providerSelectionSchema.safeParse({ groupId: id, revision, fallback: true }).success).toBe(false);
});

test('快照拒绝原始凭据和带认证信息的地址，授权地址限于官方设备页', () => {
  const line = { id, provider: 'openai', configured: true, name: '开发', baseUrl: 'https://example.invalid/v1' };
  const accepts = (extra: object) => providerResultSchema.safeParse({ snapshot: {
    revision, providers: [{ ...line, ...extra }], groups: [], codexAccounts: [], catalog: [],
  } }).success;
  expect(accepts({})).toBe(true);
  expect(accepts({ apiKey: 'fixture-only' })).toBe(false);
  expect(accepts({ baseUrl: 'https://user:fixture@example.invalid' })).toBe(false);
  const authorization = { flowId: id, userCode: 'TEST-1234', url: 'https://auth.openai.com/codex/device' };
  expect(providerResultSchema.safeParse({ authorization }).success).toBe(true);
  expect(providerResultSchema.safeParse({ authorization: { ...authorization, url: 'https://example.invalid' } }).success).toBe(false);
});
