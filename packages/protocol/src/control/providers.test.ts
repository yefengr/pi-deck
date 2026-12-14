import { expect, test } from 'vitest';
import { controlRequestSchema, providerResultSchema, providerSelectionSchema } from './index.js';

const id = '10000000-0000-4000-8000-000000000001';
const revision = 'a'.repeat(64);
const head = { type: 'provider_manage', control_version: 1, request_id: 'request', channel_id: 'page', project_id: id };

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
