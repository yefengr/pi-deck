import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { confirmsNativeUser } from '../dist/worker/native-receipt.js';
import { TIMELINE_MARKER_NAME } from '../dist/worker/timeline/marker.js';

test('用户提交证明接受 marker 与同一落盘消息之间的模型设置', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'deck-native-model-receipt-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const manager = SessionManager.create(scratch, scratch);
  const markerId = manager.appendCustomEntry(TIMELINE_MARKER_NAME,
    { version: 2, kind: 'user', group_id: 'group-receipt', origin: 'pwa', delivery: 'normal', sender_ref: 'owner-a' });
  const modelId = manager.appendModelChange('fixture', 'fixture-model');
  const user = { role: 'user', content: 'submitted user', timestamp: 102 };
  assert.equal(confirmsNativeUser(manager, user, markerId), false);
  const userId = manager.appendMessage(user);
  const file = manager.getSessionFile();
  const bytes = readFileSync(file, 'utf8');
  const records = bytes.trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(records.slice(-2).map(({ id, type, parentId }) => [id, type, parentId]), [
    [modelId, 'model_change', markerId], [userId, 'message', modelId],
  ]);
  assert.equal(confirmsNativeUser(manager, { ...user }, markerId), false, '不能用同内容的另一对象证明提交');
  assert.equal(confirmsNativeUser(manager, user, markerId), true);
  assert.equal(readFileSync(file, 'utf8'), bytes);
});
