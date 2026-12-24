import { expect, test } from 'vitest';
import { safeBinding, safeExtensions, safeText } from './safe-display';

test('keeps ordered dynamic display lines, alerts and normal slash syntax without extension identifiers', () => {
  const items = [
    { label: 'Progress', text: '3 / 5', section: 'context' as const },
    { label: 'Next', text: '/compact', tone: 'warning' as const },
    { label: 'Branch', text: 'feat/chat' },
  ];
  expect(safeExtensions(items.map(item => ({ ...item, key: 'internal' })))).toEqual(items);
  expect(safeExtensions(Array(13).fill(items[0]))).toHaveLength(12);
});

test('rejects obvious secrets and host paths in labels, values and individual binding fields', () => {
  for (const text of ['file: /Users/example/project', '路径：/home/name/repo', 'C:\\workspace\\project', 'Bearer test-only',
    '-----BEGIN OPENSSH PRIVATE KEY-----', '密钥：测试值', '{"api_key":"demo"}', 'token=example-value', 'https://user:demo@example.invalid']) {
    expect(safeText(text)).toBeUndefined();
    expect(safeExtensions([{ label: 'CI', text }, { label: text, text: 'ok' }])).toEqual([]);
  }
  expect(safeExtensions([{ label: 'API Key', text: 'example-value' }])).toEqual([]);
  expect(safeBinding({ groupId: 'g', stale: false, groupName: 'G', channel: '/Users/example/secret', imageAccount: 'Art' }))
    .toEqual({ groupId: 'g', stale: false, groupName: 'G', imageAccount: 'Art' });
});
